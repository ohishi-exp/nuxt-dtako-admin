/** 「専用」「高速」の確認候補に人が付ける印 (`PUT /restraint-api/net780-ways/review`) の、本文の検査。 */

export const REVIEW_NOTE_MAX = 500;

export interface Net780Review {
  operationNo: string;
  button: string;
  start: string;
  /** null = 印を外す (未確認に戻す) */
  status: "confirmed" | "false_positive" | null;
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
  if (status !== "confirmed" && status !== "false_positive" && status !== null) {
    return { error: "status は confirmed・false_positive・null のどれかです" };
  }
  if (typeof note !== "string" || note.length > REVIEW_NOTE_MAX) return { error: `メモは ${REVIEW_NOTE_MAX} 文字までです` };
  return { operationNo, button, start, status, note: note.trim() };
}
