/**
 * `POST /cron/net780-watch` (6 時間ごと) の pure ロジック: 社内のデジタコの運行のうち、NET780 の生データを
 * まだ解析していないものを選ぶ。取得・解析・保存は DO (`runNet780Watch`) が持つ。
 *
 * 運行の一覧は社内 (勤怠 Worker の `GET /api/kintai/reading-dates`) から引く。画面の運行一覧 (alc) は 1:00 の
 * 取り込みまで増えないため。待ち行列は持たない — 毎回「直近に終わって、まだ解析していない運行」を選び直すので、
 * 時間切れや失敗で残ったぶんは次の回が拾う。
 */

/** さかのぼる日数。帰庫がこれより前の運行は見ない。 */
export const NET780_WATCH_DAYS = 7;
/** 1 運行を試す回数の上限。theearth に生データが無い運行を試し続けない。 */
export const NET780_WATCH_MAX_ATTEMPTS = 5;
/** 1 回で新しい運行に着手する時間の上限。残りは次の回。 */
export const NET780_WATCH_BUDGET_MS = 10 * 60 * 1000;

/** 解析のために取った zip を R2 に置いておく日数。過ぎたら消す (必要なら theearth から取り直せる)。 */
export const NET780_WATCH_ZIP_DAYS = 7;

export interface Net780WatchOperation {
  operationNo: string;
  driverCds: string[];
  /** 出庫・帰庫 (日本時間 `YYYY-MM-DD HH:MM:SS`) */
  startedAt: string;
  endedAt: string;
}

/** 日本時間の壁時計 (`YYYY-MM-DD HH:MM:SS`)。 */
const jst = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");

/** 見る期間の始まり (日本時間) と、そこから今までにかかる月 (`YYYY-MM`、1 つか 2 つ)。 */
export function net780WatchWindow(now: Date): { from: string; to: string; months: string[] } {
  const from = jst(now.getTime() - NET780_WATCH_DAYS * 86_400_000);
  const to = jst(now.getTime());
  return { from, to, months: [...new Set([from.slice(0, 7), to.slice(0, 7)])] };
}

/** `reading-dates` の応答から、期間内に帰庫した運行を新しい順に。2 人乗務は 1 運行にまとめ、形の崩れた行は落とす。 */
export function pickWatchOperations(responses: readonly unknown[], from: string, to: string): Net780WatchOperation[] {
  const byNo = new Map<string, Net780WatchOperation>();
  for (const res of responses) {
    const items = (res as { items?: unknown } | null)?.items;
    if (!Array.isArray(items)) throw new Error("reading-dates の応答に items がありません");
    for (const it of items as Record<string, unknown>[]) {
      const { unko_no: unkoNo, departure_at: startedAt, return_at: endedAt } = it;
      if (typeof unkoNo !== "string" || !/^\d{22,23}$/.test(unkoNo)) continue;
      if (typeof startedAt !== "string" || typeof endedAt !== "string" || endedAt < from || endedAt > to) continue;
      const operationNo = unkoNo.slice(0, 22);
      const op = byNo.get(operationNo) ?? { operationNo, driverCds: [], startedAt, endedAt };
      const cd = String(it.driver_cd);
      if (!op.driverCds.includes(cd)) op.driverCds.push(cd);
      byNo.set(operationNo, op);
    }
  }
  return [...byNo.values()].sort((a, b) => b.endedAt.localeCompare(a.endedAt));
}

/** 解析済み・試す回数を使い切った運行を除く。 */
export function pendingOperations(
  ops: readonly Net780WatchOperation[],
  rows: readonly { operation_no: string; attempts: number; done: number }[],
): Net780WatchOperation[] {
  const skip = new Set(rows.filter((r) => r.done || r.attempts >= NET780_WATCH_MAX_ATTEMPTS).map((r) => r.operation_no));
  return ops.filter((o) => !skip.has(o.operationNo));
}

/** 帰庫の日ごとの件数 (新しい日から)。新しい順に処理するので、残りがどの日まで進んだかをログで読める。 */
export function countByDay(ops: readonly Net780WatchOperation[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of ops) {
    const day = o.endedAt.slice(0, 10);
    out[day] = (out[day] ?? 0) + 1;
  }
  return out;
}
