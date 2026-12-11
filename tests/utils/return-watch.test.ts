import { describe, it, expect } from 'vitest'
import { defaultKeep, filterVehicles, groupWatchesByDepot, guessDepotKey, osmEmbedUrl, tripBadge, vehicleLatLng, type ReturnWatchTrip, type ReturnWatchEntry, type ReturnWatchVehicle } from '~/utils/return-watch'

// 車両・乗務員は架空。
const v = (over: Partial<ReturnWatchVehicle>): ReturnWatchVehicle => ({
  vehicleCd: '3001',
  vehicleName: '北九州100き3001',
  driverCode: '9001',
  driverName: '架空　太郎',
  allState: '運転',
  dataDatetime: null,
  address: null,
  ...over,
})

describe('defaultKeep', () => {
  it('北九州・大阪はずっと監視が初期値、他は外す', () => {
    expect(defaultKeep('kitakyushu')).toBe(true)
    expect(defaultKeep('osaka')).toBe(true)
    expect(defaultKeep('saga')).toBe(false)
    expect(defaultKeep('')).toBe(false)
  })
})

describe('guessDepotKey', () => {
  it('ナンバーの地名から営業所の初期値を選ぶ', () => {
    expect(guessDepotKey('北九州100き3001')).toBe('kitakyushu')
    expect(guessDepotKey('堺100か3001')).toBe('osaka')
    expect(guessDepotKey('十勝800か1')).toBe('obihiro')
    expect(guessDepotKey('広島100い1')).toBe('hiroshima')
    expect(guessDepotKey('佐賀100か1')).toBe('saga')
    expect(guessDepotKey(' 長崎100か1')).toBe('honsha')
  })
  it('当たらなければ空', () => {
    expect(guessDepotKey('釧路800か1')).toBe('')
    expect(guessDepotKey(null)).toBe('')
  })
})

describe('filterVehicles', () => {
  const list = [
    v({}),
    v({ vehicleCd: '3002', driverCode: null }),
    v({ vehicleCd: '3003', driverCode: '9003', driverName: '架空　花子', vehicleName: null }),
  ]
  it('乗務員なし・監視中を除く', () => {
    expect(filterVehicles(list, '', new Set(['3003'])).map(x => x.vehicleCd)).toEqual(['3001'])
  })
  it('乗務員CD・氏名 (空白を無視)・ナンバーで絞る', () => {
    expect(filterVehicles(list, '9003', new Set()).map(x => x.vehicleCd)).toEqual(['3003'])
    expect(filterVehicles(list, '架空 花子', new Set()).map(x => x.vehicleCd)).toEqual(['3003'])
    expect(filterVehicles(list, '北九州', new Set()).map(x => x.vehicleCd)).toEqual(['3001'])
  })
})

describe('groupWatchesByDepot', () => {
  const depots = [{ key: 'osaka', name: '大阪営業所' }, { key: 'kitakyushu', name: '北九州営業所' }]
  const w = (id: number, depot_key: string, eta: string | null): ReturnWatchEntry => ({
    id, vehicle_cd: String(3000 + id), vehicle_name: null, driver_code: null, driver_name: null,
    depot_key, status: 'active', ended_at: null, eta_updated_at: null, line: '', eta: eta === null ? null : { eta },
  })
  it('営業所の一覧の順に分け、中は帰着予定の早い順 (推定なしは最後、同時刻は登録順)。一覧に無いキーは最後', () => {
    const groups = groupWatchesByDepot([
      w(1, 'kitakyushu', '2026-12-07T05:00:00Z'),
      w(2, 'osaka', null),
      w(3, 'osaka', '2026-12-08T00:00:00Z'),
      w(4, 'kitakyushu', '2026-12-07T03:00:00Z'),
      w(5, 'unknown', null),
      w(6, 'osaka', '2026-12-08T00:00:00Z'),
      { ...w(7, 'osaka', null), eta: { eta: null } },
    ], depots)
    expect(groups.map(g => [g.name, g.watches.map(x => x.id)])).toEqual([
      ['大阪営業所', [3, 6, 2, 7]],
      ['北九州営業所', [4, 1]],
      ['unknown', [5]],
    ])
  })
  it('空なら空', () => {
    expect(groupWatchesByDepot([], depots)).toEqual([])
  })
})

describe('vehicleLatLng', () => {
  it('有効な位置だけ返す', () => {
    expect(vehicleLatLng(v({ lat: 34.5, lng: 133.5 }))).toEqual({ lat: 34.5, lng: 133.5 })
    expect(vehicleLatLng(v({}))).toBeNull()
    expect(vehicleLatLng(v({ lat: null, lng: 133.5 }))).toBeNull()
    expect(vehicleLatLng(v({ lat: 0, lng: 0 }))).toBeNull()
    expect(vehicleLatLng(v({ lat: Number.NaN, lng: 1 }))).toBeNull()
    expect(vehicleLatLng(v({ lat: 91, lng: 1 }))).toBeNull()
    expect(vehicleLatLng(v({ lat: 1, lng: 181 }))).toBeNull()
    expect(vehicleLatLng(null)).toBeNull()
  })
})

describe('osmEmbedUrl', () => {
  it('位置を中心にした範囲と印', () => {
    expect(osmEmbedUrl({ lat: 34.5, lng: 133.5 })).toBe(
      'https://www.openstreetmap.org/export/embed.html?bbox=133.42000,34.42000,133.58000,34.58000&layer=mapnik&marker=34.50000,133.50000',
    )
  })
})

describe('tripBadge', () => {
  const t = (over: Partial<ReturnWatchTrip>): ReturnWatchTrip => ({
    sale_date: '2026-12-04', delivery_date: null, customer_name: '', origin: '', dest: '', item_name: '', quantity: '', driver_name: '',
    kind: 'transport', role: null, ...over,
  })
  it('役割を先に、なければ行の種類', () => {
    expect(tripBadge(t({ role: 'last', kind: 'record' }))).toBe('最後の卸')
    expect(tripBadge(t({ role: 'cargo' }))).toBe('積んでいる荷')
    expect(tripBadge(t({ kind: 'record' }))).toBe('運行記録簿')
    expect(tripBadge(t({ kind: 'billing' }))).toBe('請求のみ')
    expect(tripBadge(t({}))).toBe('')
  })
})
