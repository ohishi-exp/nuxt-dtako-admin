import { describe, expect, it } from 'vitest'
import {
  addOneMonth,
  buildLicenseExpirySnapshot,
  licenseDriversOf,
  parseLicenseUntil,
  reselectLicenseExpiry,
  withoutDrivers,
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
    // 誰が未登録かも返す (退職者は入れない)
    expect(r.unregisteredDrivers).toEqual([{ code: '7', name: '乗務員7' }])
  })

  it('未登録の人は乗務員CD 順', () => {
    const r = selectLicenseExpiry([d('20', null), d('10', null)], today)
    expect(r.unregisteredDrivers!.map((x) => x.code)).toEqual(['10', '20'])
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

  it('期限切れと 1 か月以内を並べ、未登録の人を末尾に名前で書く', () => {
    const m = buildLicenseExpiryEmail('27324455', '2026-12-11', {
      expired: [{ code: '1', name: '甲', expiry: '2026-12-01', daysLeft: -10 }],
      soon: [
        { code: '3', name: '乙', expiry: '2026-12-11', daysLeft: 0 },
        { code: '4', name: '丙', expiry: '2026-12-20', daysLeft: 9 },
      ],
      unregistered: 2,
      unregisteredDrivers: [
        { code: '7', name: '丁' },
        { code: '8', name: '戊' },
      ],
    })
    expect(m.subject).toBe('[dtako] 免許証の有効期限 2026/12/11 1 か月以内 2 名・期限切れ 1 名')
    // 「1 か月以内」が上、「期限切れ」が下 (ユーザー指示 2026-12-12)
    expect(m.body.split('\n')).toEqual([
      '【免許証の有効期限】comp_id 27324455 / 2026/12/11 時点 (期限の 1 か月前 = 2027/01/11 までを表示)',
      '',
      '■ 1 か月以内に期限 2 名',
      '  3 乙  2026/12/11 (本日まで)',
      '  4 丙  2026/12/20 (あと 9 日)',
      '',
      '■ 期限切れ 1 名',
      '  1 甲  2026/12/01 (10 日超過)',
      '',
      '■ 有効期限が未登録 2 名',
      '  7 丁',
      '  8 戊',
    ])
  })

  it('名前を持たない古い一覧は、未登録の人数だけ書く', () => {
    const m = buildLicenseExpiryEmail('c', '2026-12-11', { expired: [], soon: [], unregistered: 1 })
    expect(m.body.split('\n').slice(-2)).toEqual(['', '■ 有効期限が未登録 1 名'])
  })

  it('片方が 0 名なら「なし」', () => {
    const a = buildLicenseExpiryEmail('c', '2026-12-11', {
      expired: [],
      soon: [{ code: '3', name: '乙', expiry: '2026-12-20', daysLeft: 9 }],
      unregistered: 0,
    })
    expect(a.body).toContain('■ 期限切れ 0 名\n  なし')
    expect(a.body.indexOf('■ 1 か月以内')).toBeLessThan(a.body.indexOf('■ 期限切れ'))
    const b = buildLicenseExpiryEmail('c', '2026-12-11', {
      expired: [{ code: '1', name: '甲', expiry: '2026-12-01', daysLeft: -10 }],
      soon: [],
      unregistered: 0,
    })
    expect(b.body).toContain('■ 1 か月以内に期限 0 名\n  なし\n')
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
      unregisteredDrivers: [],
      drivers: [{ code: '1', name: '乗務員1', expiry: '2026-12-01' }],
    })
  })

  it('snapshot の drivers は在籍者だけ (退職者を残さない)', () => {
    const snap = buildLicenseExpirySnapshot([d('1', '2026-12-01'), d('2', null), d('9', '2026-12-01', true)], new Date('2026-12-10T22:00:00Z'))
    expect(snap.drivers!.map((x) => x.code)).toEqual(['1', '2'])
  })
})

describe('parseLicenseUntil', () => {
  it('未指定は null、YYYY-MM-DD の実在する日付だけ通す', () => {
    expect(parseLicenseUntil(undefined)).toBeNull()
    expect(parseLicenseUntil(null)).toBeNull()
    expect(parseLicenseUntil('')).toBeNull()
    expect(parseLicenseUntil('2027-03-31')).toBe('2027-03-31')
    expect(parseLicenseUntil('2027-02-30')).toHaveProperty('error')
    expect(parseLicenseUntil('2027/03/31')).toHaveProperty('error')
    expect(parseLicenseUntil(20270331)).toHaveProperty('error')
  })
})

describe('reselectLicenseExpiry / withoutDrivers', () => {
  const snap = buildLicenseExpirySnapshot(
    [d('1', '2026-12-01'), d('2', '2027-01-05'), d('3', '2027-03-20'), d('4', null)],
    new Date('2026-12-10T22:00:00Z'), // 2026-12-11 JST
  )

  it('★ 任意の期限で振り分け直す。基準日は「今日」(同期した日ではない)', () => {
    const r = reselectLicenseExpiry(snap, '2027-03-31', new Date('2026-12-12T00:00:00Z'))!
    expect(r.today).toBe('2026-12-12')
    expect(r.limit).toBe('2027-03-31')
    expect(r.as_of).toBe(snap.as_of)
    expect(r.expired.map((e) => [e.code, e.daysLeft])).toEqual([['1', -11]])
    expect(r.soon.map((e) => e.code)).toEqual(['2', '3'])
    expect(r.unregistered).toBe(1)
  })

  it('until が null なら今日から 1 か月', () => {
    const r = reselectLicenseExpiry(snap, null, new Date('2026-12-12T00:00:00Z'))!
    expect(r.limit).toBe('2027-01-12')
    expect(r.soon.map((e) => e.code)).toEqual(['2'])
  })

  it('drivers を持たない古い snapshot は振り分け直せない (null)', () => {
    const { drivers: _d, ...old } = snap
    expect(reselectLicenseExpiry(old, '2027-03-31', new Date())).toBeNull()
  })

  it('withoutDrivers は drivers を外す (null は null)', () => {
    expect(withoutDrivers(snap)).not.toHaveProperty('drivers')
    expect(withoutDrivers(snap)!.expired).toEqual(snap.expired)
    expect(withoutDrivers(null)).toBeNull()
  })
})

describe('buildLicenseExpiryEmail: 任意の期限', () => {
  it('1 か月以外の期限は見出し・件名に日付を出す', () => {
    const m = buildLicenseExpiryEmail(
      'c',
      '2026-12-11',
      { expired: [], soon: [{ code: '3', name: '乙', expiry: '2027-03-20', daysLeft: 99 }], unregistered: 0 },
      '2027-03-31',
    )
    expect(m.subject).toBe('[dtako] 免許証の有効期限 2026/12/11 2027/03/31 まで 1 名・期限切れ 0 名')
    expect(m.body).toContain('(期限 2027/03/31 までを表示)')
    expect(m.body).toContain('■ 2027/03/31 までに期限 1 名')
    const none = buildLicenseExpiryEmail('c', '2026-12-11', { expired: [], soon: [], unregistered: 0 }, '2027-03-31')
    expect(none.body).toContain('期限切れ・2027/03/31 までに期限が来る乗務員はいません。')
  })
})
