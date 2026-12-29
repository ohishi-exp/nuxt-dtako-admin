/**
 * 制限速度がどこにも書いていない道 (ふつうは 60km/h とみなしてアウト) のうち、「押してよい」例外を人が道ごとに決めるための
 * pure ロジック (画面 `/way-button-roads` と MCP)。
 * 決めた道は週 1 回 `scripts/road-limits/build.py` が全国の道路データに取り込む。
 */
import { GENERAL_ROAD_WARN_KMH, type TrackPoint } from "./net780-analysis";
import { DECIDED_OUT, type LimitRoad, matchLimits, type PointLimit } from "./net780-limits";
import { judgeTrack, NO_ROADS } from "./net780-remember";

const MAX_GAP_SECS = 150;
/** 2 点の間の区間を拾うときの余白 (1e-5 度。約 200m)。`build.py` の `PAD` と同じ */
const PAD = 200;
/** 道の上かを詳しく見る範囲 (1e-5 度。約 45m。`net780-limits.ts` の 30m より広ければよい) */
const NEAR = 50;

export interface MarkKey {
  operation_no: string;
  button: string;
  start: string;
}
export interface MarkedTrack extends MarkKey {
  status: string;
  note: string;
  driver_cds: string[];
  points: TrackPoint[];
  limits: PointLimit[];
}
export interface RoadDecision {
  road: string;
  status: "out" | "ok";
  marks: MarkKey[];
  decided_by: string | null;
  decided_at: string;
}
export interface RoadToDecide {
  road: string;
  /** この道で 65km/h を超えた、印の付いた操作。`over_at` = その点の番号、`decision` = この操作を見て決めた最後の結果、
   * `merged` = その点が全部、もう道路データに取り込まれている */
  marks: Array<Omit<MarkedTrack, "limits"> & { over_at: number[]; merged: boolean; decision: Pick<RoadDecision, "status" | "decided_by" | "decided_at"> | null }>;
}

export const sameMark = (a: MarkKey, b: MarkKey): boolean => a.operation_no === b.operation_no && a.button === b.button && a.start === b.start;

/**
 * 「誤検知」の印が付いた、制限速度の書いていない道を名前ごとにまとめる (同じ道の「記憶済み」の印も並べる)。
 * 決めた道は、取り込まれた後も残す (決め直せるように)。名前の無い道は決めようが無いので出さない。
 */
export function roadsToDecide(tracks: MarkedTrack[], decisions: RoadDecision[]): RoadToDecide[] {
  const roads = new Map<string, RoadToDecide>();
  for (const { limits, ...t } of tracks) {
    const byRoad = new Map<string, number[]>();
    const decidedAt = (i: number) => (limits[i]?.[2] ?? 0) >= DECIDED_OUT;
    const { unspecifiedAt } = judgeTrack(t.points, limits, NO_ROADS, t.operation_no);
    const over = t.points.flatMap((p, i) => (p[3] > GENERAL_ROAD_WARN_KMH && (decidedAt(i) || unspecifiedAt.includes(i)) ? [i] : []));
    for (const i of over) {
      const road = limits[i]![1];
      if (road) byRoad.set(road, [...(byRoad.get(road) ?? []), i]);
    }
    for (const [road, over_at] of byRoad) {
      const last = decisions.filter((d) => d.road === road && d.marks.some((m) => sameMark(m, t))).at(-1);
      const entry = roads.get(road) ?? { road, marks: [] };
      entry.marks.push({ ...t, over_at, merged: over_at.every(decidedAt), decision: last ? { status: last.status, decided_by: last.decided_by, decided_at: last.decided_at } : null });
      roads.set(road, entry);
    }
  }
  return [...roads.values()].filter((r) => r.marks.some((m) => m.decision || m.merged || m.status === "false_positive")).sort((a, b) => b.marks.length - a.marks.length || a.road.localeCompare(b.road, "ja"));
}

/** 決めると取り込まれる区間か。`shapes` は 1 つの名前の道だけ。`build.py` の `decide` と同じ決め方。 */
export function decidedLines(shapes: LimitRoad[], tracks: TrackPoint[][]): boolean[] {
  const took = shapes.map(() => false);
  const path = shapes.map(([, , , s]) => {
    let [x, y] = s;
    const out = [[x, y]];
    for (let i = 2; i < s.length; i += 2) out.push([(x += s[i]), (y += s[i + 1])]);
    return out;
  });
  const boxes = path.map((line) => {
    const [xs, ys] = [line.map(([x]) => x), line.map(([, y]) => y)];
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  });
  for (const points of tracks) {
    // 点ごとに、その上にいた道。先に四角で絞る (長い国道は何百本もある)
    const near = points.map((p) =>
      boxes.flatMap(([x0, y0, x1, y1], s) => {
        const [x, y] = [p[2] * 1e5, p[1] * 1e5];
        if (x < x0 - NEAR || x > x1 + NEAR || y < y0 - NEAR || y > y1 + NEAR) return [];
        return matchLimits([p], [shapes[s]])[0] ? [s] : [];
      }),
    );
    points.forEach((p, i) => {
      const on = near[i];
      if (!on.length || p[3] <= GENERAL_ROAD_WARN_KMH) return;
      for (const s of on) took[s] = true;
      const q = points[i - 1];
      const before = near[i - 1] ?? [];
      if (!before.length || p[0] - q[0] > MAX_GAP_SECS) return;
      // 点の速度は「前の点からここまでの最高」なので、前の点がいた区間も採る
      for (const s of before) took[s] = true;
      const [x0, x1] = [Math.min(p[2], q[2]) * 1e5 - PAD, Math.max(p[2], q[2]) * 1e5 + PAD];
      const [y0, y1] = [Math.min(p[1], q[1]) * 1e5 - PAD, Math.max(p[1], q[1]) * 1e5 + PAD];
      path.forEach((line, s) => {
        if (line.every(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) took[s] = true;
      });
    });
  }
  return shapes.map(([kmh], s) => took[s] && kmh === 0);
}

/** 決定の本文を検査する。`status` = null は、その印についての決定を取り消す。 */
export function parseRoadDecision(body: unknown): { road: string; status: "out" | "ok" | null; marks: MarkKey[] } | { error: string } {
  const { road, status, marks } = (body ?? {}) as Record<string, unknown>;
  if (typeof road !== "string" || !road) return { error: "road (道の名前) がありません" };
  if (status !== "out" && status !== "ok" && status !== null) return { error: "status は out・ok・null のどれかです" };
  if (!Array.isArray(marks) || !marks.length || marks.length > 200) return { error: "marks は 1〜200 件です" };
  const keys = marks.map((m) => ({ operation_no: m?.operation_no, button: m?.button, start: m?.start }));
  if (keys.some((m) => Object.values(m).some((v) => typeof v !== "string"))) return { error: "marks には operation_no・button・start が要ります" };
  return { road, status, marks: keys };
}
