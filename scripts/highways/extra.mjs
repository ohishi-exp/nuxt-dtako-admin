#!/usr/bin/env node
// 制限速度がどこにも書いていない道のうち、「専用」「高速」で走ってよいと人が決めた道 (extra-roads.json) の形を
// free-roads.json に作る。制限速度の分かる道は、ここに足しても効かない (relay の `net780-remember.ts`)。
//
//   node scripts/highways/extra.mjs
//
// 材料は MCP の `get_way_button_roads_to_add` (足す前の「誤検知」)。どの道かを地図で確かめ、extra-roads.json に 1 件足して流す。
// - query = OpenStreetMap の way の絞り込み、bbox = [南, 西, 北, 東]。**全部の点が bbox に入る区間だけ**を足す
// - 信号のある区間まで足すと、そこで押しても候補に出なくなる。IC だけで出入りする所で切る
import { readFileSync, writeFileSync } from 'node:fs'
import { encode } from './geometry.mjs'

const HOSTS = ['overpass-api.de', 'overpass.private.coffee', 'overpass.kumi.systems']
const roads = JSON.parse(readFileSync(new URL('./extra-roads.json', import.meta.url), 'utf8'))
const out = new URL('../../workers/dtako-scraper-relay/src/free-roads.json', import.meta.url)

async function overpass(data) {
  const failed = []
  for (const host of [...HOSTS, ...HOSTS]) {
    try {
      const res = await fetch(`https://${host}/api/interpreter`, {
        method: 'POST', body: new URLSearchParams({ data }), headers: { 'user-agent': 'highways-extra' }, signal: AbortSignal.timeout(30_000),
      })
      if (res.ok) return (await res.json()).elements
      failed.push(`${host} ${res.status}`)
    }
    catch (e) {
      failed.push(`${host} ${e.message}`)
    }
  }
  throw new Error(`OpenStreetMap から取れませんでした: ${failed.join(', ')}`)
}

const lines = []
for (const { road, query, bbox } of roads) {
  const [south, west, north, east] = bbox
  const ways = (await overpass(`[out:json][timeout:25];way["highway"]${query}(${bbox.join()});out geom;`))
    .filter(w => w.geometry.every(p => p.lat >= south && p.lat <= north && p.lon >= west && p.lon <= east))
  if (!ways.length) throw new Error(`${road}: 1 本もありません。query と bbox を確かめてください`)
  lines.push(...ways.map(w => encode(w.geometry.map(p => [p.lon, p.lat]))))
  console.log(`${road}: ${ways.length} 本`)
}
writeFileSync(out, `${JSON.stringify({ year: new Date().getFullYear(), lines })}\n`)
