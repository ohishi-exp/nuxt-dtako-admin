#!/usr/bin/env node
// 自動車専用道の路線形状 workers/dtako-scraper-relay/src/highways.json を作る。年 1 回、N06 の新しい版が出たら流し直す。
//
//   1. https://nlftp.mlit.go.jp/ksj/ の「高速道路時系列」から N06-YY_GML.zip を落として展開
//   2. OpenStreetMap の日本の自動車専用道を取る (約 60MB):
//      curl -o osm.json https://overpass-api.de/api/interpreter --data-urlencode 'data=[out:json][timeout:90];
//        area["ISO3166-1"="JP"][admin_level=2]->.j;
//        (way(area.j)["motorroad"="yes"];way(area.j)["highway"="motorway"];
//         way(area.j)["name"="八木山バイパス"]["toll"="yes"];);out tags geom;'
//   3. node scripts/highways/build.mjs <展開先>/UTF-8/N06-YY_HighwaySection.geojson osm.json 20YY
//
// **N06 だけでは足りない。** 有明海沿岸道路・島原道路など、地域高規格道路の自動車専用道が載っておらず、正しく「専用」を
// 押した操作が候補に出た (2026-12-29)。OSM からは N06 に無い区間だけを足す (容量とメモリのため)。
//
// 八木山バイパス (篠栗IC〜穂波東IC) は専用道の印が無い有料道路だが、「高速」「専用」で走ってよい道として足す (2026-12-29)。
//
// 出力: { year, lines }。lines の 1 本は 1e-5 度の整数で [経度, 緯度, 差分経度, 差分緯度, ...]。
// ライセンス: N06 は CC BY 4.0 (現況 = 設置期間の終了年 9999 の利用に限る。時系列の利用は非商用なので過去の路線は載せない)、
// OSM は ODbL (© OpenStreetMap contributors)。どちらも画面に出典を出す。
import { readFileSync, writeFileSync } from 'node:fs'

const [n06Path, osmPath, year] = process.argv.slice(2)
if (!osmPath || !/^\d{4}$/.test(year ?? '')) {
  console.error('usage: node scripts/highways/build.mjs <HighwaySection.geojson> <osm.json> <YYYY>')
  process.exit(1)
}

/** 間引きで形がずれてよい上限 (m)。路線上かどうかは 50m で見るので十分小さい。 */
const TOLERANCE_M = 5
/** OSM の区間のうち、N06 の路線からこの距離 (m) より離れた点があるものだけを足す。 */
const COVERED_M = 40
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

const n06 = JSON.parse(readFileSync(n06Path, 'utf8')).features
  .filter(f => String(f.properties.N06_003) === '9999')
  .flatMap(f => f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates)
if (!n06.length) throw new Error('現況 (N06_003 = 9999) の路線が 1 本もありません')

const CELL = 0.01
const cell = deg => Math.floor(deg / CELL)
const grid = new Map()
for (const line of n06) {
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]]
    for (let x = cell(Math.min(a[0], b[0])) - 1; x <= cell(Math.max(a[0], b[0])) + 1; x++) {
      for (let y = cell(Math.min(a[1], b[1])) - 1; y <= cell(Math.max(a[1], b[1])) + 1; y++) {
        const key = `${x},${y}`
        if (!grid.has(key)) grid.set(key, [])
        grid.get(key).push([a, b])
      }
    }
  }
}
function covered([lon, lat]) {
  const k = Math.cos(lat * Math.PI / 180) * M_PER_DEG
  return (grid.get(`${cell(lon)},${cell(lat)}`) ?? []).some(([a, b]) => {
    const [ax, ay] = [(a[0] - lon) * k, (a[1] - lat) * M_PER_DEG]
    const [dx, dy] = [(b[0] - a[0]) * k, (b[1] - a[1]) * M_PER_DEG]
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)))
    return Math.hypot(ax + t * dx, ay + t * dy) <= COVERED_M
  })
}
const osm = JSON.parse(readFileSync(osmPath, 'utf8')).elements
  .filter(e => e.geometry)
  .map(e => e.geometry.map(p => [p.lon, p.lat]))
  .filter(line => !line.every(covered))

const encode = (line) => {
  const q = simplify(line).map(p => [Math.round(p[0] * 1e5), Math.round(p[1] * 1e5)])
  return q.flatMap((p, i) => i ? [p[0] - q[i - 1][0], p[1] - q[i - 1][1]] : p)
}
const out = new URL('../../workers/dtako-scraper-relay/src/highways.json', import.meta.url)
writeFileSync(out, `${JSON.stringify({ year: Number(year), lines: [...n06, ...osm].map(encode) })}\n`)
console.log(`N06 ${n06.length} 本 + OSM ${osm.length} 本を書き出しました`)
