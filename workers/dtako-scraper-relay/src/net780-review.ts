/** 「専用」「高速」の確認候補に人が付ける印 (`PUT /restraint-api/net780-ways/review`) の、本文の検査。 */

export const REVIEW_NOTE_MAX = 500;

/** 確認済み / 誤検知 / 要記憶 (65km/h 超がありえない一般道。自動で仕分けるために覚える) / 無視 */
export const NET780_REVIEW_STATUSES = ["confirmed", "false_positive", "remember", "ignore"] as const;

export interface Net780Review {
  operationNo: string;
  button: string;
  start: string;
  /** null = 印を外す (未確認に戻す) */
  status: (typeof NET780_REVIEW_STATUSES)[number] | null;
  note: string;
}

export function parseNet780Review(body: unknown): Net780Review | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const { operation_no: operationNo, button, start, status, note = "" } = b;
  if (typeof operationNo !== "string" || !/^\d{22}$/.test(operationNo)) return { error: "operation_no は 22 桁の運行NO です" };
  if (button !== "専用" && button !== "高速") return { error: "button は 専用 か 高速 です" };
  if (typeof start !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(start)) {
    return { error: "start は YYYY-MM-DD HH:MM:SS です" };
  }
  const known = NET780_REVIEW_STATUSES.find((s) => s === status);
  if (!known && status !== null) return { error: `status は ${NET780_REVIEW_STATUSES.join("・")}・null のどれかです` };
  if (typeof note !== "string" || note.length > REVIEW_NOTE_MAX) return { error: `メモは ${REVIEW_NOTE_MAX} 文字までです` };
  return { operationNo, button, start, status: known ?? null, note: note.trim() };
}

/** 北海道 (青森の下北半島は除く) か。印が無くても「無視」に入れる。画面 (`app/pages/way-buttons.vue` の `inHokkaido`) と同じ。 */
export function inHokkaido({ lat, lon }: { lat: number | null; lon: number | null }): boolean {
  return lat !== null && lon !== null && (lat > 41.56 || (lat > 41.35 && lon < 140.8));
}

/** 乗務員CD が全員「0」= 誰の運行か分からない。印が無くても「無視」に入れる (2026-12-30 に決めた)。画面の `noDriver` と同じ。 */
export function noDriver(driverCds: string[]): boolean {
  return driverCds.every((cd) => cd === "0");
}
