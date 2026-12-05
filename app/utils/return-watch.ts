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
}

export interface ReturnWatchView {
  depots: Array<{ key: string, name: string }>
  watches: ReturnWatchEntry[]
  vehicles: ReturnWatchVehicle[]
  vehicles_updated_at: string | null
  /** 今日だけ 1 時間ごとの一覧が入っているか (日付が変われば false に戻る) */
  hourly_today?: boolean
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
