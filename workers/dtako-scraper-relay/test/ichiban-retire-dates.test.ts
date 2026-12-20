import { describe, expect, it, vi } from "vitest";
import {
  attachRetireDates,
  fetchIchibanDepartments,
  fetchIchibanEmployees,
  readRetireDatesUpdated,
  retireDatesOutsideItems,
  withDepartments,
  type IchibanEmployee,
} from "../src/ichiban-retire-dates";
import type { EmployeeUpsertItem } from "../src/theearth-driver-master-client";

/** 社員はすべて合成値 */
const item = (code: string, name: string): EmployeeUpsertItem => ({
  code,
  name,
  nfc_id: null,
  license_issue_date: null,
  license_expiry_date: null,
});

const ICHIBAN: IchibanEmployee[] = [
  { employee_code: "1001", employee_name: "試験 一郎", retire_date: null },
  { employee_code: "1002", employee_name: "試験　二郎", retire_date: "2023-02-27" },
  { employee_code: "1003", employee_name: "別人 三郎", retire_date: "2020-01-31" },
  { employee_code: " 1004 ", employee_name: null, retire_date: "2021-05-01" },
];

describe("attachRetireDates", () => {
  it("★ 社員番号と氏名が合えば退職日を付け (在籍は null)、一番星に居なければキーごと付けない", () => {
    const items = [
      item("1001", "試験一郎"),
      item("1002", "試験 二郎(2023.2.27退職)"),
      item("1999", "居ない 九郎"),
    ];
    const got = attachRetireDates(items, ICHIBAN);
    expect(got.items[0]).toEqual({ ...items[0], retire_date: null });
    expect(got.items[1]).toEqual({ ...items[1], retire_date: "2023-02-27" });
    expect(got.items[2]).toEqual(items[2]);
    expect("retire_date" in got.items[2]!).toBe(false);
    expect(got).toMatchObject({ matched: 2, retired: 1, name_mismatch: [] });
    // 元の配列は変えない
    expect("retire_date" in items[0]!).toBe(false);
  });

  it("★ 社員番号が同じでも氏名が合わない (別の会社の人・一番星に氏名が無い) なら付けずに名指しする", () => {
    const got = attachRetireDates([item("1003", "試験 三郎"), item("1004", "試験 四郎")], ICHIBAN);
    expect(got.items.every((i) => !("retire_date" in i))).toBe(true);
    expect(got).toMatchObject({ matched: 0, retired: 0, name_mismatch: ["1003", "1004"] });
  });
});

describe("fetchIchibanEmployees", () => {
  const binding = (res: Response) => ({ fetch: vi.fn(async (_req: Request) => res) });

  it("GET /api/leave/employees の data を返す (社員番号が文字列でない行は捨てる)", async () => {
    const b = binding(Response.json({ data: [ICHIBAN[0], { employee_code: 7 }, null] }));
    await expect(fetchIchibanEmployees(b)).resolves.toEqual([ICHIBAN[0]]);
    const req = b.fetch.mock.calls[0]![0] as Request;
    expect(new URL(req.url).pathname).toBe("/api/leave/employees");
  });

  it("HTTP の失敗と形の違いは投げる", async () => {
    await expect(fetchIchibanEmployees(binding(new Response("x", { status: 503 })))).rejects.toThrow(
      "一番星の社員の一覧が HTTP 503 を返しました",
    );
    await expect(fetchIchibanEmployees(binding(Response.json({ data: {} })))).rejects.toThrow(
      "一番星の社員の一覧の形が違います (data が配列でない)",
    );
  });
});

describe("retireDatesOutsideItems", () => {
  it("★ items (theearth に居る社員) に無い社員だけを、空白を除いた氏名で返す (社員番号か氏名が空なら送らない)", () => {
    const rows: IchibanEmployee[] = [
      ...ICHIBAN,
      { employee_code: "  ", employee_name: "番号 無し", retire_date: null },
    ];
    expect(retireDatesOutsideItems([item("1001", "試験 一郎")], rows)).toEqual([
      { code: "1002", name: "試験二郎", retire_date: "2023-02-27" },
      { code: "1003", name: "別人三郎", retire_date: "2020-01-31" },
    ]);
  });
});

describe("部門名", () => {
  const binding = (res: Response) => ({ fetch: vi.fn(async (_req: Request) => res) });
  const NAMES = new Map([["010", "本社"]]);

  it("GET /api/sales/departments から 部門C → 部門名 を作る (名前の無い部門・形の違う行は捨てる)", async () => {
    const b = binding(
      Response.json({
        data: [
          { department_code: " 010 ", department_name: "本社 " },
          { department_code: "001", department_name: "" },
          { department_code: 2, department_name: "数" },
          { department_code: "003", department_name: null },
          null,
        ],
      }),
    );
    await expect(fetchIchibanDepartments(b)).resolves.toEqual(NAMES);
    expect(new URL((b.fetch.mock.calls[0]![0] as Request).url).pathname).toBe("/api/sales/departments");
  });

  it("★ HTTP の失敗と 0 件は投げる (空の表で全員の部門を消さない)", async () => {
    await expect(fetchIchibanDepartments(binding(new Response("x", { status: 503 })))).rejects.toThrow(
      "一番星の部門の一覧が HTTP 503 を返しました",
    );
    await expect(fetchIchibanDepartments(binding(Response.json({ data: {} })))).rejects.toThrow(
      "一番星の部門の一覧が空です",
    );
  });

  it("★ 部門名と部門C を items と retire_dates の両方に載せる。名前の無い部門は名前だけ null、部門C の無い社員は両方 null", () => {
    const rows = withDepartments(
      [
        { employee_code: "1001", employee_name: "試験 一郎", retire_date: null, dept_code: " 010 " },
        { employee_code: "1002", employee_name: "試験 二郎", retire_date: null, dept_code: "000" },
        { employee_code: "1003", employee_name: "試験 三郎", retire_date: null },
        { employee_code: "1004", employee_name: "試験 四郎", retire_date: null, dept_code: " " },
      ],
      NAMES,
    );
    const items = [item("1001", "試験 一郎")];
    expect(attachRetireDates(items, rows).items[0]).toMatchObject({
      retire_date: null,
      department: "本社",
      department_code: "010",
    });
    expect(retireDatesOutsideItems(items, rows)).toEqual([
      { code: "1002", name: "試験二郎", retire_date: null, department: null, department_code: "000" },
      { code: "1003", name: "試験三郎", retire_date: null, department: null, department_code: null },
      { code: "1004", name: "試験四郎", retire_date: null, department: null, department_code: null },
    ]);
  });
});

describe("readRetireDatesUpdated", () => {
  it("数なら返し、無い・数でない・JSON でないなら null", () => {
    expect(readRetireDatesUpdated('{"retire_dates_updated":3}')).toBe(3);
    expect(readRetireDatesUpdated('{"created":1}')).toBeNull();
    expect(readRetireDatesUpdated('{"retire_dates_updated":"3"}')).toBeNull();
    expect(readRetireDatesUpdated("null")).toBeNull();
    expect(readRetireDatesUpdated("not json")).toBeNull();
  });
});
