/**
 * 帰着予定の画面 (`/return-watch`) の pure 部分。
 *
 * 判断 (ETA・帰着の判定・営業所の座標) はすべて relay (`workers/dtako-scraper-relay/src/return-watch.ts`)
 * にあり、ここは**応答の形と、登録時の初期値**だけを持つ。
 */

/** relay `GET /restraint-api/return-watch` の車両 1 台 (`VehicleSnapshot`)。 */
export interface ReturnWatchVehicle {
  vehicleCd: string
  vehicleName: string | null
  driverCode: string | null
  driverName: string | null
  allState: string | null
  dataDatetime: string | null
  address: string | null
  /** 車輌動態の位置 (取れないときは null / 0) */
  lat?: number | null
  lng?: number | null
}

/** relay の監視行 (一覧用に `line` = 1 行の説明を relay が組んで返す)。 */
export interface ReturnWatchEntry {
  id: number
  vehicle_cd: string
  vehicle_name: string | null
  driver_code: string | null
  driver_name: string | null
  depot_key: string
  status: string
  ended_at: string | null
  eta_updated_at: string | null
  line: string
  /** 行頭の「○○営業所 ←」を省いた 1 行 (営業所の見出しの下に並べる用) */
  line_body?: string
  /** relay の推定 (帰着予定の時刻 `eta` だけを並び順に使う) */
  eta?: { eta: string | null } | null
  /** 今日だけ 1 時間ごとに、この 1 台を送っているか (日付が変われば false に戻る) */
  hourly_today?: boolean
  /** ずっと監視 (帰着しても終わらせず、次の出発を待つ) */
  keep?: boolean
}

export interface ReturnWatchView {
  depots: Array<{ key: string, name: string }>
  watches: ReturnWatchEntry[]
  vehicles: ReturnWatchVehicle[]
  vehicles_updated_at: string | null
}

/**
 * ナンバーの地名 → 帰着先の営業所キー (登録時の**初期値**。画面で変えられる)。
 *
 * ナンバーは登録地であって帰着先ではない (堺ナンバーでも佐賀の仕事を回している車がある、
 * 2026-12-04 の試算で確認) ので、決め打ちにせず選ばせる。当たらなければ空。
 */
const PLATE_DEPOT: Array<[RegExp, string]> = [
  [/^北九州/, 'kitakyushu'],
  [/^(堺|大阪|なにわ|和泉)/, 'osaka'],
  [/^(帯広|十勝)/, 'obihiro'],
  [/^広島/, 'hiroshima'],
  [/^佐賀/, 'saga'],
  [/^長崎/, 'honsha'],
]

export function guessDepotKey(vehicleName: string | null): string {
  const name = (vehicleName ?? '').trim()
  return PLATE_DEPOT.find(([re]) => re.test(name))?.[1] ?? ''
}

/**
 * 登録時に「ずっと監視」を初期値で入れる帰着先 (画面で外せる)。
 * 北九州・大阪は同じ車両が短い運行で何度も戻るので、毎運行登録し直していた (2026-12-11)。
 */
const KEEP_DEFAULT_DEPOTS: ReadonlySet<string> = new Set(['kitakyushu', 'osaka'])

export function defaultKeep(depotKey: string): boolean {
  return KEEP_DEFAULT_DEPOTS.has(depotKey)
}

/** 乗務員の付いた車両を、検索語 (乗務員CD・氏名・ナンバー) で絞る。監視中の車両は除く。 */
export function filterVehicles(
  vehicles: readonly ReturnWatchVehicle[],
  query: string,
  watching: ReadonlySet<string>,
): ReturnWatchVehicle[] {
  const q = query.replace(/[\s　]/g, '')
  return vehicles.filter((v) => {
    if (v.driverCode === null || watching.has(v.vehicleCd)) return false
    if (q === '') return true
    const hay = [v.driverCode, v.driverName, v.vehicleName].map(s => (s ?? '').replace(/[\s　]/g, '')).join(' ')
    return hay.includes(q)
  })
}

export interface ReturnWatchGroup {
  key: string
  name: string
  watches: ReturnWatchEntry[]
}

/**
 * 監視中を営業所ごとに分ける (オーナー指示 2026-12-05「営業所ごとわけて」)。
 * 営業所は `depots` の順 (一覧に無いキーは最後)、中は帰着予定の早い順で、推定できないものは
 * 最後・同じ時刻どうしは登録順。LINE WORKS の毎朝の一覧 (relay `buildDailyMessage`) と同じ並び。
 */
export function groupWatchesByDepot(
  watches: readonly ReturnWatchEntry[],
  depots: ReadonlyArray<{ key: string, name: string }>,
): ReturnWatchGroup[] {
  const order = (key: string) => {
    const i = depots.findIndex(d => d.key === key)
    return i === -1 ? depots.length : i
  }
  const etaOf = (w: ReturnWatchEntry) => {
    const t = w.eta?.eta ? Date.parse(w.eta.eta) : Number.NaN
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t
  }
  const sorted = [...watches].sort((a, b) =>
    order(a.depot_key) - order(b.depot_key) || etaOf(a) - etaOf(b) || a.id - b.id)
  const groups: ReturnWatchGroup[] = []
  for (const w of sorted) {
    let g = groups.at(-1)
    if (!g || g.key !== w.depot_key) {
      g = { key: w.depot_key, name: depots.find(d => d.key === w.depot_key)?.name ?? w.depot_key, watches: [] }
      groups.push(g)
    }
    g.watches.push(w)
  }
  return groups
}

/** 地図に出せる位置か (null・0・範囲外は出さない。relay `isValidLatLng` と同じ線)。 */
export function vehicleLatLng(v: ReturnWatchVehicle | null | undefined): { lat: number, lng: number } | null {
  const lat = v?.lat
  const lng = v?.lng
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (lat === 0 && lng === 0) return null
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  return { lat, lng }
}

/** OpenStreetMap の埋め込み地図 (位置に印、周り約 ±0.08 度 ≒ 十数 km を表示)。 */
export function osmEmbedUrl(p: { lat: number, lng: number }, span = 0.08): string {
  const f = (n: number) => n.toFixed(5)
  const bbox = [p.lng - span, p.lat - span, p.lng + span, p.lat + span].map(f).join(',')
  return `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${f(p.lat)},${f(p.lng)}`
}

/** 一番星のモーダルの 1 行 (relay `GET /restraint-api/return-watch/trips?id=`)。 */
export interface ReturnWatchTrip {
  sale_date: string
  delivery_date: string | null
  customer_name: string
  origin: string
  dest: string
  item_name: string
  quantity: string
  driver_name: string
  kind: 'transport' | 'record' | 'billing'
  role: 'last' | 'cargo' | null
}

export interface ReturnWatchTrips {
  rows: ReturnWatchTrip[]
  /** 同じ車輌C の別の車 (枝番違い) として外した行数 */
  excluded: number
  note?: string
}

/** 行の扱いを短い札で (推定での役割 > 行の種類)。 */
export function tripBadge(t: ReturnWatchTrip): string {
  if (t.role === 'last') return '最後の卸'
  if (t.role === 'cargo') return '積んでいる荷'
  if (t.kind === 'record') return '運行記録簿'
  if (t.kind === 'billing') return '請求のみ'
  return ''
}
