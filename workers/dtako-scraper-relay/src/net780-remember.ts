/**
 * 人が見なくても区分が決まる候補を、線 (`tracks`) から見分ける pure ロジック。人の印があればそちらが先。
 *
 * - 判定の後で道路データに足した道を走っていた → 誤検知
 * - 人が「要記憶」(65km/h 超がありえない一般道) を付けた道と同じ道を走っていた → 確認済み
 *
 * 保存はしない。読むたびに出すので、印を付け外しした・道を足したら、過去の候補にもすぐ効く。
 *
 * 印の付いた 63 回で、別の運行の「要記憶」と照らして決めた (2026-12-29): 100m・半分以上なら当たった候補は
 * 「確認済み」と「要記憶」だけで、誤検知は 0。200m に広げると誤検知が混ざる。
 */
import { GENERAL_ROAD_WARN_KMH, isOnHighway, type HighwayIndex, type WayTrack, type WayUse } from "./net780-analysis";

const SAME_ROAD_M = 100;
const SAME_ROAD_RATIO = 0.5;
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

/** 65km/h を超えた点の半分以上が、覚えた道のどれかの上にあるか。 */
export function onRememberedRoad(points: Point[], roads: Point[][]): boolean {
  const over = points.filter((p) => p[3] > GENERAL_ROAD_WARN_KMH);
  const near = over.filter((p) =>
    roads.some((road) =>
      road.some((a, i) => {
        const next = road[i + 1];
        // 次の点が遠い (か無い) ときは、その点の周りだけを見る
        return distance(p, a, next && next[0] - a[0] <= MAX_GAP_SECS ? next : a) <= SAME_ROAD_M;
      }),
    ),
  );
  return over.length > 0 && near.length >= over.length * SAME_ROAD_RATIO;
}

/** 線が一度でも専用道に乗っているか (乗っていれば、今の道路データなら候補にならない)。 */
export function touchesHighway(points: Point[], index: HighwayIndex): boolean {
  return points.some(([, lat, lon]) => isOnHighway(index, lat, lon));
}

/**
 * 候補に `on_road` (今の道路データに載っている道か) と `auto` (人の印が無いときの区分) を足す。
 * `roads` は別の運行の「要記憶」の線 (自分の印で自分を決めない)。
 */
export function markWays<W extends Pick<WayUse, "button" | "start" | "verdict">>(
  ways: W[],
  tracks: WayTrack[],
  onRoad: (points: Point[]) => boolean,
  roads: Array<{ points: Point[] }>,
): Array<W & { on_road?: boolean; auto?: "false_positive" | "confirmed" | null }> {
  return ways.map((w) => {
    const track = tracks.find((t) => t.button === w.button && t.start === w.start);
    if (w.verdict !== "candidate" || !track) return w;
    const on_road = onRoad(track.points);
    const remembered = onRememberedRoad(track.points, roads.map((r) => r.points));
    return { ...w, on_road, auto: on_road ? "false_positive" : remembered ? "confirmed" : null };
  });
}
