/**
 * 候補を「アウト」「数えない」「人が見る」に分ける pure ロジック。人の印があればそちらが先。
 *
 * 65km/h を超えた点ごとに、上から順に最初に当てはまったもので決める (2026-12-29 に決めた):
 * 1. 制限速度が 65km/h を超える道 (70 以上) → 押してよい
 * 2. 制限速度が 65km/h 以下と書いてある道 → アウト
 * 3. 書いていない道で、人が決めた道として道路データに取り込み済み (週 1 回) → その決定のとおり
 * 4. 書いていない道で、人が押してよいと決めた道 (`free-roads.json`・「誤検知」の線) → 押してよい
 * 5. 書いていない道 → 法定の 60km/h とみなしてアウト (70 以上は必ず指定がある)
 * 6. 近くに幹線が無い所 → 「記憶済み」の線の上ならアウト、でなければ分からない (道路データは専用道を除いてあるので、新しい専用道かもしれない)
 *
 * 1 点でもアウトならアウト、無くて分からない点があれば人が見る、全部押してよければ数えない。
 * 保存はしない。読むたびに出すので、印を付け外しすると過去の候補にもすぐ効く。
 */
import { GENERAL_ROAD_WARN_KMH, isOnHighway, type HighwayIndex, type WayTrack, type WayUse } from "./net780-analysis";
import { DECIDED_OK, DECIDED_OUT, type PointLimit } from "./net780-limits";

/** 印の付いた線からこの距離 (m) 以内なら同じ道とみなす。200m に広げると別の道が混ざった。 */
const SAME_ROAD_M = 100;
/** GPS は約 1 分に 1 点。これより空いた 2 点の間は、どこを走ったか分からないので道とみなさない。 */
const MAX_GAP_SECS = 150;
const M_PER_DEG = 111_320;

type Point = WayTrack["points"][number];

/** 点から、2 点を結ぶ線までの距離 (m)。 */
function distance([, lat, lon]: Point, a: Point, b: Point): number {
  const k = Math.cos((lat * Math.PI) / 180) * M_PER_DEG;
  const ax = (a[2] - lon) * k;
  const ay = (a[1] - lat) * M_PER_DEG;
  const dx = (b[2] - a[2]) * k;
  const dy = (b[1] - a[1]) * M_PER_DEG;
  const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** 線のどれかの上にあるか。 */
export function onRoads(p: Point, roads: Point[][]): boolean {
  return roads.some((road) =>
    road.some((a, i) => {
      const next = road[i + 1];
      // 次の点が遠い (か無い) ときは、その点の周りだけを見る
      return distance(p, a, next && next[0] - a[0] <= MAX_GAP_SECS ? next : a) <= SAME_ROAD_M;
    }),
  );
}

/** 人が決めた道。`own` = その印を付けた運行 (自分の印で自分を決めないため)。 */
export interface JudgedRoads {
  /** 押してよいと決めて、道の全部を足したもの */
  free: HighwayIndex;
  falsePositive: Array<{ operationNo: string; points: Point[] }>;
  remember: Array<{ operationNo: string; points: Point[] }>;
}
export type WayJudge = "out" | "ok" | "unknown";

/** `limits` は `points` と同じ並び。`unspecifiedAt` = 超えた点のうち、制限速度がどこにも書いていない道の上のもの (番号)。 */
export function judgeTrack(points: Point[], limits: PointLimit[], roads: JudgedRoads, operationNo: string): { judge: WayJudge; unspecifiedAt: number[] } {
  const others = (list: JudgedRoads["remember"]) => list.filter((r) => r.operationNo !== operationNo).map((r) => r.points);
  const falsePositive = others(roads.falsePositive);
  const remember = others(roads.remember);
  const of = (i: number): WayJudge => {
    const p = points[i];
    const [kmh, , source] = limits[i] ?? [0, "", 0];
    if (source === DECIDED_OUT) return "out";
    if (source === DECIDED_OK) return "ok";
    if (kmh) return kmh > GENERAL_ROAD_WARN_KMH ? "ok" : "out";
    if (isOnHighway(roads.free, p[1], p[2]) || onRoads(p, falsePositive)) return "ok";
    return limits[i] || onRoads(p, remember) ? "out" : "unknown";
  };
  const unspecifiedAt: number[] = [];
  const judges = points.flatMap((p, i) => {
    // 点の速度は「前の点からここまでの最高」なので、前の点が押してよい道なら、超えたのはその道の上
    if (p[3] <= GENERAL_ROAD_WARN_KMH || (i > 0 && of(i - 1) === "ok")) return [];
    const [kmh, , source] = limits[i] ?? [1, "", 0];
    if (!kmh && source < DECIDED_OUT) unspecifiedAt.push(i);
    return [of(i)];
  });
  return { judge: judges.includes("out") ? "out" : judges.includes("unknown") ? "unknown" : "ok", unspecifiedAt };
}

/** 人の印も手で足した道も使わない = 道路データだけでの判定 */
export const NO_ROADS: JudgedRoads = { free: new Map(), falsePositive: [], remember: [] };

/**
 * 候補に `judge`、道路データだけでの判定 `data_judge`、超えた所の制限速度が書いていない道の名前 `unspecified_roads` を足す。
 * 線か制限速度がまだ無い候補には足さない。
 */
export function markWays<W extends Pick<WayUse, "button" | "start" | "verdict">>(
  ways: W[],
  tracks: WayTrack[],
  limits: PointLimit[][] | null,
  roads: JudgedRoads,
  operationNo: string,
): Array<W & { judge?: WayJudge; data_judge?: WayJudge; unspecified_roads?: string[] }> {
  return ways.map((w) => {
    const i = tracks.findIndex((t) => t.button === w.button && t.start === w.start);
    if (w.verdict !== "candidate" || i < 0 || !limits) return w;
    const { judge } = judgeTrack(tracks[i].points, limits[i], roads, operationNo);
    const data = judgeTrack(tracks[i].points, limits[i], NO_ROADS, operationNo);
    const names = data.unspecifiedAt.map((at) => limits[i][at]![1]).filter(Boolean);
    return { ...w, judge, data_judge: data.judge, unspecified_roads: [...new Set(names)] };
  });
}
