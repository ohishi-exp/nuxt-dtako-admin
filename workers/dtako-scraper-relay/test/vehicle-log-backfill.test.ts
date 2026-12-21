import { describe, expect, it } from 'vitest'

import type { AlcTenantDataInput, AlcTenantDataResult } from '../src/alc-tenant-rpc'
import type { VehicleLogPointRaw } from '../src/theearth-venus-client'
import {
  driverCdOf,
  findVehicle,
  parseVehicleNo,
  runVehicleLogBackfill,
  toBackfillRecord,
  VEHICLE_LOG_BACKFILL_CHUNK,
  VEHICLE_LOG_BACKFILL_SEARCH,
  withYear,
  type VehicleLogBackfillDeps,
  type VehicleStateRow,
} from '../src/vehicle-log-backfill'
import { toDtakoLogsBulkRecords } from '../src/vehicle-state-ingest'

/**
 * 1 台の 1 日分の動態を履歴から取り直す口 (Refs ippoan/alc-app#1214) の pure 部分。
 * 値は全部架空 (車名・氏名・座標)。車の形だけ実物に合わせる: 一連番号が同じ車が別の地名で 2 台あり、
 * 片方の CD は頭に補助の 1 が付く (堺…1234 = CD 1234、佐賀…1234 = CD 11234)。
 */

/** 現在地一覧の 1 台 (`VehicleStateTableForBranchEx` の生レコードの形)。 */
function vehicle(cd: number, name: string, over: Record<string, unknown> = {}): VehicleStateRow {
  return {
    __type: 'VehicleSetStateData:#Venus',
    VehicleCD: cd,
    VehicleName: name,
    BranchCD: 3,
    BranchName: '架空営業所',
    DriverCD: 9,
    DataDateTime: '26/12/21 09:50',
    ...over,
  }
}

const SAKAI = vehicle(1234, '堺100か1234')
const SAGA = vehicle(11234, '佐賀800か1234')

function point(over: Partial<VehicleLogPointRaw> = {}): VehicleLogPointRaw {
  return {
    rawLatitude: 34184639,
    rawLongitude: 132167870,
    dataDatetime: '12/21 07:20',
    comuDatetime: '12/21 07:21',
    latitude: 34 + 18.4639 / 60,
    longitude: 132 + 16.787 / 60,
    speed: 42.5,
    revo: 1150,
    state: '運転',
    roadType: '高速',
    address: '架空県架空市',
    driverName: '(1078)運転　太郎',
    dataType: '動態',
    ...over,
  }
}

describe('parseVehicleNo', () => {
  it('★ 全角・ハイフンは NFKC・除去して数字だけ。先頭の 0 は除く', () => {
    expect(parseVehicleNo('3728')).toEqual({ vehicleNo: '3728' })
    expect(parseVehicleNo('３７２８')).toEqual({ vehicleNo: '3728' })
    expect(parseVehicleNo('37-28')).toEqual({ vehicleNo: '3728' })
    expect(parseVehicleNo('３７－２８')).toEqual({ vehicleNo: '3728' })
    expect(parseVehicleNo(' 0012 ')).toEqual({ vehicleNo: '12' })
    expect(parseVehicleNo('000')).toEqual({ vehicleNo: '0' })
    expect(parseVehicleNo('113181')).toEqual({ vehicleNo: '113181' })
  })

  it('★ 数字以外・空・7 桁以上・文字列でない → error', () => {
    for (const bad of ['', '堺3728', '37a8', '1234567', '-']) {
      expect(parseVehicleNo(bad)).toEqual({ error: `vehicle_no は車番の数字 (1〜6 桁) で指定してください: "${bad}"` })
    }
    expect(parseVehicleNo(3728)).toEqual({ error: 'vehicle_no は車番の数字 (1〜6 桁) で指定してください: ""' })
    expect(parseVehicleNo(undefined)).toHaveProperty('error')
  })
})

describe('findVehicle — ① CD の完全一致 → ② 車名の末尾', () => {
  const rows = [SAKAI, SAGA, vehicle(2001, '大型1号')]

  it('★ "1234" は ① で堺 (CD 1234 が完全一致。佐賀の車名の末尾も 1234 だが ② まで行かない)', () => {
    expect(findVehicle(rows, '1234')).toEqual({ row: SAKAI, vehicleCd: '1234', vehicleName: '堺100か1234' })
  })

  it('★ "11234" は ① で佐賀 (補助番号つきの CD)', () => {
    expect(findVehicle(rows, '11234')).toEqual({ row: SAGA, vehicleCd: '11234', vehicleName: '佐賀800か1234' })
  })

  it('★ CD が一致せず車名の末尾だけ 2 台当たる → vehicle_ambiguous (候補の車名と CD を全部)', () => {
    const twins = [vehicle(5001, '堺100か3728'), vehicle(15002, '佐賀800か3728')]
    expect(findVehicle(twins, '3728')).toEqual({
      error: 'vehicle_ambiguous: 候補 堺100か3728 (CD 5001) / 佐賀800か3728 (CD 15002)',
    })
  })

  it('② 車名の末尾 (全角・ハイフン・先頭 0 を畳む) が 1 台だけ一致すればそれ', () => {
    const r = vehicle(5003, '品川１００あ０３－７２')
    expect(findVehicle([r, SAKAI], '372')).toEqual({ row: r, vehicleCd: '5003', vehicleName: '品川１００あ０３－７２' })
  })

  it('★ 0 台 → vehicle_not_found (その comp には無い)', () => {
    expect(findVehicle(rows, '9999')).toEqual({ error: 'vehicle_not_found' })
    expect(findVehicle([], '1234')).toEqual({ error: 'vehicle_not_found' })
  })

  it('CD は文字列・先頭 0 つきでも比べられる。CD の読めない車は ① ② とも当てない', () => {
    const padded = vehicle(0, '架空1', { VehicleCD: '0000001802' })
    expect(findVehicle([padded], '1802')).toMatchObject({ vehicleCd: '1802' })
    const noCd = vehicle(0, '架空100か4321', { VehicleCD: null })
    const badCd = vehicle(0, '架空100か4321', { VehicleCD: 'x1' })
    expect(findVehicle([noCd, badCd], '4321')).toEqual({ error: 'vehicle_not_found' })
  })

  it('車名が無い (文字列でない) 車は ② に当たらず、① で当たれば車名は空', () => {
    const nameless = vehicle(7001, '', { VehicleName: undefined })
    expect(findVehicle([nameless], '7001')).toEqual({ row: nameless, vehicleCd: '7001', vehicleName: '' })
    expect(findVehicle([nameless], '1')).toEqual({ error: 'vehicle_not_found' })
  })
})

describe('withYear — 年を read_date から補う', () => {
  it('★ 同じ年。0 埋めのない月日時分も "YY/MM/DD HH:mm" に揃える', () => {
    expect(withYear('12/21 07:20', '2026-12-21')).toBe('26/12/21 07:20')
    expect(withYear('1/2 7:5', '2027-01-02')).toBe('27/01/02 07:05')
  })

  it('★ 年またぎ: read_date が 1/1 で点が 12/31 なら前の年', () => {
    expect(withYear('12/31 23:58', '2027-01-01')).toBe('26/12/31 23:58')
    expect(withYear('01/01 00:02', '2027-01-01')).toBe('27/01/01 00:02')
  })

  it('null・形の違う値は null', () => {
    expect(withYear(null, '2026-12-21')).toBeNull()
    expect(withYear('2026/12/21 07:20', '2026-12-21')).toBeNull()
  })
})

describe('driverCdOf', () => {
  it('"(コード)氏名" のコード。形が違えば null', () => {
    expect(driverCdOf('(1078)運転　太郎')).toBe(1078)
    expect(driverCdOf('運転　太郎')).toBeNull()
    expect(driverCdOf(null)).toBeNull()
  })
})

describe('toBackfillRecord — DtakologInput の 1 行', () => {
  it('★ 値: 緯度経度は DDMM の生値のまま、乗務員名は "(コード)氏名" のまま、車に固定の列は現在地から写す', () => {
    expect(toBackfillRecord(point(), SAKAI, '2026-12-21')).toEqual({
      __type: 'VehicleSetStateData:#Venus',
      BranchCD: 3,
      BranchName: '架空営業所',
      VehicleCD: 1234,
      VehicleName: '堺100か1234',
      DataDateTime: '2026-12-21T07:20:00+09:00',
      ComuDateTime: '26/12/21 07:21',
      GPSLatitude: 34184639,
      GPSLongitude: 132167870,
      Speed: 42.5,
      Revo: 1150,
      AllState: '運転',
      State2: '高速',
      AddressDispC: '架空県架空市',
      ReciveTypeName: '動態',
      DriverName: '(1078)運転　太郎',
      DriverCD: 1078,
    })
  })

  it('★ DataDateTime は 10 分 tick (toDtakoLogsBulkRecords) が同じ瞬間に出す文字列と 1 文字も違わない', () => {
    const tick = toDtakoLogsBulkRecords([{ ...SAKAI, DataDateTime: '26/12/21 07:20' }])[0].DataDateTime
    expect(toBackfillRecord(point({ dataDatetime: '12/21 7:20' }), SAKAI, '2026-12-21')?.DataDateTime).toBe(tick)
    expect(tick).toBe('2026-12-21T07:20:00+09:00')
  })

  it('★ 年またぎの点は前の年の時刻で入る', () => {
    expect(toBackfillRecord(point({ dataDatetime: '12/31 23:58' }), SAKAI, '2027-01-01')?.DataDateTime).toBe(
      '2026-12-31T23:58:00+09:00',
    )
  })

  it('日時が読めない点は送らない (null)', () => {
    expect(toBackfillRecord(point({ dataDatetime: null }), SAKAI, '2026-12-21')).toBeNull()
  })

  it('値の無い列はキーごと出さない。小数の回転数は送らない。0 (GPS 未捕捉) の生値は 0 のまま', () => {
    const sparse = vehicle(1234, '堺100か1234', { __type: undefined, BranchCD: null })
    const r = toBackfillRecord(
      point({
        rawLatitude: 0,
        rawLongitude: null,
        comuDatetime: null,
        speed: null,
        revo: 1150.5,
        state: null,
        roadType: null,
        address: null,
        dataType: null,
        driverName: null,
      }),
      sparse,
      '2026-12-21',
    )
    expect(r).toEqual({
      BranchName: '架空営業所',
      VehicleCD: 1234,
      VehicleName: '堺100か1234',
      DataDateTime: '2026-12-21T07:20:00+09:00',
      GPSLatitude: 0,
    })
    expect(toBackfillRecord(point({ revo: null }), SAKAI, '2026-12-21')).not.toHaveProperty('Revo')
  })
})

/** RPC の差し替え。送られた入力を全部残す。 */
function fakeRpc(reply: (input: AlcTenantDataInput) => AlcTenantDataResult | Promise<AlcTenantDataResult>) {
  const calls: AlcTenantDataInput[] = []
  return {
    calls,
    rpc: {
      forwardAlcTenantData: async (input: AlcTenantDataInput) => {
        calls.push(input)
        return reply(input)
      },
    },
  }
}

function ok(n: number): AlcTenantDataResult {
  return {
    status: 200,
    body: JSON.stringify({ success: true, records_added: n, total_records: n, message: 'ok' }),
    contentType: 'application/json',
  }
}

function deps(over: Partial<VehicleLogBackfillDeps> = {}) {
  const tracks: Array<[string, string]> = []
  const { calls, rpc } = fakeRpc((input) => ok(JSON.parse(input.body as string).length))
  const d: VehicleLogBackfillDeps = {
    listVehicles: async () => [SAKAI, SAGA],
    fetchTrack: async (cd, day) => {
      tracks.push([cd, day])
      return [point(), point({ dataDatetime: '12/21 07:30' }), point({ dataDatetime: null })]
    },
    rpc,
    tenantId: 'tenant-a',
    ...over,
  }
  return { d, tracks, calls }
}

describe('runVehicleLogBackfill', () => {
  it('★ 車を特定し、read_date の 1 日分を取り、?on_conflict=skip 付きで bulk へ送る。結末の値', async () => {
    const { d, tracks, calls } = deps()
    expect(await runVehicleLogBackfill(d, '2026-12-21', '11234')).toEqual({
      vehicle_cd: '11234',
      vehicle_name: '佐賀800か1234',
      points: 3,
      sent: 2,
    })
    expect(tracks).toEqual([['11234', '2026/12/21']])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      tenantId: 'tenant-a',
      path: '/api/dtako-logs/bulk',
      search: '?on_conflict=skip',
      method: 'POST',
      contentType: 'application/json',
    })
    expect(VEHICLE_LOG_BACKFILL_SEARCH).toBe('?on_conflict=skip')
    const sent = JSON.parse(calls[0].body as string)
    expect(sent.map((r: Record<string, unknown>) => [r.VehicleCD, r.DataDateTime, r.GPSLatitude, r.DriverName])).toEqual([
      [11234, '2026-12-21T07:20:00+09:00', 34184639, '(1078)運転　太郎'],
      [11234, '2026-12-21T07:30:00+09:00', 34184639, '(1078)運転　太郎'],
    ])
  })

  it('★ 501 行は 500 / 1 の 2 回に分けて送る', async () => {
    const many = Array.from({ length: 501 }, (_, i) =>
      point({ dataDatetime: `12/21 ${String(Math.floor(i / 60) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}` }),
    )
    const { d, calls } = deps({ fetchTrack: async () => many })
    const r = await runVehicleLogBackfill(d, '2026-12-21', '1234')
    expect(VEHICLE_LOG_BACKFILL_CHUNK).toBe(500)
    expect(calls.map((c) => JSON.parse(c.body as string).length)).toEqual([500, 1])
    expect(r).toMatchObject({ points: 501, sent: 501 })
    expect(r).not.toHaveProperty('error')
  })

  it('点が 0 なら送らず、error も付けない', async () => {
    const { d, calls } = deps({ fetchTrack: async () => [] })
    expect(await runVehicleLogBackfill(d, '2026-12-21', '1234')).toEqual({
      vehicle_cd: '1234',
      vehicle_name: '堺100か1234',
      points: 0,
      sent: 0,
    })
    expect(calls).toEqual([])
  })

  it('★ 車が居ない・2 台 → 履歴も送信もせず error', async () => {
    const { d, tracks, calls } = deps()
    expect(await runVehicleLogBackfill(d, '2026-12-21', '9999')).toEqual({
      vehicle_cd: null,
      vehicle_name: null,
      points: null,
      sent: 0,
      error: 'vehicle_not_found',
    })
    const amb = deps({ listVehicles: async () => [vehicle(5, '堺7'), vehicle(6, '佐賀07')] })
    expect((await runVehicleLogBackfill(amb.d, '2026-12-21', '7')).error).toBe(
      'vehicle_ambiguous: 候補 堺7 (CD 5) / 佐賀07 (CD 6)',
    )
    expect(tracks).toEqual([])
    expect(calls).toEqual([])
  })

  it('現在地一覧・履歴が取れない → その段の文面', async () => {
    const a = deps({
      listVehicles: async () => {
        throw new Error('session expired')
      },
    })
    expect(await runVehicleLogBackfill(a.d, '2026-12-21', '1234')).toMatchObject({
      vehicle_cd: null,
      error: '現在地一覧を取れませんでした: session expired',
    })
    const b = deps({
      fetchTrack: async () => {
        throw 'HTTP 500'
      },
    })
    expect(await runVehicleLogBackfill(b.d, '2026-12-21', '1234')).toEqual({
      vehicle_cd: '1234',
      vehicle_name: '堺100か1234',
      points: null,
      sent: 0,
      error: '動態履歴 (F-DOV0010) を取れませんでした: HTTP 500',
    })
  })

  it('★ 送信の失敗 (非 2xx・success=false) は送れた行数を残して止まる', async () => {
    const many = Array.from({ length: 501 }, (_, i) => point({ dataDatetime: `12/21 ${String(Math.floor(i / 60) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}` }))
    let n = 0
    const { rpc } = fakeRpc(() => (++n === 1 ? ok(500) : { status: 400, body: 'bad on_conflict', contentType: 'text/plain' }))
    const r = await runVehicleLogBackfill({ ...deps({ fetchTrack: async () => many }).d, rpc }, '2026-12-21', '1234')
    expect(r.sent).toBe(500)
    expect(r.error).toMatch(/^\/api\/dtako-logs\/bulk へ送れませんでした \(501 行目から\): .*400.*bad on_conflict/)

    const { rpc: rpc2 } = fakeRpc(() => ({ status: 200, body: '{"success":false}', contentType: 'application/json' }))
    const r2 = await runVehicleLogBackfill({ ...deps().d, rpc: rpc2 }, '2026-12-21', '1234')
    expect(r2).toMatchObject({
      sent: 0,
      error: '/api/dtako-logs/bulk へ送れませんでした (1 行目から): success=true を返しませんでした: {"success":false}',
    })
  })
})
