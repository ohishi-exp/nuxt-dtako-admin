/**
 * 車載器の元の記録 (`net780_analyses.origin`) と、社内のデジタコの今のイベントを比べて、後から編集された所を出す pure ロジック
 * (`GET /restraint-api/net780-ways/edits`)。
 *
 * - ボタン (専用・高速・積み・降し) は、社内の行の開始・終了と秒まで同じになる (1 秒の丸めだけ違う)。
 *   編集していない 5 運行・114 回で全部一致した (2026-12-29)
 * - 休憩・休息にはボタンが無いので、その間に車が動いていれば編集とみなす (同じ 5 運行で 0 件)
 *
 * 運転を休憩に変えた、休憩を消した、のうち後ろのほうは分からない (元の記録に休憩という印が無いため)。
 */
import type { Net780Analysis } from "./net780-analysis";
import { wallSeconds } from "./net780-spd";

/** この秒数以内の違いは丸め。 */
const ROUND_SECS = 2;
/** 社内のイベント名 → 車載器のボタン */
const BUTTON_OF: Record<string, string> = { 専用道: "専用", 高速道: "高速", 積み: "積み", 降し: "降し" };

type Span = [name: string, start: string, end: string];

export interface Net780Edit {
  /** changed = 時刻か種類が違う / added = 元に無い / removed = 消えた / moving = 休憩・休息なのに動いている */
  kind: "changed" | "added" | "removed" | "moving";
  /** 車載器の記録 (added・moving では null) */
  origin: Span | null;
  /** 社内の今の行 (removed では null) */
  now: Span | null;
  /** moving のとき、動いていた秒数 */
  moving_secs?: number;
}

/** `day-events` の応答から、その日に始まったその運行の行。前日から続く行も返ってくるので落とす (前日の応答にある)。 */
export function pickOperationEvents(res: unknown, operationNo: string, day: string): Span[] {
  const events = (res as { events?: unknown } | null)?.events;
  if (!Array.isArray(events)) throw new Error("day-events の応答に events がありません");
  return (events as Record<string, unknown>[]).flatMap(({ source, unko_no: no, state, datetime, end_datetime: end }): Span[] =>
    source === "dtako_events" && String(no).startsWith(operationNo) && String(datetime).startsWith(day) && typeof end === "string"
      ? [[String(state), String(datetime), end]]
      : [],
  );
}

const overlap = ([, s1, e1]: Span, [, s2, e2]: Span) =>
  Math.min(wallSeconds(e1), wallSeconds(e2)) - Math.max(wallSeconds(s1), wallSeconds(s2));
const near = (a: string, b: string) => Math.abs(wallSeconds(a) - wallSeconds(b)) <= ROUND_SECS;
const sameTime = (a: Span, b: Span) => near(a[1], b[1]) && near(a[2], b[2]);

export function net780Edits(origin: Net780Analysis["origin"], events: readonly Span[]): Net780Edit[] {
  const edits: Net780Edit[] = [];
  let before = origin.filter(([name]) => name !== "運転");
  let after = events.flatMap(([state, s, e]): Span[] => (BUTTON_OF[state] ? [[BUTTON_OF[state], s, e]] : []));
  /** 条件に合う相手を 1 対 1 で組にして外す */
  const pair = (match: (a: Span, b: Span) => boolean, on: (a: Span, b: Span) => void) => {
    before = before.filter((a) => {
      const b = after.find((x) => match(a, x));
      if (!b) return true;
      after = after.filter((x) => x !== b);
      on(a, b);
      return false;
    });
  };
  const changed = (a: Span, b: Span) => void edits.push({ kind: "changed", origin: a, now: b });
  pair((a, b) => a[0] === b[0] && sameTime(a, b), () => {});
  pair(sameTime, changed); // 種類だけ変えた
  pair((a, b) => a[0] === b[0] && overlap(a, b) > 0, changed); // 時刻を変えた
  edits.push(...before.map((a): Net780Edit => ({ kind: "removed", origin: a, now: null })));
  edits.push(...after.map((b): Net780Edit => ({ kind: "added", origin: null, now: b })));

  const drives = origin.filter(([name]) => name === "運転");
  for (const rest of events.filter(([state]) => state === "休憩" || state === "休息")) {
    const secs = drives.reduce((sum, d) => sum + Math.max(0, overlap(rest, d)), 0);
    if (secs > ROUND_SECS) edits.push({ kind: "moving", origin: null, now: rest, moving_secs: secs });
  }
  const at = (e: Net780Edit) => (e.origin ?? e.now)![1];
  return edits.sort((a, b) => at(a).localeCompare(at(b)));
}
