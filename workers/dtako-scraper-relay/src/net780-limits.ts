/**
 * 候補の線の各点が走っていた道と、その制限速度を、全国の道路データ (`scripts/road-limits/build.py` が週 1 回作る
 * R2 `road-limits/{x}_{y}.json`) から引く pure ロジック。高速・専用道はこのデータに入っていない。
 */
import type { TrackPoint } from "./net780-analysis";

/** [制限速度 (0 = 書いていない), 出所, 名前, [経度, 緯度, 差分経度, 差分緯度, ...]] (1e-5 度の整数) */
export type LimitRoad = [kmh: number, source: number, name: string, shape: number[]];
/** 点ごとの [制限速度 (0 = 書いていない), 道の名前, 出所]。null = 近くに幹線が無い */
export type PointLimit = [kmh: number, name: string, source: number] | null;
/** 出所のうち、人の印を結合した道 (`build.py` の `DECIDED`)。4 = 要記憶 (アウト)、5 = 誤検知 (押してよい) */
export const DECIDED_OUT = 4;
export const DECIDED_OK = 5;

/** タイル 1 枚の幅 (1e-5 度)。`build.py` の `TILE` と同じ。 */
const TILE = 50_000;
/** この距離 (m) までの道を、走っていた道とみなす。 */
const NEAR_M = 30;
const M_PER_UNIT = 1.1132;

export const tileOf = ([, lat, lon]: TrackPoint): string => `${Math.floor((lon * 1e5) / TILE)}_${Math.floor((lat * 1e5) / TILE)}`;

/** 1 枚のタイルの中で、それぞれの点に一番近い道。タイルは大きいので、呼び手は 1 枚ずつ渡して捨てる。 */
export function matchLimits(points: TrackPoint[], roads: LimitRoad[]): PointLimit[] {
  const at = points.map(([, lat, lon]) => ({ x: lon * 1e5, y: lat * 1e5, k: Math.cos((lat * Math.PI) / 180), best: NEAR_M / M_PER_UNIT, road: null as PointLimit }));
  // 点を 0.01 度の升に入れておき、道の線分ごとに近い升の点だけを見る
  const cells = new Map<string, typeof at>();
  for (const p of at) {
    const key = `${Math.floor(p.x / 1000)},${Math.floor(p.y / 1000)}`;
    cells.set(key, [...(cells.get(key) ?? []), p]);
  }
  for (const [kmh, source, name, shape] of roads) {
    let [x, y] = shape;
    for (let i = 2; i < shape.length; i += 2) {
      const dx = shape[i];
      const dy = shape[i + 1];
      for (let cx = Math.floor((Math.min(x, x + dx) - 50) / 1000); cx <= Math.floor((Math.max(x, x + dx) + 50) / 1000); cx++) {
        for (let cy = Math.floor((Math.min(y, y + dy) - 50) / 1000); cy <= Math.floor((Math.max(y, y + dy) + 50) / 1000); cy++) {
          for (const p of cells.get(`${cx},${cy}`) ?? []) {
            const ax = (x - p.x) * p.k;
            const ay = y - p.y;
            const ex = dx * p.k;
            const t = Math.max(0, Math.min(1, -(ax * ex + ay * dy) / (ex * ex + dy * dy || 1)));
            const d = Math.hypot(ax + t * ex, ay + t * dy);
            if (d < p.best) [p.best, p.road] = [d, [kmh, name, source]];
          }
        }
      }
      x += dx;
      y += dy;
    }
  }
  return at.map((p) => p.road);
}
