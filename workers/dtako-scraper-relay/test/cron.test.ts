import { describe, expect, it, vi } from 'vitest'
import {
  CronConfigError,
  DRIVER_MASTER_SYNC_CRON,
  DTAKO_CRON,
  DVR_CRON,
  DVR_TARGETS_KV_KEY,
  parseVehicleStateTargets,
  resolveVehicleStateTargetsRaw,
  VEHICLE_STATE_CRON,
  VEHICLE_STATE_TARGETS_KV_KEY,
  ETC_CRON,
  NETPRINT_CRON,
  NET780_WATCH_CRON,
  ICHIBAN_MAKECSV_CRON,
  RETURN_ETA_DAILY_CRON,
  VEHICLE_HEALTH_WEEKLY_CRON,
  dispatchVehicleHealth,
  ichibanMakecsvMonths,
  RESTRAINT_SYNC_CRON,
  currentYmJst,
  dispatchNetprintTargets,
  etcCsvKey,
  parseDtakoAccounts,
  parseDvrTargets,
  parseEtcAccounts,
  prevYm,
  resolveDtakoAccountsRaw,
  resolveDvrTargetsRaw,
  asWritableConfigKv,
  resolveNetprintTargetsRaw,
  resolveSecretBinding,
  DTAKO_ACCOUNTS_KV_KEY,
  NETPRINT_TARGETS_KV_KEY,
  runScheduledCron,
  yesterdayJst,
  type CronDoCall,
} from '../src/cron'

const DTAKO_ACCOUNTS_JSON = JSON.stringify([
  { comp_id: '27324455', user_name: 'u1', user_pass: 'p1', tenant_id: 't1' },
  { comp_id: '99999999', user_name: 'u2', user_pass: 'p2', tenant_id: 't2' },
])

const ETC_ACCOUNTS_JSON = JSON.stringify([
  { user_id: 'etc1', password: 'p1' },
  { user_id: 'etc2', password: 'p2' },
])

function okDoCall(calls: Array<{ doKey: string; path: string; body: Record<string, string> }>): CronDoCall {
  return async (doKey, path, body) => {
    calls.push({ doKey, path, body })
    return { ok: true, status: 202, text: '{"accepted":true}' }
  }
}

describe('parseDtakoAccounts / parseEtcAccounts', () => {
  it('未設定 (undefined / 空文字) は空配列', () => {
    expect(parseDtakoAccounts(undefined)).toEqual([])
    expect(parseEtcAccounts('')).toEqual([])
  })

  it('JSON 配列をパースする', () => {
    expect(parseDtakoAccounts(DTAKO_ACCOUNTS_JSON)).toHaveLength(2)
    expect(parseEtcAccounts(ETC_ACCOUNTS_JSON)[0].user_id).toBe('etc1')
  })

  it('JSON 不正 / 非配列は CronConfigError で loud fail する', () => {
    expect(() => parseDtakoAccounts('not json')).toThrow(CronConfigError)
    expect(() => parseDtakoAccounts('{"a":1}')).toThrow('JSON 配列')
    expect(() => parseEtcAccounts('broken')).toThrow(CronConfigError)
    expect(() => parseEtcAccounts('"str"')).toThrow('JSON 配列')
  })
})

describe('yesterdayJst', () => {
  it('JST で昨日の日付を返す (dtako-scraper の default range と同じ)', () => {
    // 2026-07-03 00:30 JST = 2026-07-02 15:30 UTC → 昨日(JST) = 2026-07-02
    expect(yesterdayJst(new Date('2026-07-02T15:30:00Z'))).toBe('2026-07-02')
    // 2026-07-02 23:30 JST = 2026-07-02 14:30 UTC → 昨日(JST) = 2026-07-01
    expect(yesterdayJst(new Date('2026-07-02T14:30:00Z'))).toBe('2026-07-01')
  })
})

describe('etcCsvKey', () => {
  it('JST タイムスタンプで key を組み立てる', () => {
    // 2026-07-03 06:00:05 JST = 2026-07-02 21:00:05 UTC
    expect(etcCsvKey('etc', 'user1', new Date('2026-07-02T21:00:05Z'))).toBe(
      'etc/user1/2026-07-03/060005.csv',
    )
    expect(etcCsvKey('etc-staging', 'u', new Date('2026-07-02T21:00:05Z'))).toBe(
      'etc-staging/u/2026-07-03/060005.csv',
    )
  })
})

describe('currentYmJst / prevYm', () => {
  it('JST で当月を YYYY-MM で返す', () => {
    // 2026-08-03 00:30 JST = 2026-08-02 15:30 UTC → 当月(JST) = 2026-08
    expect(currentYmJst(new Date('2026-08-02T15:30:00Z'))).toBe('2026-08')
    // 2026-07-31 23:30 JST = 2026-07-31 14:30 UTC → 当月(JST) = 2026-07
    expect(currentYmJst(new Date('2026-07-31T14:30:00Z'))).toBe('2026-07')
  })

  it('前月を返す (年またぎも扱う)', () => {
    expect(prevYm('2026-08')).toBe('2026-07')
    expect(prevYm('2026-01')).toBe('2025-12')
  })
})

describe('resolveSecretBinding', () => {
  it('文字列 binding はそのまま返す', async () => {
    expect(await resolveSecretBinding('plain')).toBe('plain')
  })

  it('SecretsStoreSecret (.get()) は値を取り出す (null は空文字)', async () => {
    expect(await resolveSecretBinding({ get: async () => 'from-store' })).toBe('from-store')
    expect(await resolveSecretBinding({ get: async () => null })).toBe('')
  })

  it('どちらでもない binding は空文字', async () => {
    expect(await resolveSecretBinding(undefined)).toBe('')
    expect(await resolveSecretBinding(123)).toBe('')
  })
})

describe('runScheduledCron: dtako', () => {
  const now = new Date('2026-07-02T16:00:00Z') // 01:00 JST (7/3) → 昨日 = 2026-07-02

  it('SCRAPER_MODE が http 以外なら skip する (vpc-relay 中は VPS cron が担当)', async () => {
    const results = await runScheduledCron(DTAKO_CRON, { scraperMode: 'vpc-relay' }, okDoCall([]), now)
    expect(results).toHaveLength(1)
    expect(results[0].ok).toBe(true)
    expect(results[0].detail).toContain('SCRAPER_MODE=vpc-relay')

    const unset = await runScheduledCron(DTAKO_CRON, {}, okDoCall([]), now)
    expect(unset[0].detail).toContain('(unset)')
  })

  it('DTAKO_ACCOUNTS 未設定は skip する', async () => {
    const results = await runScheduledCron(DTAKO_CRON, { scraperMode: 'http' }, okDoCall([]), now)
    expect(results[0].detail).toContain('DTAKO_ACCOUNTS 未設定')
  })

  it('各社の comp_id 単位 DO に昨日 (JST) 1 日分の /cron/dtako を投げる', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      DTAKO_CRON,
      { scraperMode: 'http', dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      okDoCall(calls),
      now,
    )
    expect(results).toHaveLength(2)
    expect(results.every((r) => r.ok)).toBe(true)
    expect(calls[0]).toEqual({
      doKey: 'scraper-comp-27324455',
      path: '/cron/dtako',
      // origin: 日次 cron の印 (乗務員未登録の運行の通知はこの経路だけ、Refs ippoan/alc-app#676)
      body: { comp_id: '27324455', start_date: '2026-07-02', end_date: '2026-07-02', origin: 'daily_cron' },
    })
    expect(calls[1].doKey).toBe('scraper-comp-99999999')
  })

  it('DO 呼び出しの失敗 (throw) は per-account の error result になる', async () => {
    const failCall: CronDoCall = async (doKey) => {
      if (doKey.includes('27324455')) throw new Error('do down')
      throw 'string error'
    }
    const results = await runScheduledCron(
      DTAKO_CRON,
      { scraperMode: 'http', dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      failCall,
      now,
    )
    expect(results[0]).toMatchObject({ ok: false, detail: 'do down' })
    expect(results[1]).toMatchObject({ ok: false, detail: 'string error' })
  })

  it('DO が non-2xx を返したら ok=false で status を detail に載せる', async () => {
    const call: CronDoCall = async () => ({ ok: false, status: 500, text: 'account not found' })
    const results = await runScheduledCron(
      DTAKO_CRON,
      { scraperMode: 'http', dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      call,
      now,
    )
    expect(results[0].ok).toBe(false)
    expect(results[0].detail).toContain('HTTP 500')
  })
})

describe('runScheduledCron: etc', () => {
  const now = new Date('2026-07-02T21:00:00Z')

  it('ETC_ACCOUNTS 未設定は skip する', async () => {
    const results = await runScheduledCron(ETC_CRON, {}, okDoCall([]), now)
    expect(results[0].detail).toContain('ETC_ACCOUNTS 未設定')
  })

  it('アカウントごとに etc-{user_id} DO の /cron/etc を叩く (password は運ばない)', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      ETC_CRON,
      { etcAccountsRaw: ETC_ACCOUNTS_JSON },
      okDoCall(calls),
      now,
    )
    expect(results).toHaveLength(2)
    expect(calls[0]).toEqual({ doKey: 'etc-etc1', path: '/cron/etc', body: { user_id: 'etc1', card_register: '1' } })
    expect(JSON.stringify(calls)).not.toContain('p1') // credential は DO 側で解決する
  })

  // ETC カード追加登録 (Refs #1287): 21 時 (UTC) の tick だけ、全アカウントに印を付ける
  // (種別はログインまで分からないので、担当かどうかは DO が決める)
  it('21 時 (UTC) の tick は全アカウントに card_register を載せる', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    await runScheduledCron(ETC_CRON, { etcAccountsRaw: ETC_ACCOUNTS_JSON }, okDoCall(calls), now)
    expect(calls.map((c) => c.body)).toEqual([
      { user_id: 'etc1', card_register: '1' },
      { user_id: 'etc2', card_register: '1' },
    ])
  })

  it.each(['2026-07-02T22:00:00Z', '2026-07-02T23:00:00Z', '2026-07-03T00:00:00Z'])(
    '21 時以外の tick (%s) は登録の印を載せない',
    async (at) => {
      const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
      await runScheduledCron(ETC_CRON, { etcAccountsRaw: ETC_ACCOUNTS_JSON }, okDoCall(calls), new Date(at))
      expect(calls.map((c) => c.body)).toEqual([{ user_id: 'etc1' }, { user_id: 'etc2' }])
    },
  )

  it('DO 呼び出しの失敗は per-account の error result になる', async () => {
    const failCall: CronDoCall = async (doKey) => {
      if (doKey === 'etc-etc1') throw new Error('boom')
      throw 42
    }
    const results = await runScheduledCron(ETC_CRON, { etcAccountsRaw: ETC_ACCOUNTS_JSON }, failCall, now)
    expect(results[0]).toMatchObject({ ok: false, detail: 'boom' })
    expect(results[1]).toMatchObject({ ok: false, detail: '42' })
  })
})

describe('runScheduledCron: restraint', () => {
  const now = new Date('2026-08-02T19:00:00Z') // 2026-08-03 04:00 JST

  it('DTAKO_ACCOUNTS 未設定は skip する', async () => {
    const results = await runScheduledCron(RESTRAINT_SYNC_CRON, {}, okDoCall([]), now)
    expect(results).toHaveLength(1)
    expect(results[0].kind).toBe('restraint')
    expect(results[0].ok).toBe(true)
    expect(results[0].detail).toContain('DTAKO_ACCOUNTS 未設定')
  })

  // ★ 陰性対照 (Refs #981)。旧実装は DTAKO_ACCOUNTS の全社を回しており、この
  // it は callDo が 4 回・両社ぶん呼ばれて落ちる。**結果配列の件数だけ見ると
  // 素通りする** (対象外も skip 行として数えるため件数は 3 と 4 でしか違わない)
  // ので、`calls` の中身そのものを固定する。
  it('KINTAI_COMP_ID と一致しない comp は /cron/restraint-sync へ dispatch しない', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      RESTRAINT_SYNC_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON, kintaiCompId: '27324455' },
      okDoCall(calls),
      now,
    )
    // 打刻を持つ 1 社 × (当月 + 前月) = 2 回だけ。99999999 は 1 回も呼ばれない。
    expect(calls).toEqual([
      { doKey: 'scraper-comp-27324455', path: '/cron/restraint-sync', body: { comp_id: '27324455', month: '2026-08' } },
      { doKey: 'scraper-comp-27324455', path: '/cron/restraint-sync', body: { comp_id: '27324455', month: '2026-07' } },
    ])
    expect(calls.map((c) => c.body.comp_id)).not.toContain('99999999')
    expect(calls.map((c) => c.doKey)).not.toContain('scraper-comp-99999999')

    // 対象外は黙って落とさず数える (out_of_scope = 正常な skip なので ok=true)。
    expect(results).toHaveLength(3)
    const skipped = results.filter((r) => !r.target.includes('|'))
    expect(skipped).toHaveLength(1)
    expect(skipped[0]).toMatchObject({ kind: 'restraint', target: '99999999', ok: true })
    expect(skipped[0].detail).toContain('勤怠の対象会社の宣言 (27324455) に入っていません')
    expect(results.filter((r) => r.target.includes('|')).every((r) => r.ok)).toBe(true)
  })

  // `not_configured` (設定の穴) を `out_of_scope` (正常な skip) と同じ扱いにしない
  // — 同じにすると本番で KINTAI_COMP_ID が落ちた時に全社が「意図的に対象外」に
  // 見えたまま写しが化石化する (Refs #944 / #981)。
  it('KINTAI_COMP_ID 未設定は 1 社も dispatch せず ok=false で数える', async () => {
    for (const env of [
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON }, // undefined
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON, kintaiCompId: ' ' },
    ]) {
      const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
      const results = await runScheduledCron(RESTRAINT_SYNC_CRON, env, okDoCall(calls), now)
      expect(calls).toEqual([])
      expect(results).toHaveLength(2)
      expect(results.map((r) => r.target)).toEqual(['27324455', '99999999'])
      for (const r of results) {
        expect(r.kind).toBe('restraint')
        expect(r.ok).toBe(false) // 設定の穴 → index.ts が console.error に落とす
        expect(r.detail).toContain('KINTAI_COMP_ID が未設定です')
        expect(r.detail).not.toContain('入っていません') // 2 つの理由を同じ文言に畳まない
      }
    }
  })

  it('DO 呼び出しの失敗 (throw) は per-月の error result になる', async () => {
    const failCall: CronDoCall = async (_doKey, _path, body) => {
      if (body.month === '2026-08') throw new Error('do down')
      throw 'string error'
    }
    const results = await runScheduledCron(
      RESTRAINT_SYNC_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON, kintaiCompId: '27324455' },
      failCall,
      now,
    )
    const dispatched = results.filter((r) => r.target.includes('|'))
    expect(dispatched).toHaveLength(2)
    expect(dispatched.map((r) => r.detail)).toEqual(['do down', 'string error'])
    expect(dispatched.every((r) => r.ok === false)).toBe(true)
  })

  it('DO が non-2xx を返したら ok=false で status を detail に載せる', async () => {
    const call: CronDoCall = async () => ({ ok: false, status: 500, text: 'account not found' })
    const results = await runScheduledCron(
      RESTRAINT_SYNC_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON, kintaiCompId: '27324455' },
      call,
      now,
    )
    const dispatched = results.filter((r) => r.target.includes('|'))
    expect(dispatched).toHaveLength(2)
    expect(dispatched.every((r) => r.ok === false && r.detail.includes('HTTP 500'))).toBe(true)
  })
})

describe('runScheduledCron: driver-master', () => {
  const now = new Date('2026-09-01T22:00:00Z') // 2026-09-02 07:00 JST

  it('DTAKO_ACCOUNTS 未設定は skip する', async () => {
    const results = await runScheduledCron(DRIVER_MASTER_SYNC_CRON, {}, okDoCall([]), now)
    expect(results).toHaveLength(1)
    expect(results[0].kind).toBe('driver-master')
    expect(results[0].ok).toBe(true)
    expect(results[0].detail).toContain('DTAKO_ACCOUNTS 未設定')
  })

  // 乗務員マスタは**会社ごとの theearth データ**なので母集団は全社。打刻由来で
  // 1 社に絞る RESTRAINT_SYNC_CRON と取り違えないための陽性対照 (Refs #981)。
  it('DTAKO_ACCOUNTS の各社について /cron/driver-master を叩く', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      DRIVER_MASTER_SYNC_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON, kintaiCompId: '27324455' },
      okDoCall(calls),
      now,
    )
    // ★ trigger: 'cron' を送る — DO が結末に札を付けて残すので、後から
    // 「cron が走ったか」を答えられる (Cloudflare の cron 実行履歴は外から読めない)
    expect(calls).toEqual([
      {
        doKey: 'scraper-comp-27324455',
        path: '/cron/driver-master',
        body: { comp_id: '27324455', trigger: 'cron', license_mail: '1' },
      },
      {
        doKey: 'scraper-comp-99999999',
        path: '/cron/driver-master',
        body: { comp_id: '99999999', trigger: 'cron', license_mail: '1' },
      },
    ])
    // ★ tenant_id は cron が運ばない (DO が DTAKO_ACCOUNTS から引く)。body に
    // 混ぜると comp_id を知っている呼び出し元が任意テナントへ書けてしまう。
    expect(JSON.stringify(calls)).not.toContain('tenant')
    expect(results).toHaveLength(2)
    expect(results.every((r) => r.kind === 'driver-master' && r.ok)).toBe(true)
  })

  // 免許証の有効期限メールは JST 7 時の回だけ (1 日 1 回)。他の回は札を付けない。
  it('JST 7 時以外の回は license_mail を付けない', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    await runScheduledCron(
      DRIVER_MASTER_SYNC_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      okDoCall(calls),
      new Date('2026-09-02T03:00:00Z'), // 12:00 JST
    )
    expect(calls.map((c) => c.body)).toEqual([
      { comp_id: '27324455', trigger: 'cron' },
      { comp_id: '99999999', trigger: 'cron' },
    ])
  })

  it('DO 呼び出しの失敗は per-account の error result になる', async () => {
    const failCall: CronDoCall = async (doKey) => {
      if (doKey === 'scraper-comp-27324455') throw new Error('do down')
      throw 'string error'
    }
    const results = await runScheduledCron(
      DRIVER_MASTER_SYNC_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      failCall,
      now,
    )
    expect(results.map((r) => r.detail)).toEqual(['do down', 'string error'])
    expect(results.every((r) => r.ok === false)).toBe(true)
  })

  it('DO が non-2xx を返したら ok=false で status を detail に載せる', async () => {
    const call: CronDoCall = async () => ({ ok: false, status: 502, text: 'theearth down' })
    const results = await runScheduledCron(
      DRIVER_MASTER_SYNC_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      call,
      now,
    )
    expect(results.every((r) => r.ok === false && r.detail.includes('HTTP 502'))).toBe(true)
  })
})

describe('runScheduledCron: netprint', () => {
  const now = new Date('2026-08-24T21:30:00Z') // 2026-08-25 06:30 JST → 前日 = 2026-08-24
  const TARGETS_JSON = JSON.stringify([{ branch_cd: '1', channel_id: 'ch-honsha' }])

  it('NETPRINT_TARGETS 未設定は skip する', async () => {
    const results = await runScheduledCron(NETPRINT_CRON, { kintaiCompId: '27324455' }, okDoCall([]), now)
    expect(results).toHaveLength(1)
    expect(results[0].kind).toBe('netprint')
    expect(results[0].ok).toBe(true)
    expect(results[0].detail).toContain('NETPRINT_TARGETS 未設定')
  })

  it('targets があるのに KINTAI_COMP_ID が無ければ loud fail する', async () => {
    for (const env of [
      { netprintTargetsRaw: TARGETS_JSON, kintaiCompId: ' ' },
      { netprintTargetsRaw: TARGETS_JSON }, // undefined
    ]) {
      const results = await runScheduledCron(NETPRINT_CRON, env, okDoCall([]), now)
      expect(results).toHaveLength(1)
      expect(results[0].ok).toBe(false)
      expect(results[0].detail).toContain('KINTAI_COMP_ID 未設定')
    }
  })

  it('target ごとに comp_id 単位 DO へ /cron/netprint を投げる (対象日 = 前日 JST)', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const targets = JSON.stringify([
      { branch_cd: '1', channel_id: 'c1', branch_name: '本社営業所' },
      { branch_cd: '2', channel_id: 'c2' },
    ])
    const results = await runScheduledCron(
      NETPRINT_CRON,
      { netprintTargetsRaw: targets, kintaiCompId: '27324455' },
      okDoCall(calls),
      now,
    )
    expect(results).toHaveLength(2)
    expect(results.every((r) => r.kind === 'netprint' && r.ok)).toBe(true)
    expect(results.map((r) => r.target)).toEqual(['27324455|1', '27324455|2'])
    expect(calls).toEqual([
      {
        doKey: 'scraper-comp-27324455',
        path: '/cron/netprint',
        // cron は運行NO を絞らない (Refs #913)。
        body: { comp_id: '27324455', branch_cd: '1', channel_id: 'c1', recipient_id: '', branch_name: '本社営業所', operation_no: '', date: '2026-08-24' },
      },
      {
        doKey: 'scraper-comp-27324455',
        path: '/cron/netprint',
        body: { comp_id: '27324455', branch_cd: '2', channel_id: 'c2', recipient_id: '', branch_name: '', operation_no: '', date: '2026-08-24' },
      },
    ])
  })

  it('DO 呼び出しの失敗 (throw) は per-target の error result になる', async () => {
    const targets = JSON.stringify([
      { branch_cd: '1', channel_id: 'c1' },
      { branch_cd: '2', channel_id: 'c2' },
    ])
    const failCall: CronDoCall = async (_doKey, _path, body) => {
      if (body.branch_cd === '1') throw new Error('do down')
      throw 'string error'
    }
    const results = await runScheduledCron(
      NETPRINT_CRON,
      { netprintTargetsRaw: targets, kintaiCompId: '27324455' },
      failCall,
      now,
    )
    expect(results.map((r) => [r.ok, r.detail])).toEqual([
      [false, 'do down'],
      [false, 'string error'],
    ])
  })

  it('DO が non-2xx を返したら ok=false で status を detail に載せる', async () => {
    const call: CronDoCall = async () => ({ ok: false, status: 503, text: 'INTERNAL_SHARED_SECRET 未設定' })
    const results = await runScheduledCron(
      NETPRINT_CRON,
      { netprintTargetsRaw: TARGETS_JSON, kintaiCompId: '27324455' },
      call,
      now,
    )
    expect(results[0].ok).toBe(false)
    expect(results[0].detail).toContain('HTTP 503')
  })
})

describe('dispatchNetprintTargets (cron と手動実行が共有する dispatch)', () => {
  it('target ごとに DO を叩き、対象日をそのまま渡す (手動実行は前日以外も指定できる)', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await dispatchNetprintTargets(
      '27324455',
      [{ branch_cd: '1', channel_id: 'ch-test', branch_name: '本社営業所' }],
      '2026-08-20',
      '',
      okDoCall(calls),
    )
    expect(calls).toEqual([
      {
        doKey: 'scraper-comp-27324455',
        path: '/cron/netprint',
        body: {
          comp_id: '27324455',
          branch_cd: '1',
          channel_id: 'ch-test',
          // 指定の無い側は空文字で渡す — DO 側が「指定なし」と読む形を 1 つに揃える。
          recipient_id: '',
          branch_name: '本社営業所',
          // 運行NO 指定なし (cron はいつもこちら、Refs #913)。
          operation_no: '',
          date: '2026-08-20',
        },
      },
    ])
    expect(results[0]).toMatchObject({ kind: 'netprint', target: '27324455|1', ok: true })
  })

  it('recipient_id 指定の target は recipient_id 側を埋めて渡す (#874-10)', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    await dispatchNetprintTargets(
      '27324455',
      [{ branch_cd: '1', recipient_id: 'e553efc9-4dff-4171-a06d-d3c127b14b94' }],
      '2026-08-20',
      '',
      okDoCall(calls),
    )
    expect(calls[0].body).toEqual({
      comp_id: '27324455',
      branch_cd: '1',
      channel_id: '',
      recipient_id: 'e553efc9-4dff-4171-a06d-d3c127b14b94',
      branch_name: '',
      operation_no: '',
      date: '2026-08-20',
    })
  })

  it('target が空なら DO を 1 度も叩かない', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    expect(await dispatchNetprintTargets('27324455', [], '2026-08-20', '', okDoCall(calls))).toEqual([])
    expect(calls).toHaveLength(0)
  })
})

describe('ichibanMakecsvMonths (JST)', () => {
  it('JST 15 日までは前月 + 当月 (前月が先)', () => {
    // 2026-11-14T20:00Z = JST 11/15 05:00
    expect(ichibanMakecsvMonths(new Date('2026-11-14T20:00:00Z'))).toEqual(['2026-10', '2026-11'])
  })
  it('JST 16 日からは当月だけ (UTC ではまだ 15 日でも)', () => {
    // 2026-11-15T20:00Z = JST 11/16 05:00
    expect(ichibanMakecsvMonths(new Date('2026-11-15T20:00:00Z'))).toEqual(['2026-11'])
  })
  it('1 月の前月は前年 12 月', () => {
    expect(ichibanMakecsvMonths(new Date('2026-12-31T20:00:00Z'))).toEqual(['2026-12', '2027-01'])
  })
})

describe('runScheduledCron: 一番星突合の CSV 書き出し', () => {
  const day3 = new Date('2026-11-02T20:00:00Z') // JST 11/03

  it('cron 式は JST 05:00', () => {
    expect(ICHIBAN_MAKECSV_CRON).toBe('0 20 * * *')
  })

  it('KINTAI_COMP_ID の 1 社の DO へ、月ごとに直列で送る', async () => {
    const order: string[] = []
    let inFlight = 0
    const callDo: CronDoCall = async (doKey, path, body) => {
      inFlight += 1
      expect(inFlight).toBe(1) // 並列にしない
      order.push(`${doKey} ${path} ${body.comp_id} ${body.month}`)
      await new Promise(r => setTimeout(r, 5))
      inFlight -= 1
      return { ok: true, status: 200, text: '差分 3 行 / 運行 2 件 → 書き出した 2 件 / 飛ばした 0 件 / 失敗 0 件' }
    }
    const results = await runScheduledCron(ICHIBAN_MAKECSV_CRON, { kintaiCompId: ' 27324455 ' }, callDo, day3)
    expect(order).toEqual([
      'scraper-comp-27324455 /cron/ichiban-makecsv 27324455 2026-10',
      'scraper-comp-27324455 /cron/ichiban-makecsv 27324455 2026-11',
    ])
    expect(results.map(r => [r.kind, r.target, r.ok])).toEqual([
      ['ichiban-makecsv', '2026-10', true],
      ['ichiban-makecsv', '2026-11', true],
    ])
    expect(results[0].detail).toContain('書き出した 2 件')
  })

  it('KINTAI_COMP_ID 未設定は DO を叩かず ok=false', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(ICHIBAN_MAKECSV_CRON, {}, okDoCall(calls), day3)
    expect(calls).toHaveLength(0)
    expect(results).toEqual([expect.objectContaining({ kind: 'ichiban-makecsv', target: '*', ok: false })])
  })

  it('1 か月目が失敗しても 2 か月目は回し、失敗はそれぞれ ok=false', async () => {
    let n = 0
    const callDo: CronDoCall = async () => {
      n += 1
      if (n === 1) throw new Error('boom')
      return { ok: false, status: 502, text: '一番星突合 API の取得に失敗しました' }
    }
    const results = await runScheduledCron(ICHIBAN_MAKECSV_CRON, { kintaiCompId: '27324455' }, callDo, day3)
    expect(results.map(r => [r.target, r.ok, r.detail])).toEqual([
      ['2026-10', false, 'boom'],
      ['2026-11', false, 'HTTP 502: 一番星突合 API の取得に失敗しました'],
    ])
  })

  it('Error でない throw も文字列で残す', async () => {
    const results = await runScheduledCron(ICHIBAN_MAKECSV_CRON, { kintaiCompId: '27324455' }, async () => { throw 'x' }, new Date('2026-11-20T20:00:00Z'))
    expect(results).toEqual([expect.objectContaining({ target: '2026-11', ok: false, detail: 'x' })])
  })
})

describe('runScheduledCron: 帰着予定の日次一覧', () => {
  it('JST 8:00 の式で、VEHICLE_STATE_TARGETS の会社ごとに DO を叩く', async () => {
    expect(RETURN_ETA_DAILY_CRON).toBe('0 22 * * *')
    const calls: { doKey: string; path: string; body: Record<string, string> }[] = []
    const results = await runScheduledCron(RETURN_ETA_DAILY_CRON, { vehicleStateTargetsRaw: '[{"comp_id":"27324455"}]' }, okDoCall(calls), new Date())
    expect(calls).toEqual([{ doKey: 'scraper-comp-27324455', path: '/cron/return-eta-daily', body: { comp_id: '27324455' } }])
    expect(results).toEqual([expect.objectContaining({ kind: 'return-eta-daily', target: '27324455', ok: true })])
  })

  it('VEHICLE_STATE_TARGETS 未設定は skip', async () => {
    const results = await runScheduledCron(RETURN_ETA_DAILY_CRON, {}, okDoCall([]), new Date())
    expect(results).toEqual([{ kind: 'return-eta-daily', target: '*', ok: true, detail: 'VEHICLE_STATE_TARGETS 未設定のため skip' }])
  })
})

describe('runScheduledCron: 週 1 の車両点検メール', () => {
  it('月曜 7:00 JST (日曜 22:00 UTC) の式で、VEHICLE_STATE_TARGETS の会社ごとに send=1 で DO を叩く', async () => {
    expect(VEHICLE_HEALTH_WEEKLY_CRON).toBe('0 22 * * SUN')
    const calls: { doKey: string; path: string; body: Record<string, string> }[] = []
    const results = await runScheduledCron(VEHICLE_HEALTH_WEEKLY_CRON, { vehicleStateTargetsRaw: '[{"comp_id":"00000001"}]' }, okDoCall(calls), new Date())
    expect(calls).toEqual([{ doKey: 'scraper-comp-00000001', path: '/cron/vehicle-health', body: { comp_id: '00000001', send: '1' } }])
    expect(results).toEqual([expect.objectContaining({ kind: 'vehicle-health', target: '00000001', ok: true })])
  })

  it('VEHICLE_STATE_TARGETS 未設定は skip', async () => {
    const results = await runScheduledCron(VEHICLE_HEALTH_WEEKLY_CRON, {}, okDoCall([]), new Date())
    expect(results).toEqual([{ kind: 'vehicle-health', target: '*', ok: true, detail: 'VEHICLE_STATE_TARGETS 未設定のため skip' }])
  })

  it('手動 (send=false) は send=0 を渡し、DO の本文は切り詰めずに detail へ載せる', async () => {
    const long = 'x'.repeat(1000)
    const results = await dispatchVehicleHealth([{ comp_id: '00000001' }], false, async (doKey, path, body) => {
      expect(body).toEqual({ comp_id: '00000001', send: '0' })
      return { ok: true, status: 200, text: long }
    })
    expect(results).toEqual([{ kind: 'vehicle-health', target: '00000001', ok: true, detail: `HTTP 200: ${long}` }])
  })

  it('DO 呼び出しの失敗は 1 社ぶん ok:false で数える (Error / それ以外)', async () => {
    const r1 = await dispatchVehicleHealth([{ comp_id: '00000001' }], true, async () => { throw new Error('boom') })
    expect(r1).toEqual([{ kind: 'vehicle-health', target: '00000001', ok: false, detail: 'boom' }])
    const r2 = await dispatchVehicleHealth([{ comp_id: '00000001' }], true, async () => { throw 'str' })
    expect(r2).toEqual([{ kind: 'vehicle-health', target: '00000001', ok: false, detail: 'str' }])
  })
})

describe('runScheduledCron: NET780 の取得と解析', () => {
  const run = (kintaiCompId: string | undefined, callDo: CronDoCall) =>
    runScheduledCron(NET780_WATCH_CRON, { kintaiCompId }, callDo, new Date())
  it('KINTAI_COMP_ID の 1 社の DO だけを叩く', async () => {
    const callDo = vi.fn(async () => ({ ok: true, status: 202, text: 'ok' }))
    expect(await run('00000001', callDo)).toEqual([{ kind: 'net780-watch', target: '00000001', ok: true, detail: 'HTTP 202: ok' }])
    expect(callDo.mock.calls).toEqual([['scraper-comp-00000001', '/cron/net780-watch', { comp_id: '00000001' }]])
  })
  it('設定が無い・DO が落ちたら失敗として返す', async () => {
    expect((await run(undefined, vi.fn()))[0]).toMatchObject({ ok: false, detail: 'KINTAI_COMP_ID が未設定です' })
    expect((await run('1', async () => { throw new Error('boom') }))[0]).toMatchObject({ ok: false, detail: 'boom' })
    expect((await run('1', async () => { throw 'str' }))[0]).toMatchObject({ ok: false, detail: 'str' })
  })
})

describe('runScheduledCron: 未知の cron 式', () => {
  it('wrangler.toml と cron.ts の定数ズレを loud に報告する', async () => {
    const results = await runScheduledCron('*/5 * * * *', {}, okDoCall([]), new Date())
    expect(results[0].kind).toBe('none')
    expect(results[0].ok).toBe(false)
    expect(results[0].detail).toContain('未知の cron 式')
  })
})

describe('resolveDtakoAccountsRaw', () => {
  const kv = (value: string | null) => ({ get: async (key: string) => (key === DTAKO_ACCOUNTS_KV_KEY ? value : null) })

  it('KV に値があれば KV が勝つ (binding より優先)', async () => {
    expect(await resolveDtakoAccountsRaw(kv('[{"comp_id":"1"}]'), '[{"comp_id":"old"}]')).toBe('[{"comp_id":"1"}]')
  })

  it('KV が空なら binding にフォールバックする', async () => {
    expect(await resolveDtakoAccountsRaw(kv(null), '[{"comp_id":"old"}]')).toBe('[{"comp_id":"old"}]')
    expect(await resolveDtakoAccountsRaw(kv(''), '[{"comp_id":"old"}]')).toBe('[{"comp_id":"old"}]')
  })

  it('KV binding 自体が無ければ binding だけを見る', async () => {
    expect(await resolveDtakoAccountsRaw(undefined, '[{"comp_id":"old"}]')).toBe('[{"comp_id":"old"}]')
    expect(await resolveDtakoAccountsRaw({}, '[{"comp_id":"old"}]')).toBe('[{"comp_id":"old"}]')
  })

  it('どちらも無ければ空文字 (呼び出し側が loud fail する)', async () => {
    expect(await resolveDtakoAccountsRaw(kv(null), undefined)).toBe('')
  })

  it('Secrets Store binding (get() 引数なし) にもフォールバックできる', async () => {
    const secretsStore = { get: async () => '[{"comp_id":"secret"}]' }
    expect(await resolveDtakoAccountsRaw(undefined, secretsStore)).toBe('[{"comp_id":"secret"}]')
  })
})

describe('resolveNetprintTargetsRaw', () => {
  const KV_JSON = JSON.stringify([{ branch_cd: '1', channel_id: 'ch-kv' }])
  const VAR_JSON = JSON.stringify([{ branch_cd: '1', channel_id: 'ch-var' }])
  const kv = (value: string | null) => ({
    get: async (key: string) => (key === NETPRINT_TARGETS_KV_KEY ? value : null),
  })

  it('KV に値があれば KV が勝つ (plain 変数より優先)', async () => {
    expect(await resolveNetprintTargetsRaw(kv(KV_JSON), VAR_JSON)).toBe(KV_JSON)
  })

  it('KV が空なら plain 変数にフォールバックする', async () => {
    expect(await resolveNetprintTargetsRaw(kv(null), VAR_JSON)).toBe(VAR_JSON)
    expect(await resolveNetprintTargetsRaw(kv(''), VAR_JSON)).toBe(VAR_JSON)
    expect(await resolveNetprintTargetsRaw(undefined, VAR_JSON)).toBe(VAR_JSON)
  })

  it('どちらも無ければ空文字 = 呼び出し側は従来どおり skip する', async () => {
    expect(await resolveNetprintTargetsRaw(kv(null), undefined)).toBe('')
    const results = await runScheduledCron(
      NETPRINT_CRON,
      { netprintTargetsRaw: await resolveNetprintTargetsRaw(kv(null), undefined), kintaiCompId: '27324455' },
      okDoCall([]),
      new Date('2026-08-24T21:30:00Z'),
    )
    expect(results[0]).toMatchObject({ kind: 'netprint', ok: true })
    expect(results[0].detail).toContain('NETPRINT_TARGETS 未設定')
  })

  it('KV の読み取りが例外なら握らず投げる (古い plain 変数に落とさない)', async () => {
    // 落とすと「消えたはずの宛先」へ日報が飛ぶ。宛先が確定できないなら動かない方を選ぶ。
    const broken = {
      get: async () => {
        throw new Error('KV unavailable')
      },
    }
    await expect(resolveNetprintTargetsRaw(broken, VAR_JSON)).rejects.toThrow('KV unavailable')
    // DTAKO_ACCOUNTS も同じ方針であることを固定する (共通化で挙動が割れていないこと)
    await expect(resolveDtakoAccountsRaw(broken, '[{"comp_id":"old"}]')).rejects.toThrow(
      'KV unavailable',
    )
  })

  it('DTAKO_ACCOUNTS と別のキーを読む (取り違えない)', async () => {
    const accountsOnly = {
      get: async (key: string) => (key === DTAKO_ACCOUNTS_KV_KEY ? '[{"comp_id":"1"}]' : null),
    }
    expect(await resolveNetprintTargetsRaw(accountsOnly, undefined)).toBe('')
    expect(await resolveDtakoAccountsRaw(kv(KV_JSON), undefined)).toBe('')
  })
})

// 画面から `netprint_targets` を保存する経路 (Refs #874 の 12) が使う binding 判定。
describe('asWritableConfigKv', () => {
  it('get と put の両方を持つ binding だけを返す', () => {
    const kv = { get: async () => null, put: async () => {} }
    expect(asWritableConfigKv(kv)).toBe(kv)
  })

  it('未設定 (undefined / null) は null', () => {
    expect(asWritableConfigKv(undefined)).toBeNull()
    expect(asWritableConfigKv(null)).toBeNull()
  })

  it('read-only な binding は null — 保存できないのに 200 を返さないため', () => {
    // 「保存したのに変わらない」が一番たちが悪い (宛先が古いまま日報が飛ぶ)。
    expect(asWritableConfigKv({ get: async () => null })).toBeNull()
    expect(asWritableConfigKv({ put: async () => {} })).toBeNull()
  })
})

describe('parseDvrTargets', () => {
  it('未設定 (undefined / 空文字) は空配列 = cron skip', () => {
    expect(parseDvrTargets(undefined)).toEqual([])
    expect(parseDvrTargets('')).toEqual([])
  })

  it('comp_id だけを取り出す (前後の空白は落とす)', () => {
    expect(parseDvrTargets('[{"comp_id":" 27324455 "}]')).toEqual([{ comp_id: '27324455' }])
  })

  it('JSON 不正 / 非配列は loud fail', () => {
    expect(() => parseDvrTargets('{')).toThrow(CronConfigError)
    expect(() => parseDvrTargets('{"comp_id":"x"}')).toThrow(/JSON 配列である必要があります/)
  })

  it('★ comp_id を持たない要素は黙って捨てず設定ミスとして落とす', () => {
    expect(() => parseDvrTargets('[{"comp_id":"27324455"},{}]')).toThrow(
      /2 件目に comp_id がありません/,
    )
    expect(() => parseDvrTargets('[{"comp_id":"  "}]')).toThrow(/1 件目に comp_id がありません/)
    expect(() => parseDvrTargets('[null]')).toThrow(/1 件目に comp_id がありません/)
    expect(() => parseDvrTargets('[{"comp_id":7}]')).toThrow(/1 件目に comp_id がありません/)
  })
})

describe('resolveDvrTargetsRaw', () => {
  it('KV の dvr_targets が正、無ければ plain 変数へ落ちる', async () => {
    const kv = { get: async (key: string) => (key === DVR_TARGETS_KV_KEY ? '[{"comp_id":"kv"}]' : null) }
    expect(await resolveDvrTargetsRaw(kv, '[{"comp_id":"plain"}]')).toBe('[{"comp_id":"kv"}]')
    expect(await resolveDvrTargetsRaw({ get: async () => null }, '[{"comp_id":"plain"}]')).toBe(
      '[{"comp_id":"plain"}]',
    )
    expect(await resolveDvrTargetsRaw(undefined, undefined)).toBe('')
  })
})

/** DVR と車輌動態は**同じ 1 本の cron に相乗り**しているので (Refs #1098)、
 * DVR だけを設定した回の結果には車輌動態側の skip が必ず 1 件付く。
 * **これが「片方の設定漏れがもう片方を止めない」ことの対照**でもある — 早期 return に
 * 戻すと DVR 側の結果ごと消えてここで落ちる。 */
const VEHICLE_STATE_SKIP = {
  kind: 'vehicle-state',
  target: '*',
  ok: true,
  detail: 'VEHICLE_STATE_TARGETS 未設定のため skip',
}
/** 印刷用 PDF (Refs ippoan/alc-app#1191) も同じ tick・同じ対象 (`VEHICLE_STATE_TARGETS`) に相乗り。 */
const PRINT_DOCS_SKIP = {
  kind: 'print-docs',
  target: '*',
  ok: true,
  detail: 'VEHICLE_STATE_TARGETS 未設定のため skip',
}

describe('runScheduledCron — DVR_CRON', () => {
  const now = new Date('2026-07-03T10:00:00Z')

  it('★ DVR_TARGETS 未設定は skip — DTAKO_ACCOUNTS 全件に倒さない', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      DVR_CRON,
      // DTAKO_ACCOUNTS が 2 社ぶん設定されていても 1 件も dispatch しない
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      okDoCall(calls),
      now,
    )
    expect(calls).toEqual([])
    expect(results).toEqual([
      { kind: 'dvr', target: '*', ok: true, detail: 'DVR_TARGETS 未設定のため skip' },
      VEHICLE_STATE_SKIP,
      PRINT_DOCS_SKIP,
    ])
  })

  it('★ 名指しされた会社の scraper-comp DO の /cron/dvr だけを叩く (相乗り)', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      DVR_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON, dvrTargetsRaw: '[{"comp_id":"27324455"}]' },
      okDoCall(calls),
      now,
    )
    expect(calls).toEqual([
      { doKey: 'scraper-comp-27324455', path: '/cron/dvr', body: { comp_id: '27324455' } },
    ])
    expect(results).toEqual([
      { kind: 'dvr', target: '27324455', ok: true, detail: 'HTTP 202: {"accepted":true}' },
      VEHICLE_STATE_SKIP,
      PRINT_DOCS_SKIP,
    ])
  })

  it('DO が非 2xx を返したら ok=false で本文を載せる', async () => {
    const results = await runScheduledCron(
      DVR_CRON,
      { dvrTargetsRaw: '[{"comp_id":"27324455"}]' },
      async () => ({ ok: false, status: 502, text: '{"error":"theearth 500"}' }),
      now,
    )
    expect(results).toEqual([
      { kind: 'dvr', target: '27324455', ok: false, detail: 'HTTP 502: {"error":"theearth 500"}' },
      VEHICLE_STATE_SKIP,
      PRINT_DOCS_SKIP,
    ])
  })

  it('DO 呼び出しが例外でも 1 社に閉じる (他社は回る)', async () => {
    const results = await runScheduledCron(
      DVR_CRON,
      { dvrTargetsRaw: '[{"comp_id":"aaa"},{"comp_id":"bbb"}]' },
      async (doKey) => {
        if (doKey === 'scraper-comp-aaa') throw new Error('binding down')
        return { ok: true, status: 202, text: 'ok' }
      },
      now,
    )
    expect(results).toEqual([
      { kind: 'dvr', target: 'aaa', ok: false, detail: 'binding down' },
      { kind: 'dvr', target: 'bbb', ok: true, detail: 'HTTP 202: ok' },
      VEHICLE_STATE_SKIP,
      PRINT_DOCS_SKIP,
    ])
  })

  it('Error でない throw も文字列化して残す', async () => {
    const results = await runScheduledCron(
      DVR_CRON,
      { dvrTargetsRaw: '[{"comp_id":"aaa"}]' },
      async () => {
        throw 'not an Error'
      },
      now,
    )
    expect(results).toEqual([
      { kind: 'dvr', target: 'aaa', ok: false, detail: 'not an Error' },
      VEHICLE_STATE_SKIP,
      PRINT_DOCS_SKIP,
    ])
  })
})

/**
 * 車輌動態 (`dtako_logs`) 取り込みの dispatch (Refs #1098)。
 *
 * DVR と**同じ 1 本の cron (10 分おき) に相乗り**している。ここで測るのは
 * 「相乗りしても 2 つが独立に評価される」ことで、**それが壊れると画面が止まったまま
 * 「skip」とだけログに出る** — いま直そうとしている故障と同じ形になる。
 */
describe('runScheduledCron — 車輌動態 (DVR と同じ cron に相乗り)', () => {
  const now = new Date('2026-09-03T10:00:00Z')

  it('★ VEHICLE_STATE_CRON は DVR_CRON と同じ 1 本 (別トリガーを増やさない)', () => {
    // 同じ値であること自体が設計 (theearth へのログインを 2 倍にしないため)。
    // 片方だけ変えたらここで落ちる — そのときは runScheduledCron の branch を割ること。
    expect(VEHICLE_STATE_CRON).toBe(DVR_CRON)
  })

  it('★ VEHICLE_STATE_TARGETS 未設定は skip — DTAKO_ACCOUNTS 全件に倒さない', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      VEHICLE_STATE_CRON,
      // DTAKO_ACCOUNTS が 2 社ぶん設定されていても 1 件も dispatch しない
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON },
      okDoCall(calls),
      now,
    )
    expect(calls).toEqual([])
    expect(results).toContainEqual(VEHICLE_STATE_SKIP)
  })

  it('名指しされた会社の scraper-comp DO の /cron/vehicle-state だけを叩く', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      VEHICLE_STATE_CRON,
      { dtakoAccountsRaw: DTAKO_ACCOUNTS_JSON, vehicleStateTargetsRaw: '[{"comp_id":"27324455"}]' },
      okDoCall(calls),
      now,
    )
    // DVR は未設定なので DO 呼び出しは車輌動態と印刷用 PDF の 2 本だけ (同じ DO)。
    expect(calls).toEqual([
      {
        doKey: 'scraper-comp-27324455',
        path: '/cron/vehicle-state',
        body: { comp_id: '27324455' },
      },
      {
        doKey: 'scraper-comp-27324455',
        path: '/cron/print-docs',
        body: { comp_id: '27324455' },
      },
    ])
    expect(results).toContainEqual({
      kind: 'vehicle-state',
      target: '27324455',
      ok: true,
      detail: 'HTTP 202: {"accepted":true}',
    })
  })

  it('★★ DVR_TARGETS が未設定でも車輌動態は走る (片方の設定漏れが人質にならない)', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      VEHICLE_STATE_CRON,
      { vehicleStateTargetsRaw: '[{"comp_id":"27324455"}]' },
      okDoCall(calls),
      now,
    )
    expect(calls.map((c) => c.path)).toEqual(['/cron/vehicle-state', '/cron/print-docs'])
    expect(results).toEqual([
      { kind: 'dvr', target: '*', ok: true, detail: 'DVR_TARGETS 未設定のため skip' },
      {
        kind: 'vehicle-state',
        target: '27324455',
        ok: true,
        detail: 'HTTP 202: {"accepted":true}',
      },
      {
        kind: 'print-docs',
        target: '27324455',
        ok: true,
        detail: 'HTTP 202: {"accepted":true}',
      },
    ])
  })

  it('★★ 逆向きも同じ — 車輌動態が未設定でも DVR は走る', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    await runScheduledCron(
      DVR_CRON,
      { dvrTargetsRaw: '[{"comp_id":"27324455"}]' },
      okDoCall(calls),
      now,
    )
    expect(calls.map((c) => c.path)).toEqual(['/cron/dvr'])
  })

  it('両方設定されていれば 3 本 (DVR・車輌動態・印刷用 PDF) とも同じ tick で dispatch される', async () => {
    const calls: Array<{ doKey: string; path: string; body: Record<string, string> }> = []
    const results = await runScheduledCron(
      DVR_CRON,
      {
        dvrTargetsRaw: '[{"comp_id":"27324455"}]',
        vehicleStateTargetsRaw: '[{"comp_id":"27324455"}]',
      },
      okDoCall(calls),
      now,
    )
    expect(calls.map((c) => c.path).sort()).toEqual(['/cron/dvr', '/cron/print-docs', '/cron/vehicle-state'])
    expect(results.map((r) => r.kind).sort()).toEqual(['dvr', 'print-docs', 'vehicle-state'])
    // 3 本とも同じ会社の同じ DO (= 同じキュー・同じ theearth ログイン)。
    expect(new Set(calls.map((c) => c.doKey))).toEqual(new Set(['scraper-comp-27324455']))
  })

  it('DO が非 2xx / 例外でも 1 社に閉じる', async () => {
    const results = await runScheduledCron(
      VEHICLE_STATE_CRON,
      { vehicleStateTargetsRaw: '[{"comp_id":"aaa"},{"comp_id":"bbb"}]' },
      async (doKey) => {
        if (doKey === 'scraper-comp-aaa') throw new Error('binding down')
        return { ok: false, status: 502, text: 'theearth 500' }
      },
      now,
    )
    expect(results.filter((r) => r.kind === 'vehicle-state')).toEqual([
      { kind: 'vehicle-state', target: 'aaa', ok: false, detail: 'binding down' },
      { kind: 'vehicle-state', target: 'bbb', ok: false, detail: 'HTTP 502: theearth 500' },
    ])
  })
})

describe('parseVehicleStateTargets / resolveVehicleStateTargetsRaw', () => {
  it('未設定は [] (= cron skip)、JSON 不正・非配列・comp_id 欠けは loud fail', () => {
    expect(parseVehicleStateTargets(undefined)).toEqual([])
    expect(parseVehicleStateTargets('')).toEqual([])
    expect(parseVehicleStateTargets('[{"comp_id":"27324455"}]')).toEqual([
      { comp_id: '27324455' },
    ])
    // ★ 設定名がそのまま文言に出ること — どの設定を投入すれば動き出すかが
    // ログだけで分かる必要がある (DVR_TARGETS と共通の helper に畳んである)。
    expect(() => parseVehicleStateTargets('{')).toThrow(
      /VEHICLE_STATE_TARGETS が JSON としてパースできません/,
    )
    expect(() => parseVehicleStateTargets('{"comp_id":"a"}')).toThrow(
      /VEHICLE_STATE_TARGETS は JSON 配列である必要があります/,
    )
    expect(() => parseVehicleStateTargets('[{"comp_id":"a"},{}]')).toThrow(
      /VEHICLE_STATE_TARGETS の 2 件目に comp_id がありません/,
    )
  })

  it('KV の vehicle_state_targets が正、無ければ plain 変数へ落ちる', async () => {
    const kv = {
      get: async (key: string) =>
        key === VEHICLE_STATE_TARGETS_KV_KEY ? '[{"comp_id":"kv"}]' : null,
    }
    expect(await resolveVehicleStateTargetsRaw(kv, '[{"comp_id":"plain"}]')).toBe(
      '[{"comp_id":"kv"}]',
    )
    expect(
      await resolveVehicleStateTargetsRaw({ get: async () => null }, '[{"comp_id":"plain"}]'),
    ).toBe('[{"comp_id":"plain"}]')
    expect(await resolveVehicleStateTargetsRaw(undefined, undefined)).toBe('')
  })
})
