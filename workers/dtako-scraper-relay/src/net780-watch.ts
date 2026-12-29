/**
 * `POST /cron/net780-watch` (6 時間ごと) の pure ロジック: 社内のデジタコの運行を 1 日ずつ引き、NET780 の生データを
 * 取る運行を決める。取得・解析・保存は DO (`runNet780Watch`) が持つ。
 *
 * 運行の一覧は社内 (勤怠 Worker の `GET /api/kintai/reading-dates?date=`) から引く。画面の運行一覧 (alc) は
 * 1:00 に前日分を入れるだけで、その後の編集が入らないため。**社内の DB は重いので、1 回に読むのは 3 日分だけ**を
 * 1 日ずつ順に読む。見つけた運行は D1 `net780_analyses` に覚え、時間切れや失敗の残りはそこから拾う。
 */

/** 帰庫がこれより前の運行は取りに行かない (日)。 */
export const NET780_WATCH_DAYS = 7;
/** 1 運行を試す回数の上限。theearth に生データが無い運行を試し続けない。 */
export const NET780_WATCH_MAX_ATTEMPTS = 5;
/** `alarm()` 1 回で新しい運行に着手する時間の上限 (alarm の上限は 15 分)。残りは積み直して次の alarm で続ける。
 * 間に日次の取り込みなど、ほかの待ちを通す。 */
export const NET780_WATCH_BUDGET_MS = 5 * 60 * 1000;
/** 解析のために取った zip を R2 に置いておく日数。過ぎたら消す (必要なら theearth から取り直せる)。 */
export const NET780_WATCH_ZIP_DAYS = 7;

export interface Net780WatchOperation {
  operationNo: string;
  driverCds: string[];
  /** 出庫・帰庫 (日本時間 `YYYY-MM-DD HH:MM:SS`) */
  startedAt: string;
  endedAt: string;
}

/** `now` の `days` 日前の、日本時間の壁時計 (`YYYY-MM-DD HH:MM:SS`)。 */
export function jstDaysAgo(now: Date, days: number): string {
  return new Date(now.getTime() + 9 * 3_600_000 - days * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * この回に一覧を読む日 (日本時間、新しい順)。今日・昨日と、2〜5 日前のうち 1 日。運行は帰庫の後、カードを読んでから
 * 社内に入るので、遅れて入ったものを拾うために古い日も 1 日 4 回の cron で一巡する。
 */
export function net780WatchDays(now: Date): string[] {
  const slot = Math.floor(Number(jstDaysAgo(now, 0).slice(11, 13)) / 6);
  return [0, 1, 2 + slot].map((d) => jstDaysAgo(now, d).slice(0, 10));
}

/** `reading-dates` の応答から、その日に帰庫した運行。2 人乗務は 1 運行にまとめ、形の崩れた行は落とす。 */
export function pickWatchOperations(res: unknown, day: string): Net780WatchOperation[] {
  const items = (res as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error("reading-dates の応答に items がありません");
  const byNo = new Map<string, Net780WatchOperation>();
  for (const it of items as Record<string, unknown>[]) {
    const { unko_no: unkoNo, departure_at: startedAt, return_at: endedAt } = it;
    if (typeof unkoNo !== "string" || !/^\d{22,23}$/.test(unkoNo)) continue;
    if (typeof startedAt !== "string" || typeof endedAt !== "string" || !endedAt.startsWith(day)) continue;
    const operationNo = unkoNo.slice(0, 22);
    const op = byNo.get(operationNo) ?? { operationNo, driverCds: [], startedAt, endedAt };
    op.driverCds.push(String(it.driver_cd));
    byNo.set(operationNo, op);
  }
  return [...byNo.values()];
}

/** 帰庫の日ごとの件数。新しい順に処理するので、残りがどの日まで進んだかをログで読める。 */
export function countByDay(ops: readonly { ended_at: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const o of ops) {
    const day = o.ended_at.slice(0, 10);
    out[day] = (out[day] ?? 0) + 1;
  }
  return out;
}
