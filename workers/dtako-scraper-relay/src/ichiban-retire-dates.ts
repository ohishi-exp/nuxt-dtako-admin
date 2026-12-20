/**
 * 乗務員マスタ同期 (`runDriverMasterSync`) に、一番星の 社員ﾏｽﾀ.退職年月日 を載せる。
 *
 * alc の `employees` には退職の印が無く (退職者も同期で送り続ける。#1 の方針)、画面が在籍者だけを
 * 並べられなかった。一番星 Worker (`ichibanboshi-ichiban`、binding `ICHIBAN_DB`) の
 * `GET /api/leave/employees` (休暇申請が使っている口) から退職日を取り、社員番号で突き合わせて
 * `bulk-by-code` の item に `retire_date` を足す。
 *
 * - **一番星で見つかった社員だけに `retire_date` を付ける** (在籍なら null)。見つからない社員には
 *   キーごと付けない — alc は送られなかった社員の退職日を触らないので、知らないまま空で上書きしない。
 * - 社員番号だけでなく**氏名も確かめる** (空白を除いた theearth の氏名が、一番星の氏名で始まるとき
 *   だけ)。一番星はグループの会社をまとめて持つので、別の会社の同じ番号の人に当てないため。
 *   theearth の氏名には「(2023.2.27退職)」が付くことがあるので完全一致にはしない。
 *
 * 同じ口の 部門C も、部門ﾏｽﾀ (`GET /api/sales/departments`) の名前にして `department` として載せる
 * (alc の乗務員一覧を営業所で絞るため)。
 * 部門C そのものも `department_code` として載せる (営業所の略称を、変わりうる名前でなくコードで結ぶため)。
 * 突き合わせと「知らなければキーごと付けない」は退職日と同じ。
 */
import type { EmployeeUpsertItem } from "./theearth-driver-master-client";

/** 一番星の `GET /api/leave/employees` の 1 行 (使う列だけ)。 */
export interface IchibanEmployee {
  employee_code: string;
  employee_name: string | null;
  /** `YYYY-MM-DD`。在籍は null。 */
  retire_date: string | null;
  /** 部門C */
  dept_code?: string | null;
  /** 部門名 (`withDepartments` が付ける)。null は部門が無い・部門ﾏｽﾀに名前が無い。キーが無ければ「知らない」 */
  department?: string | null;
}

export interface IchibanFetcher {
  fetch(request: Request): Promise<Response>;
}

/** 突き合わせの結果 (応答・ログに件数を残す)。 */
export interface RetireDateAttachResult {
  items: EmployeeUpsertItem[];
  /** 一番星で見つかり、退職日 (null 含む) を付けた件数 */
  matched: number;
  /** そのうち退職日があった件数 */
  retired: number;
  /** 社員番号は一番星に在ったが氏名が合わず、付けなかった社員番号 */
  name_mismatch: string[];
}

const EMPLOYEES_URL = "https://ichiban/api/leave/employees";
const DEPARTMENTS_URL = "https://ichiban/api/sales/departments";

/** 一番星の社員の一覧を取る。失敗は投げる (呼び手が同期を止めずに記録する)。 */
export async function fetchIchibanEmployees(binding: IchibanFetcher): Promise<IchibanEmployee[]> {
  const res = await binding.fetch(new Request(EMPLOYEES_URL));
  if (!res.ok) {
    throw new Error(`一番星の社員の一覧が HTTP ${res.status} を返しました`);
  }
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) {
    throw new Error("一番星の社員の一覧の形が違います (data が配列でない)");
  }
  return body.data.filter(
    (r): r is IchibanEmployee => typeof r === "object" && r !== null && typeof (r as IchibanEmployee).employee_code === "string",
  );
}

/** 部門C → 部門名 (名前の無い部門は入れない)。失敗と 0 件は投げる (空の表で全員の部門を消さないため)。 */
export async function fetchIchibanDepartments(binding: IchibanFetcher): Promise<Map<string, string>> {
  const res = await binding.fetch(new Request(DEPARTMENTS_URL));
  if (!res.ok) {
    throw new Error(`一番星の部門の一覧が HTTP ${res.status} を返しました`);
  }
  const body = (await res.json()) as { data?: unknown };
  const names = new Map<string, string>();
  for (const r of Array.isArray(body.data) ? body.data : []) {
    const { department_code: code, department_name: name } = (r ?? {}) as Record<string, unknown>;
    if (typeof code === "string" && typeof name === "string" && name.trim()) names.set(code.trim(), name.trim());
  }
  if (names.size === 0) throw new Error("一番星の部門の一覧が空です");
  return names;
}

/** 社員に部門名を付ける (元の配列は変えない)。 */
export function withDepartments(employees: IchibanEmployee[], names: Map<string, string>): IchibanEmployee[] {
  return employees.map((e) => ({ ...e, department: names.get((e.dept_code ?? "").trim()) ?? null }));
}

/**
 * 部門の一覧が読めたときだけ `department` と `department_code` のキーを作る。
 * 部門ﾏｽﾀに名前が無い部門でもコードは送る (空だけ null)。
 */
function departmentOf(e: IchibanEmployee): { department?: string | null; department_code?: string | null } {
  if (e.department === undefined) return {};
  return { department: e.department, department_code: (e.dept_code ?? "").trim() || null };
}

/** 空白 (全角も) を除く。 */
function squash(name: string): string {
  return name.replace(/[\s　]/g, "");
}

/** item に一番星の退職日 (と部門名) を付ける (元の配列は変えない)。 */
export function attachRetireDates(items: EmployeeUpsertItem[], ichiban: IchibanEmployee[]): RetireDateAttachResult {
  const byCode = new Map(ichiban.map((e) => [e.employee_code.trim(), e]));
  let matched = 0;
  let retired = 0;
  const nameMismatch: string[] = [];
  const out = items.map((item) => {
    const found = byCode.get(item.code);
    if (!found) return item;
    const ichibanName = squash(found.employee_name ?? "");
    if (!ichibanName || !squash(item.name).startsWith(ichibanName)) {
      nameMismatch.push(item.code);
      return item;
    }
    matched += 1;
    if (found.retire_date) retired += 1;
    return { ...item, retire_date: found.retire_date, ...departmentOf(found) };
  });
  return { items: out, matched, retired, name_mismatch: nameMismatch };
}

/** `bulk-by-code` の `retire_dates` の 1 件 (alc の people-worker が社員番号と氏名で既に居る社員に当てる)。 */
export interface RetireDateOnlyItem {
  code: string;
  /** 空白を除いた一番星の氏名 (alc は空白を除いた氏名がこれで始まる社員にだけ書く) */
  name: string;
  retire_date: string | null;
  department?: string | null;
  department_code?: string | null;
}

/** 1 回で送れる `retire_dates` の上限 (people-worker の MAX_RETIRE_DATES と同じ) */
export const MAX_RETIRE_DATE_ONLY_ITEMS = 5000;

/**
 * theearth の乗務員マスタに居ない社員の退職日 (`bulk-by-code` の `retire_dates`)。
 *
 * items に載る社員 (theearth に居る) は `attachRetireDates` で付けるので除く。社員番号か氏名が空の行は送らない。
 * alc に居ない社員番号も送るが、people-worker は既に居る社員にしか当てない (新しく作らない)。
 */
export function retireDatesOutsideItems(items: EmployeeUpsertItem[], ichiban: IchibanEmployee[]): RetireDateOnlyItem[] {
  const inItems = new Set(items.map((i) => i.code));
  const out: RetireDateOnlyItem[] = [];
  for (const e of ichiban) {
    const code = e.employee_code.trim();
    const name = squash(e.employee_name ?? "");
    if (!code || !name || inItems.has(code)) continue;
    out.push({ code, name, retire_date: e.retire_date, ...departmentOf(e) });
  }
  return out;
}

/** `bulk-by-code` の応答から `retire_dates_updated` を読む (読めなければ null。古い people-worker は返さない)。 */
export function readRetireDatesUpdated(text: string): number | null {
  try {
    const v = (JSON.parse(text) as { retire_dates_updated?: unknown } | null)?.retire_dates_updated;
    return typeof v === "number" ? v : null;
  } catch {
    return null;
  }
}

