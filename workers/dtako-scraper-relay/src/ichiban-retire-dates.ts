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
 */
import type { EmployeeUpsertItem } from "./theearth-driver-master-client";

/** 一番星の `GET /api/leave/employees` の 1 行 (使う列だけ)。 */
export interface IchibanEmployee {
  employee_code: string;
  employee_name: string | null;
  /** `YYYY-MM-DD`。在籍は null。 */
  retire_date: string | null;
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

/** 空白 (全角も) を除く。 */
function squash(name: string): string {
  return name.replace(/[\s　]/g, "");
}

/** item に一番星の退職日を付ける (元の配列は変えない)。 */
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
    return { ...item, retire_date: found.retire_date };
  });
  return { items: out, matched, retired, name_mismatch: nameMismatch };
}

/** `bulk-by-code` の `retire_dates` の 1 件 (alc の people-worker が社員番号と氏名で既に居る社員に当てる)。 */
export interface RetireDateOnlyItem {
  code: string;
  /** 空白を除いた一番星の氏名 (alc は空白を除いた氏名がこれで始まる社員にだけ書く) */
  name: string;
  retire_date: string | null;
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
    out.push({ code, name, retire_date: e.retire_date });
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

