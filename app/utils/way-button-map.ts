/** `/way-buttons` の地図に出す「要記憶」の道 */

export const REMEMBERED_COLOR = '#9333ea'

/** relay の `TrackPoint`: [押してからの秒, 緯度, 経度, 前の点からの最高速度]。約 1 分に 1 点 */
export type TrackPoint = [secs: number, lat: number, lon: number, kmh: number]

/** これより空いた 2 点の間は、どこを走ったか分からないので線でつながない (relay `net780-remember.ts` と同じ)。 */
const MAX_GAP_SECS = 150

/** 点の並びを、途切れた所で分けた線にする。 */
export function trackPaths(points: TrackPoint[]): { lat: number, lng: number }[][] {
  const paths: { lat: number, lng: number }[][] = []
  points.forEach(([secs, lat, lng], i) => {
    if (i === 0 || secs - points[i - 1]![0] > MAX_GAP_SECS) paths.push([])
    paths.at(-1)!.push({ lat, lng })
  })
  return paths
}
