/**
 * 読取日 1 日ぶんの運行を、日次 cron (JST 1:00) を待たずに今すぐ alc へ取り込む口の pure 部分
 * (Refs ippoan/alc-app#1214)。
 *
 * 点呼簿 (alc-app) は alc の dtako_operations で電話・測定を車両の行に振るが、運行の zip は
 * 日次 cron (読取日 = 昨日) でしか入らないので、その日にカードを読んだ運行は翌 1:00 まで出ない。
 * 点呼簿の「運行を取り込む」ボタンがこの口を押す。theearth への通信と alc への投入は DO
 * (`runAlcUploadRecentJob`) が持ち、ここは **どの日のどの運行を取り込むか** (読取日の検査・
 * theearth の条件・覚え) と **結末の数え方** だけを決める。
 *
 * ## 読取日 (JST の日付をそのまま使う)
 *
 * `read_date` は JST の日付 `YYYY-MM-DD`。theearth の読取日 (F-GOS0030・F-DES1010 の退社日時) も
 * JST の壁時計なので、**文字列のまま `YYYY/MM/DD` に組み替えるだけ**にする。`new Date(read_date)`
 * は UTC 0 時 (= JST 9 時) になり、JST に直す途中で日付がずれる罠があるので使わない。
 * 「今日より後か」の判定だけは `now` を JST の壁時計に直して日付の文字列で比べる。
 *
 * 退社日時の窓は使わない (その読取日の 0:00〜23:59 の全運行)。日次 cron と違って、
 * 取り込み履歴 (`recordCronScrapeHistory`)・通知・fold は書かない — その日を取り直し済みと
 * 誤読させないため (`alc-upload-driver` と同じ理由)。
 *
 * ## 覚え (二度取り込まない)
 *
 * 取り込めた運行NO を DO storage に覚え、`ALC_UPLOAD_RECENT_MEMO_TTL_MS` (2 日) で捨てる。
 * カードを読んだ後の運行は変わらないので、次に押されたときは飛ばす (theearth の負荷を抑える)。
 * **失敗したものは覚えない** — 次に押されたときにやり直す。
 */
import { CRON_BATCH_MAX_ITEMS, type DtakoAlcUploadItem } from "./cron-batch";
import type { HarvestRange } from "./theearth-report-client";

/** 覚えを捨てるまでの時間 (2 日)。 */
export const ALC_UPLOAD_RECENT_MEMO_TTL_MS = 2 * 24 * 3600 * 1000;

const JST_OFFSET_MS = 9 * 3600 * 1000;

/** `now` の JST の日付 `YYYY-MM-DD`。 */
export function jstToday(now: Date): string {
  return new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * `read_date` を検査する。`YYYY-MM-DD` の形・暦に実在する日付・JST の今日以前、の 3 つ。
 * 暦の検査は年月日の数値だけで行う (`Date.UTC` は時差を持ち込まない)。
 */
export function parseReadDate(raw: unknown, now: Date): { readDate: string } | { error: string } {
  const value = typeof raw === "string" ? raw.trim() : "";
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { error: `read_date は JST の日付 YYYY-MM-DD で指定してください: "${value}"` };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) {
    return { error: `read_date が暦にない日付です: "${value}"` };
  }
  const today = jstToday(now);
  if (value > today) return { error: `read_date が JST の今日 (${today}) より後です: "${value}"` };
  return { readDate: value };
}

/** 読取日 `YYYY-MM-DD` (JST) → theearth の条件 (`YYYY/MM/DD 00:00`〜`YYYY/MM/DD 23:59`)。
 * F-GOS0030 の読取日の上書きと、F-DES1010 の退社日時の窓の両方に同じ値を使う (1 日まるごと)。 */
export function readDateRange(readDate: string): HarvestRange {
  const day = readDate.replace(/-/g, "/");
  return { from: `${day} 00:00`, to: `${day} 23:59` };
}

/** 覚え。キーは運行NO、値は取り込めた時刻 (ISO)。 */
export type AlcUploadRecentMemo = Record<string, string>;

/** TTL を過ぎた覚えを捨てた写しを返す (日時が読めないものも捨てる)。 */
export function pruneAlcUploadRecentMemo(memo: AlcUploadRecentMemo | undefined, now: Date): AlcUploadRecentMemo {
  const out: AlcUploadRecentMemo = {};
  for (const [opeNo, at] of Object.entries(memo ?? {})) {
    const t = Date.parse(at);
    if (Number.isFinite(t) && now.getTime() - t < ALC_UPLOAD_RECENT_MEMO_TTL_MS) out[opeNo] = at;
  }
  return out;
}

/** F-DES1010 の行のうち、取り込みに要る列だけ。 */
export interface AlcUploadRecentOperation {
  operationNo: string;
  startDateTime: string;
}

/** 直近 1 回の結末 (`GET /cron/dtako/alc-upload-recent/last` が返す形)。
 * 受け付けた時点で `started_at`/`finished_at` が null の 1 件を置き、始まり・終わりで上書きする。 */
export interface AlcUploadRecentLastRun {
  comp_id: string;
  read_date: string;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** 読取日の運行の数 (null = 一覧まで届いていない)。 */
  listed: number | null;
  /** 覚えにあって飛ばした数。 */
  skipped: number | null;
  /** 取り込めた数。 */
  uploaded: number;
  /** 取り込めなかった数 (覚えない = 次に押されたときにやり直す)。 */
  failed: number;
  /** 一覧が取れなかった・最初の失敗の文面 (運行NO は伏せる)。無ければ持たない。 */
  error?: string;
}

/** `runAlcUploadRecent` が外 (theearth・alc) に触る口。DO が束ねて渡す。 */
export interface AlcUploadRecentDeps {
  /** 読取日を上書きして、その日の全運行を返す。 */
  listOperations(range: HarvestRange): Promise<AlcUploadRecentOperation[]>;
  /** `CRON_BATCH_MAX_ITEMS` 件以下を取り込む。`results[i]` が `items[i]` の結末。
   * セッション切れで打ち切ると `results` が `items` より短い (足りない分は失敗に数える)。 */
  uploadBatch(items: DtakoAlcUploadItem[]): Promise<Array<{ ok: boolean; error?: string }>>;
}

export interface AlcUploadRecentResult {
  /** 次に storage へ書く覚え (TTL 切れを捨て、この回に取り込めた分を足したもの)。 */
  memo: AlcUploadRecentMemo;
  listed: number | null;
  skipped: number | null;
  uploaded: number;
  failed: number;
  error?: string;
}

/** 失敗の文面。上流の本文に運行NO が混ざってもログ・status に出さないよう伏せる。 */
function describe(message: string): string {
  return message.replace(/\d{20,}/g, "<運行NO>");
}

/**
 * 読取日 1 日ぶん: 運行を列挙し、覚えに無いものを `CRON_BATCH_MAX_ITEMS` 件ずつ取り込む。
 * 1 件の失敗は数えて続ける (`runBatchSequential` の契約のまま)。同じ運行NO が 2 行あっても 1 回。
 */
export async function runAlcUploadRecent(
  deps: AlcUploadRecentDeps,
  readDate: string,
  now: Date,
  storedMemo: AlcUploadRecentMemo | undefined,
): Promise<AlcUploadRecentResult> {
  const memo = pruneAlcUploadRecentMemo(storedMemo, now);
  const result: AlcUploadRecentResult = { memo, listed: null, skipped: null, uploaded: 0, failed: 0 };
  let operations: AlcUploadRecentOperation[];
  try {
    operations = await deps.listOperations(readDateRange(readDate));
  } catch (err) {
    result.error = `運行一覧 (F-DES1010) を取れませんでした: ${describe(err instanceof Error ? err.message : String(err))}`;
    return result;
  }
  result.listed = operations.length;
  const seen = new Set<string>();
  const items: DtakoAlcUploadItem[] = [];
  let skipped = 0;
  for (const op of operations) {
    if (seen.has(op.operationNo)) continue;
    seen.add(op.operationNo);
    if (memo[op.operationNo]) skipped++;
    else items.push({ opeNo: op.operationNo, startOpe: op.startDateTime });
  }
  result.skipped = skipped;

  for (let start = 0; start < items.length; start += CRON_BATCH_MAX_ITEMS) {
    const chunk = items.slice(start, start + CRON_BATCH_MAX_ITEMS);
    const outcomes = await deps.uploadBatch(chunk);
    for (let i = 0; i < chunk.length; i++) {
      const outcome = outcomes[i] ?? { ok: false, error: "セッション切れで打ち切りました" };
      if (outcome.ok) {
        memo[chunk[i].opeNo] = now.toISOString();
        result.uploaded++;
      } else {
        result.failed++;
        result.error ??= `取り込めませんでした (${start + i + 1} 件目): ${describe(outcome.error ?? "")}`;
      }
    }
  }
  return result;
}
