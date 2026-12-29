import { describe, expect, it } from "vitest";
import { countByDay, net780WatchWindow, pendingOperations, pickWatchOperations } from "../src/net780-watch";

const FROM = "2026-01-01 00:00:00";
const TO = "2026-01-08 00:00:00";
const row = (unko_no: string, return_at: unknown, driver_cd: unknown = 11) => ({ unko_no, driver_cd, departure_at: "2026-01-02 05:00:00", return_at });
const A = "2601020500000000000101";
const B = "2601020600000000000102";

describe("net780WatchWindow", () => {
  it("日本時間で 7 日さかのぼり、月をまたげば 2 か月引く", () => {
    expect(net780WatchWindow(new Date("2026-01-04T17:45:00Z"))).toEqual({
      from: "2025-12-29 02:45:00",
      to: "2026-01-05 02:45:00",
      months: ["2025-12", "2026-01"],
    });
    expect(net780WatchWindow(new Date("2026-01-20T00:00:00Z")).months).toEqual(["2026-01"]);
  });
});

describe("pickWatchOperations", () => {
  it("期間内に帰庫した運行を新しい順に。2 人乗務と 2 か月ぶんの重複は 1 つにまとめる", () => {
    const res = { items: [row(`${A}1`, "2026-01-03 10:00:00"), row(`${A}2`, "2026-01-03 10:00:00", 12), row(B, "2026-01-04 10:00:00")] };
    expect(pickWatchOperations([res, res], FROM, TO)).toEqual([
      { operationNo: B, driverCds: ["11"], startedAt: "2026-01-02 05:00:00", endedAt: "2026-01-04 10:00:00" },
      { operationNo: A, driverCds: ["11", "12"], startedAt: "2026-01-02 05:00:00", endedAt: "2026-01-03 10:00:00" },
    ]);
  });
  it("期間外・運行中 (帰庫なし)・形の崩れた行は落とす", () => {
    const items = [
      row(A, "2025-12-31 23:59:59"),
      row(A, "2026-01-08 00:00:01"),
      row(A, null),
      row("123", "2026-01-03 10:00:00"),
      { ...row(A, "2026-01-03 10:00:00"), departure_at: null },
      { ...row(A, "2026-01-03 10:00:00"), unko_no: 1 },
    ];
    expect(pickWatchOperations([{ items }], FROM, TO)).toEqual([]);
  });
  it("items が無い応答は 0 件と読まずに失敗", () => {
    expect(() => pickWatchOperations([null], FROM, TO)).toThrow("items がありません");
  });
});

describe("countByDay", () => {
  it("帰庫の日ごとに数える", () => {
    const items = [row(A, "2026-01-03 10:00:00"), row(B, "2026-01-04 10:00:00"), row("2601020700000000000103", "2026-01-04 01:00:00")];
    expect(Object.entries(countByDay(pickWatchOperations([{ items }], FROM, TO)))).toEqual([["2026-01-04", 2], ["2026-01-03", 1]]);
  });
});

describe("pendingOperations", () => {
  it("解析済みと 5 回失敗した運行を除く", () => {
    const ops = pickWatchOperations([{ items: [row(A, "2026-01-03 10:00:00"), row(B, "2026-01-04 10:00:00")] }], FROM, TO);
    const nos = (rows: Parameters<typeof pendingOperations>[1]) => pendingOperations(ops, rows).map((o) => o.operationNo);
    expect(nos([])).toEqual([B, A]);
    expect(nos([{ operation_no: A, attempts: 1, done: 1 }, { operation_no: B, attempts: 4, done: 0 }])).toEqual([B]);
    expect(nos([{ operation_no: B, attempts: 5, done: 0 }])).toEqual([A]);
  });
});
