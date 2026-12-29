/** 道路の形を highways.json の 1 本 (1e-5 度の整数で [経度, 緯度, 差分経度, 差分緯度, ...]) にする。 */

/** 間引きで形がずれてよい上限 (m)。路線上かどうかは 50m で見るので十分小さい。 */
const TOLERANCE_M = 5
export const M_PER_DEG = 111_320

/** Douglas-Peucker。 */
function simplify(points) {
  const keep = new Set([0, points.length - 1])
  const stack = [[0, points.length - 1]]
  while (stack.length) {
    const [a, b] = stack.pop()
    const k = Math.cos(points[a][1] * Math.PI / 180) * M_PER_DEG
    const dx = (points[b][0] - points[a][0]) * k
    const dy = (points[b][1] - points[a][1]) * M_PER_DEG
    const len2 = dx * dx + dy * dy
    let far = 0
    let at = 0
    for (let i = a + 1; i < b; i++) {
      const x = (points[i][0] - points[a][0]) * k
      const y = (points[i][1] - points[a][1]) * M_PER_DEG
      const t = len2 ? Math.max(0, Math.min(1, (x * dx + y * dy) / len2)) : 0
      const d = Math.hypot(x - t * dx, y - t * dy)
      if (d > far) [far, at] = [d, i]
    }
    if (far > TOLERANCE_M) {
      keep.add(at)
      stack.push([a, at], [at, b])
    }
  }
  return [...keep].sort((x, y) => x - y).map(i => points[i])
}

/** [経度, 緯度] の並び → 1 本 */
export const encode = (line) => {
  const q = simplify(line).map(p => [Math.round(p[0] * 1e5), Math.round(p[1] * 1e5)])
  return q.flatMap((p, i) => i ? [p[0] - q[i - 1][0], p[1] - q[i - 1][1]] : p)
}
