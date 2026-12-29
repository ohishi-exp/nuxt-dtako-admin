#!/usr/bin/env node
// 国土数値情報 N06 (高速道路時系列) から、現況の路線形状だけを抜いた
// workers/dtako-scraper-relay/src/n06-highways.json を作る。N06 は年 1 回の更新なので、新しい版が出たら流し直す。
//
//   1. https://nlftp.mlit.go.jp/ksj/ の「高速道路時系列」から N06-YY_GML.zip を落として展開
//   2. node scripts/n06/build.mjs <展開先>/UTF-8/N06-YY_HighwaySection.geojson 20YY
//
// 出力: { year, lines }。lines の 1 本は 1e-5 度の整数で [経度, 緯度, 差分経度, 差分緯度, ...]。
// 使うのは設置期間の終了年が 9999 (= 現況) の路線だけ。N06 は現況としての利用が CC BY 4.0、
// 時系列としての利用は非商用なので、過去の路線は載せない。
import { readFileSync, writeFileSync } from 'node:fs'

const [src, year] = process.argv.slice(2)
if (!src || !/^\d{4}$/.test(year ?? '')) {
  console.error('usage: node scripts/n06/build.mjs <HighwaySection.geojson> <YYYY>')
  process.exit(1)
}

/** 間引きで形がずれてよい上限 (m)。路線上かどうかは 50m で見るので十分小さい。 */
const TOLERANCE_M = 5
const M_PER_DEG = 111_320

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

const lines = JSON.parse(readFileSync(src, 'utf8')).features
  .filter(f => String(f.properties.N06_003) === '9999')
  .flatMap(f => f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates)
  .map((line) => {
    const q = simplify(line).map(p => [Math.round(p[0] * 1e5), Math.round(p[1] * 1e5)])
    return q.flatMap((p, i) => i ? [p[0] - q[i - 1][0], p[1] - q[i - 1][1]] : p)
  })

if (!lines.length) throw new Error('現況 (N06_003 = 9999) の路線が 1 本もありません')
const out = new URL('../../workers/dtako-scraper-relay/src/n06-highways.json', import.meta.url)
writeFileSync(out, `${JSON.stringify({ year: Number(year), lines })}\n`)
console.log(`${lines.length} 本を書き出しました`)
