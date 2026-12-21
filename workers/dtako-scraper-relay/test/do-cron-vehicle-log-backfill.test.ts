import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// do-cron-alc-upload-recent.test.ts と同じ手 (DurableObject を素のクラスに差し替える)。
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

// theearth の 2 本 (現在地一覧・動態履歴) は theearth-venus-client.test.ts が測る。ここは DO の配線だけ。
const venus = vi.hoisted(() => ({ getVehicleStatesRaw: vi.fn(), getVehicleLogTrackRaw: vi.fn() }))
vi.mock('../src/theearth-venus-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/theearth-venus-client')>()),
  ...venus,
}))

import type { AlcTenantDataInput } from '../src/alc-tenant-rpc'
import { DtakoScraperRelayDO } from '../src/dtako-scraper-relay-do'
import type { VehicleLogPointRaw } from '../src/theearth-venus-client'
import type { VehicleLogBackfillLastRun } from '../src/vehicle-log-backfill'

/**
 * 1 台の 1 日分の動態を取り直す口 (`/cron/vehicle-log-backfill`、Refs ippoan/alc-app#1214) の
 * **配線**の対照。車の特定・送る行は `vehicle-log-backfill.test.ts` が測る。ここで測るのは DO にしか無いもの:
 *
 * 1. キューに積んで**送り終わりを待たずに** 202 `{queued: true}` を返す
 * 2. 現在地一覧は全事業所 ("00000000")、履歴は read_date の 1 日 (YYYY/MM/DD を開始・終了とも)
 * 3. 送り先は auth-worker の RPC で、tenant は DTAKO_ACCOUNTS の値、`?on_conflict=skip` 付き
 * 4. 直近の結末 (last-run) が 積んだ → 始まった → 終わった で上書きされる
 */

;(globalThis as unknown as { WebSocketRequestResponsePair: unknown }).WebSocketRequestResponsePair =
  class {
    constructor(_req: string, _res: string) {}
  }

const COMP_ID = '27324455'
const TENANT = 'tenant-of-27324455'
const ACCOUNTS = [{ comp_id: COMP_ID, tenant_id: TENANT, user_name: 'u', user_pass: 'p' }]
// 2026-12-21 10:00 JST
const NOW = new Date('2026-12-21T01:00:00.000Z')

const VEHICLES = [
  { __type: 'VehicleSetStateData:#Venus', VehicleCD: 1234, VehicleName: '堺100か1234', BranchCD: 3, BranchName: '架空営業所' },
  { __type: 'VehicleSetStateData:#Venus', VehicleCD: 11234, VehicleName: '佐賀800か1234', BranchCD: 4, BranchName: '架空支店' },
]

function point(dataDatetime: string): VehicleLogPointRaw {
  return {
    rawLatitude: 34184639,
    rawLongitude: 132167870,
    dataDatetime,
    comuDatetime: null,
    latitude: 34.3,
    longitude: 132.2,
    speed: 40,
    revo: 1000,
    state: null,
    roadType: null,
    address: null,
    driverName: '(1078)運転　太郎',
    dataType: null,
  }
}

/** theearth のログイン (login() の GET → POST)。回数を数える。 */
function stubLogin(): { logins: () => number } {
  let gets = 0
  vi.stubGlobal('fetch', async () => {
    gets++
    return new Response(
      gets % 2 === 1
        ? `<html><body><form><input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="VS" /><input name="txtPass" type="password" id="txtPass" /></form></body></html>`
        : `<html><body><div id="menu">メニュー</div></body></html>`,
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    )
  })
  return { logins: () => gets / 2 }
}

function makeDO(opts: { rpc?: boolean; failPutKey?: string } = {}) {
  const sent: AlcTenantDataInput[] = []
  const env = {
    DTAKO_CONFIG_KV: {
      get: async (key: string) => (key === 'dtako_accounts' ? JSON.stringify(ACCOUNTS) : null),
    },
    AUTH_WORKER_RPC:
      opts.rpc === false
        ? undefined
        : {
            forwardAlcTenantData: async (input: AlcTenantDataInput) => {
              sent.push(input)
              const n = JSON.parse(input.body as string).length
              return { status: 200, body: JSON.stringify({ success: true, records_added: n, total_records: n }), contentType: 'application/json' }
            },
          },
  }
  const stored = new Map<string, unknown>()
  const lastRunHistory: VehicleLogBackfillLastRun[] = []
  const pending: Promise<unknown>[] = []
  const ctx = {
    setWebSocketAutoResponse: () => {},
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p)
    },
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => {
        if (key === opts.failPutKey && stored.has(key)) throw new Error('storage put failed')
        if (key === 'vehicle_log_backfill_last_run') lastRunHistory.push(value as VehicleLogBackfillLastRun)
        stored.set(key, value)
      },
      delete: async () => {},
    },
  }
  const relay = new DtakoScraperRelayDO(ctx as never, env as never)
  return { relay, stored, sent, lastRunHistory, settle: () => Promise.all(pending.splice(0)) }
}

function handle(relay: DtakoScraperRelayDO, request: Request): Promise<Response> {
  return (relay as unknown as { fetch(r: Request): Promise<Response> }).fetch(request)
}

function cron(body: unknown): Request {
  return new Request('https://relay.internal/cron/vehicle-log-backfill', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function last(relay: DtakoScraperRelayDO): Promise<VehicleLogBackfillLastRun | null> {
  const res = await handle(relay, new Request('https://relay.internal/cron/vehicle-log-backfill/last'))
  return ((await res.json()) as { last: VehicleLogBackfillLastRun | null }).last
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  venus.getVehicleStatesRaw.mockReset().mockResolvedValue(VEHICLES)
  venus.getVehicleLogTrackRaw.mockReset().mockResolvedValue([point('12/20 07:20'), point('12/20 07:30')])
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('/cron/vehicle-log-backfill — 受け付けない', () => {
  it('body が JSON でない・comp_id が無い → 400', async () => {
    const { relay } = makeDO()
    expect((await handle(relay, cron('{'))).status).toBe(400)
    const res = await handle(relay, cron({ read_date: '2026-12-21', vehicle_no: '1234' }))
    expect(await res.json()).toEqual({ error: 'comp_id が必要です' })
  })

  it('★ read_date の未来・vehicle_no の不正 → 400 で、何も積まない', async () => {
    const { logins } = stubLogin()
    const { relay, stored } = makeDO()
    const future = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-22', vehicle_no: '1234' }))
    expect(future.status).toBe(400)
    const badNo = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21', vehicle_no: '12a' }))
    expect(badNo.status).toBe(400)
    expect(await badNo.json()).toEqual({ error: 'vehicle_no は車番の数字 (1〜6 桁) で指定してください: "12a"' })
    expect(stored.size).toBe(0)
    expect(logins()).toBe(0)
  })

  it('DTAKO_ACCOUNTS に無い comp → 500 / AUTH_WORKER_RPC 未設定 → 503 (積まない)', async () => {
    expect((await handle(makeDO().relay, cron({ comp_id: '00000001', read_date: '2026-12-21', vehicle_no: '1' }))).status).toBe(500)
    const { relay, stored } = makeDO({ rpc: false })
    const res = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21', vehicle_no: '1' }))
    expect(res.status).toBe(503)
    expect(stored.size).toBe(0)
  })

  it('一度も実行していなければ last は null', async () => {
    expect(await last(makeDO().relay)).toBeNull()
  })
})

describe('/cron/vehicle-log-backfill — 積んで送る', () => {
  it('★ 送り終わりを待たずに 202 {queued: true} を返し、積んだ状態が last に見える', async () => {
    stubLogin()
    let release!: (rows: unknown) => void
    venus.getVehicleStatesRaw.mockReturnValue(new Promise((r) => (release = r)))
    const { relay, sent, settle } = makeDO()

    const res = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-20', vehicle_no: '1234' }))
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ queued: true })
    expect(sent).toEqual([])
    expect(await last(relay)).toMatchObject({ comp_id: COMP_ID, read_date: '2026-12-20', vehicle_no: '1234', finished_at: null })

    release(VEHICLES)
    await settle()
    expect(sent).toHaveLength(1)
    expect((await last(relay))?.finished_at).toBe(NOW.toISOString())
  })

  it('★ 全事業所の一覧で車を特定し、read_date の 1 日の履歴を DTAKO_ACCOUNTS の tenant へ ?on_conflict=skip で送る。last-run 3 段', async () => {
    const { logins } = stubLogin()
    const { relay, sent, lastRunHistory, settle } = makeDO()
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-20', vehicle_no: '11234' }))
    await settle()

    expect(venus.getVehicleStatesRaw.mock.calls[0][1]).toBe('00000000')
    expect(venus.getVehicleLogTrackRaw.mock.calls[0].slice(1)).toEqual(['11234', '2026/12/20', '2026/12/20'])
    expect(logins()).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ tenantId: TENANT, path: '/api/dtako-logs/bulk', search: '?on_conflict=skip', method: 'POST' })
    expect(JSON.parse(sent[0].body as string).map((r: Record<string, unknown>) => [r.VehicleCD, r.BranchCD, r.DataDateTime, r.GPSLatitude, r.DriverName])).toEqual([
      [11234, 4, '2026-12-20T07:20:00+09:00', 34184639, '(1078)運転　太郎'],
      [11234, 4, '2026-12-20T07:30:00+09:00', 34184639, '(1078)運転　太郎'],
    ])

    const queued = {
      comp_id: COMP_ID,
      read_date: '2026-12-20',
      vehicle_no: '11234',
      requested_at: NOW.toISOString(),
      started_at: null,
      finished_at: null,
      vehicle_cd: null,
      vehicle_name: null,
      points: null,
      sent: 0,
    }
    expect(lastRunHistory).toEqual([
      queued,
      { ...queued, started_at: NOW.toISOString() },
      {
        ...queued,
        started_at: NOW.toISOString(),
        finished_at: NOW.toISOString(),
        vehicle_cd: '11234',
        vehicle_name: '佐賀800か1234',
        points: 2,
        sent: 2,
      },
    ])
    expect(await last(relay)).toEqual(lastRunHistory[2])
  })

  it('★ 車が居なければ履歴も送信もせず、last に vehicle_not_found を残す', async () => {
    stubLogin()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { relay, sent, settle } = makeDO()
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21', vehicle_no: '9999' }))
    await settle()
    expect(venus.getVehicleLogTrackRaw).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(await last(relay)).toMatchObject({ finished_at: NOW.toISOString(), vehicle_cd: null, points: null, sent: 0, error: 'vehicle_not_found' })
    expect(errors.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"vehicle_log_backfill":"failed"'))).toBe(true)
  })

  it('積んだ処理が投げても waitUntil の外へ漏らさず console.error に残す', async () => {
    stubLogin()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    // 積んだ時の put は通し、始まりの put で投げる。
    const { relay, settle } = makeDO({ failPutKey: 'vehicle_log_backfill_last_run' })
    const res = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21', vehicle_no: '1234' }))
    expect(res.status).toBe(202)
    await expect(settle()).resolves.toBeDefined()
    expect(errors.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"vehicle_log_backfill":"unexpected_error"'))).toBe(true)
  })
})
