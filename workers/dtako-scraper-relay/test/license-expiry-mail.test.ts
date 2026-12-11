import { describe, expect, it } from 'vitest'
import {
  addOneMonth,
  buildLicenseExpirySnapshot,
  licenseDriversOf,
  buildLicenseExpiryEmail,
  isLicenseMailTick,
  selectLicenseExpiry,
  todayJst,
  type LicenseDriver,
} from '../src/license-expiry-mail'

describe('isLicenseMailTick', () => {
  it('JST 7 時 (UTC 22 時) の回だけ送る', () => {
    expect(isLicenseMailTick(new Date('2026-12-10T22:00:00Z'))).toBe(true)
    expect(isLicenseMailTick(new Date('2026-12-11T03:00:00Z'))).toBe(false)
  })
})

describe('todayJst', () => {
  it('UTC 15 時以降は JST の翌日', () => {
    expect(todayJst(new Date('2026-12-10T15:00:00Z'))).toBe('2026-12-11')
    expect(todayJst(new Date('2026-12-10T14:59:59Z'))).toBe('2026-12-10')
  })
})

describe('addOneMonth', () => {
  it('暦で 1 か月。年跨ぎと月末の丸め', () => {
    expect(addOneMonth('2026-12-11')).toBe('2027-01-11')
    expect(addOneMonth('2027-01-31')).toBe('2027-02-28')
    expect(addOneMonth('2028-01-31')).toBe('2028-02-29')
    expect(addOneMonth('2026-03-15')).toBe('2026-04-15')
  })
})

const d = (code: string, expiry: string | null, retired = false): LicenseDriver => ({
  code,
  name: `乗務員${code}`,
  expiry,
  retired,
})

describe('selectLicenseExpiry', () => {
  const today = '2026-12-11'
  it('期限切れ / 1 か月以内 / 未登録 に分け、退職者と 1 か月より先は出さない', () => {
    const r = selectLicenseExpiry(
      [
        d('5', '2027-01-11'), // ちょうど 1 か月 → 載る
        d('6', '2027-01-12'), // 1 か月 + 1 日 → 載らない
        d('3', '2026-12-11'), // 今日まで → 1 か月以内 (0 日)
        d('2', '2026-12-01'), // 期限切れ
        d('1', '2026-12-01'), // 同日は CD 順
        d('9', '2026-11-01', true), // 退職者は載らない
        d('7', null), // 未登録
        d('8', null, true), // 退職者の未登録は数えない
        d('4', '2026-12-20'),
      ],
      today,
    )
    expect(r.expired.map((e) => [e.code, e.daysLeft])).toEqual([
      ['1', -10],
      ['2', -10],
    ])
    expect(r.soon.map((e) => [e.code, e.daysLeft])).toEqual([
      ['3', 0],
      ['4', 9],
      ['5', 31],
    ])
    expect(r.unregistered).toBe(1)
  })
})

describe('buildLicenseExpiryEmail', () => {
  it('該当者 0 名でも本文を作る (なくても送る)', () => {
    const m = buildLicenseExpiryEmail('27324455', '2026-12-11', { expired: [], soon: [], unregistered: 0 })
    expect(m.subject).toBe('[dtako] 免許証の有効期限 2026/12/11 該当なし')
    expect(m.body).toContain('2027/01/11 までを表示')
    expect(m.body).toContain('期限切れ・期限まで 1 か月以内の乗務員はいません。')
    expect(m.body).not.toContain('未登録')
  })

  it('期限切れと 1 か月以内を並べ、未登録の人数を末尾に書く', () => {
    const m = buildLicenseExpiryEmail('27324455', '2026-12-11', {
      expired: [{ code: '1', name: '甲', expiry: '2026-12-01', daysLeft: -10 }],
      soon: [
        { code: '3', name: '乙', expiry: '2026-12-11', daysLeft: 0 },
        { code: '4', name: '丙', expiry: '2026-12-20', daysLeft: 9 },
      ],
      unregistered: 2,
    })
    expect(m.subject).toBe('[dtako] 免許証の有効期限 2026/12/11 期限切れ 1 名・1 か月以内 2 名')
    expect(m.body.split('\n')).toEqual([
      '【免許証の有効期限】comp_id 27324455 / 2026/12/11 時点 (期限の 1 か月前 = 2027/01/11 までを表示)',
      '',
      '■ 期限切れ 1 名',
      '  1 甲  2026/12/01 (10 日超過)',
      '',
      '■ 1 か月以内に期限 2 名',
      '  3 乙  2026/12/11 (本日まで)',
      '  4 丙  2026/12/20 (あと 9 日)',
      '',
      '(有効期限が未登録の在籍乗務員: 2 名)',
    ])
  })

  it('片方が 0 名なら「なし」', () => {
    const a = buildLicenseExpiryEmail('c', '2026-12-11', {
      expired: [],
      soon: [{ code: '3', name: '乙', expiry: '2026-12-20', daysLeft: 9 }],
      unregistered: 0,
    })
    expect(a.body).toContain('■ 期限切れ 0 名\n  なし')
    const b = buildLicenseExpiryEmail('c', '2026-12-11', {
      expired: [{ code: '1', name: '甲', expiry: '2026-12-01', daysLeft: -10 }],
      soon: [],
      unregistered: 0,
    })
    expect(b.body).toContain('■ 1 か月以内に期限 0 名\n  なし')
  })

  it('一覧を読めなかった回も「確認できず」で送る', () => {
    const m = buildLicenseExpiryEmail('27324455', '2026-12-11', null)
    expect(m.subject).toBe('[dtako] 免許証の有効期限 2026/12/11 確認できず')
    expect(m.body).toContain('確認できませんでした')
  })
})

describe('licenseDriversOf / buildLicenseExpirySnapshot', () => {
  it('theearth の退職者と、一番星の退職日が今日以前の人を退職扱いにする (退職予定は在籍)', () => {
    const drivers = licenseDriversOf(
      [
        { code: '1', name: 'a', license_expiry_date: '2026-12-01' },
        { code: '2', name: 'b', license_expiry_date: '2026-12-01', retire_date: '2026-12-11' },
        { code: '3', name: 'c', license_expiry_date: '2026-12-01', retire_date: '2026-12-12' },
        { code: '4', name: 'd', license_expiry_date: null, retire_date: null },
      ],
      new Set(['1']),
      '2026-12-11',
    )
    expect(drivers.map((d) => [d.code, d.retired])).toEqual([
      ['1', true],
      ['2', true],
      ['3', false],
      ['4', false],
    ])
  })

  it('snapshot は時刻・基準日 (JST)・上限を持つ', () => {
    const snap = buildLicenseExpirySnapshot([d('1', '2026-12-01')], new Date('2026-12-10T22:00:00Z'))
    expect(snap).toEqual({
      as_of: '2026-12-10T22:00:00.000Z',
      today: '2026-12-11',
      limit: '2027-01-11',
      expired: [{ code: '1', name: '乗務員1', expiry: '2026-12-01', daysLeft: -10 }],
      soon: [],
      unregistered: 0,
    })
  })
})
