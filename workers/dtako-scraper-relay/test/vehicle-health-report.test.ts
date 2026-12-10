import { describe, expect, it, vi } from 'vitest'
import {
  STALE_MONTHS,
  buildVehicleHealthMail,
  buildVehicleHealthReport,
  inspectionExpiry,
  loadVehicleHealthReport,
  monthsBefore,
  normalizePlate,
  parseCarInspectionsCurrent,
  parseDtakologsCurrent,
  type DtakologCurrentRow,
} from '../src/vehicle-health-report'
import type { AlcTenantDataForwarder, AlcTenantDataInput } from '../src/alc-tenant-rpc'

// 架空の番号だけを使う (public repo のテストに実在の車両・会社を写さない)。
// 基準: 2026-12-14 (月) 07:00 JST = 2026-12-13T22:00Z → 2 か月前は 2026-10-14 07:00 JST
const NOW = new Date('2026-12-13T22:00:00Z')

function log(cd: number, name: string, at: string): DtakologCurrentRow {
  return { VehicleCD: cd, VehicleName: name, DataDateTime: at }
}

describe('normalizePlate', () => {
  it('空白 (半角・全角) を除き、全角の数字・英字・ダッシュを半角にする', () => {
    expect(normalizePlate('テスト　１００　あ　１２－３４')).toBe('テスト100あ12-34')
    expect(normalizePlate('ＡＢｃ ー‐−')).toBe('ABc---')
  })
})

describe('inspectionExpiry', () => {
  it('2 次元コードの YYMMDD を優先する', () => {
    expect(inspectionExpiry({ TwodimensionCodeInfoValidPeriodExpirdate: '261130', ValidPeriodExpirdateE: '令和' })).toBe('2026-11-30')
  })
  it('無ければ和暦 4 列 (空白混じり・元・全角数字)', () => {
    expect(inspectionExpiry({ ValidPeriodExpirdateE: '令 和', ValidPeriodExpirdateY: '８', ValidPeriodExpirdateM: '1', ValidPeriodExpirdateD: '５' })).toBe('2026-01-05')
    expect(inspectionExpiry({ ValidPeriodExpirdateE: '令和', ValidPeriodExpirdateY: '元', ValidPeriodExpirdateM: '5', ValidPeriodExpirdateD: '1' })).toBe('2019-05-01')
    expect(inspectionExpiry({ ValidPeriodExpirdateE: '平成', ValidPeriodExpirdateY: '31', ValidPeriodExpirdateM: '4', ValidPeriodExpirdateD: '30' })).toBe('2019-04-30')
  })
  it('読めなければ null (元号不明・欠け・暦に無い日・形の崩れた YYMMDD・文字列でない値)', () => {
    expect(inspectionExpiry({})).toBeNull()
    expect(inspectionExpiry({ ValidPeriodExpirdateE: '大正', ValidPeriodExpirdateY: '1', ValidPeriodExpirdateM: '1', ValidPeriodExpirdateD: '1' })).toBeNull()
    expect(inspectionExpiry({ ValidPeriodExpirdateE: '令和', ValidPeriodExpirdateY: '8', ValidPeriodExpirdateM: '', ValidPeriodExpirdateD: '1' })).toBeNull()
    expect(inspectionExpiry({ ValidPeriodExpirdateE: '令和', ValidPeriodExpirdateY: 'x', ValidPeriodExpirdateM: '1', ValidPeriodExpirdateD: '1' })).toBeNull()
    expect(inspectionExpiry({ ValidPeriodExpirdateE: '令和', ValidPeriodExpirdateY: '8', ValidPeriodExpirdateM: '1', ValidPeriodExpirdateD: '0' })).toBeNull()
    expect(inspectionExpiry({ TwodimensionCodeInfoValidPeriodExpirdate: '260230' })).toBeNull()
    expect(inspectionExpiry({ TwodimensionCodeInfoValidPeriodExpirdate: 261130 })).toBeNull()
  })
})

describe('monthsBefore', () => {
  it('JST の暦で N か月前 (同じ時刻)', () => {
    expect(monthsBefore(NOW, 2).toISOString()).toBe('2026-10-13T22:00:00.000Z')
  })
  it('月末は繰り下げる (4/30 → 2/28)、年をまたぐ', () => {
    expect(monthsBefore(new Date('2026-04-30T03:00:00Z'), 2).toISOString()).toBe('2026-02-28T03:00:00.000Z')
    expect(monthsBefore(new Date('2026-01-15T03:00:00Z'), 2).toISOString()).toBe('2025-11-15T03:00:00.000Z')
  })
})

describe('parseDtakologsCurrent / parseCarInspectionsCurrent', () => {
  it('配列でなければ throw (「0 件」と取り違えない)', () => {
    expect(() => parseDtakologsCurrent({})).toThrow(/配列ではありません/)
    expect(() => parseCarInspectionsCurrent(null)).toThrow(/carInspections の配列がありません/)
    // alc-carins は配列を包んで返す。素の配列は形が違う (本番で 502 になった形)
    expect(() => parseCarInspectionsCurrent([{ EntryNoCarNo: 'x' }])).toThrow(/carInspections の配列がありません/)
    expect(() => parseCarInspectionsCurrent({ carInspections: {} })).toThrow(/carInspections の配列がありません/)
  })
  it('使う列の揃わない行は捨てる', () => {
    const ok = log(1, 'テスト100あ0001', '2026-09-01T00:00:00+09:00')
    expect(parseDtakologsCurrent([ok, null, 1, { VehicleCD: '1', VehicleName: 'x', DataDateTime: 'y' }, { VehicleCD: 1, VehicleName: 2, DataDateTime: 'y' }, { VehicleCD: 1, VehicleName: 'x', DataDateTime: 3 }])).toEqual([ok])
    expect(parseCarInspectionsCurrent({ carInspections: [{ a: 1 }, null, 'x'] })).toEqual([{ a: 1 }])
  })
})

describe('buildVehicleHealthReport', () => {
  const inspections = [
    { EntryNoCarNo: 'テスト　100　あ　0001', TwodimensionCodeInfoValidPeriodExpirdate: '261001' }, // 切れ
    { EntryNoCarNo: 'テスト100あ0002', TwodimensionCodeInfoValidPeriodExpirdate: '271001' }, // 有効
    { EntryNoCarNo: 'テスト100あ0003' }, // 期限が読めない
    { EntryNoCarNo: 'テスト100あ0005', TwodimensionCodeInfoValidPeriodExpirdate: '261214' }, // 当日 = まだ有効
    // 同じ番号が 2 枚 (CarId 違い): 新しい期限で判定。読めない方は読める方に負ける
    { EntryNoCarNo: 'テスト100あ0006', TwodimensionCodeInfoValidPeriodExpirdate: '250101' },
    { EntryNoCarNo: 'テスト100あ0006', TwodimensionCodeInfoValidPeriodExpirdate: '270101' },
    { EntryNoCarNo: 'テスト100あ0006' },
    { EntryNoCarNo: 'テスト100あ0007' },
    { EntryNoCarNo: 'テスト100あ0007', TwodimensionCodeInfoValidPeriodExpirdate: '250101' },
    { EntryNoCarNo: 'テスト100あ0007', TwodimensionCodeInfoValidPeriodExpirdate: '240101' },
    { EntryNoCarNo: '' },
    { CarNo: 'x' },
  ]

  it('通信 2 か月以上なし かつ 車検切れ だけを一覧に、判定できない車両は別欄に出す', () => {
    const r = buildVehicleHealthReport(
      [
        log(9, 'テスト100あ0001', '2026-08-01T10:00:00+09:00'),
        log(1, 'テスト100あ0001', '2026-08-01T10:00:00+09:00'), // 同時刻は車輌CD 順
        log(2, 'テスト100あ0002', '2026-07-01T00:00:00+09:00'), // 車検が有効 → 載らない
        log(3, 'テスト100あ0003', '2026-07-02T00:00:00+09:00'), // 期限不明
        log(4, 'テスト100あ0004', '2026-07-03T00:00:00+09:00'), // 車検証なし
        log(5, 'テスト100あ0005', '2026-07-04T00:00:00+09:00'), // 期限当日
        log(6, 'テスト100あ0006', '2026-07-05T00:00:00+09:00'), // 新しい期限 = 有効
        log(7, 'テスト100あ0007', '2026-07-06T00:00:00+09:00'), // 新しい期限 = 2025-01-01 切れ
        log(8, 'テスト100あ0001', '2026-12-01T00:00:00+09:00'), // 通信あり → 載らない
        log(10, 'テスト100あ0001', '2026-10-14T07:00:00+09:00'), // ちょうど境目 → 途絶でない
        log(11, 'テスト100あ0001', '2020-01-01T00:00:00+09:00x'), // 読めない時刻は捨てる
      ],
      inspections,
      NOW,
    )
    expect(r.as_of).toBe('2026-12-14')
    expect(r.stale_before).toBe('2026-10-14 07:00')
    expect(r.vehicles).toBe(11)
    expect(r.inspections).toBe(inspections.length)
    expect(r.stale).toBe(8)
    expect(r.rows).toEqual([
      { vehicle_cd: 7, vehicle_name: 'テスト100あ0007', last_data_at: '2026-07-06 00:00', expires_on: '2025-01-01' },
      { vehicle_cd: 1, vehicle_name: 'テスト100あ0001', last_data_at: '2026-08-01 10:00', expires_on: '2026-10-01' },
      { vehicle_cd: 9, vehicle_name: 'テスト100あ0001', last_data_at: '2026-08-01 10:00', expires_on: '2026-10-01' },
    ])
    expect(r.unjudged).toEqual([
      { vehicle_cd: 3, vehicle_name: 'テスト100あ0003', last_data_at: '2026-07-02 00:00', reason: 'expiry_unknown' },
      { vehicle_cd: 4, vehicle_name: 'テスト100あ0004', last_data_at: '2026-07-03 00:00', reason: 'no_inspection' },
    ])
  })
})

describe('buildVehicleHealthMail', () => {
  const base = { as_of: '2026-12-14', stale_before: '2026-10-14 07:00', vehicles: 3, inspections: 2, stale: 0, rows: [], unjudged: [] }

  it('0 件でも「該当なし」と数を書く', () => {
    const m = buildVehicleHealthMail(base)
    expect(m.subject).toBe(`【車両点検】通信${STALE_MONTHS}か月以上なし・車検切れ 0 台 (2026-12-14)`)
    expect(m.body).toContain('該当なし')
    expect(m.body).toContain('見た車両 3 台 / 車検証 2 件 / 通信 2 か月以上なし 0 台')
    expect(m.body).not.toContain('判定できなかった')
  })

  it('一覧と判定できなかった車両を行で出す', () => {
    const m = buildVehicleHealthMail({
      ...base,
      stale: 3,
      rows: [{ vehicle_cd: 1, vehicle_name: 'テスト100あ0001', last_data_at: '2026-08-01 10:00', expires_on: '2026-10-01' }],
      unjudged: [
        { vehicle_cd: 3, vehicle_name: 'テスト100あ0003', last_data_at: '2026-07-02 00:00', reason: 'expiry_unknown' },
        { vehicle_cd: 4, vehicle_name: 'テスト100あ0004', last_data_at: '2026-07-03 00:00', reason: 'no_inspection' },
      ],
    })
    expect(m.subject).toContain(' 1 台 ')
    expect(m.body).toContain('- テスト100あ0001 (車輌CD 1)  最終データ 2026-08-01 10:00  車検期限 2026-10-01')
    expect(m.body).toContain('判定できなかった車両 (2 台)')
    expect(m.body).toContain('- テスト100あ0003 (車輌CD 3)  最終データ 2026-07-02 00:00  車検の期限が読めない')
    expect(m.body).toContain('- テスト100あ0004 (車輌CD 4)  最終データ 2026-07-03 00:00  車検証と照合できない')
    expect(m.body).not.toContain('該当なし')
  })
})

describe('loadVehicleHealthReport', () => {
  function rpcOf(map: Record<string, { status: number; body: string }>) {
    const calls: AlcTenantDataInput[] = []
    const rpc: AlcTenantDataForwarder = {
      forwardAlcTenantData: vi.fn(async (input: AlcTenantDataInput) => {
        calls.push(input)
        return { ...map[input.path]!, contentType: 'application/json' }
      }),
    }
    return { rpc, calls }
  }

  it('2 本を GET で、渡された tenant で読み、一覧を組む', async () => {
    const { rpc, calls } = rpcOf({
      '/api/dtako-logs/current': { status: 200, body: JSON.stringify([log(1, 'テスト100あ0001', '2026-08-01T10:00:00+09:00')]) },
      '/api/car-inspections/current': { status: 200, body: JSON.stringify({ carInspections: [{ EntryNoCarNo: 'テスト100あ0001', TwodimensionCodeInfoValidPeriodExpirdate: '261001' }] }) },
    })
    const r = await loadVehicleHealthReport(rpc, 'tenant-x', NOW)
    expect(calls).toEqual([
      { tenantId: 'tenant-x', path: '/api/dtako-logs/current', method: 'GET' },
      { tenantId: 'tenant-x', path: '/api/car-inspections/current', method: 'GET' },
    ])
    expect(r.rows).toHaveLength(1)
  })

  it('どちらかが 2xx でなければ status つきで throw する (空の一覧にしない)', async () => {
    const { rpc } = rpcOf({
      '/api/dtako-logs/current': { status: 200, body: '[]' },
      '/api/car-inspections/current': { status: 403, body: '{"error":"path_not_forwardable"}' },
    })
    await expect(loadVehicleHealthReport(rpc, 't', NOW)).rejects.toThrow(/car-inspections\/current failed \(403\)/)
  })
})
