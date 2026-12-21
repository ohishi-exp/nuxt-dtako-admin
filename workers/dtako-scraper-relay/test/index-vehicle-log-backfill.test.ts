import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// index.ts は DtakoScraperRelayDO を re-export しており、そちらが module scope で
// "cloudflare:workers" を import する。bare class で stub する (DO は instantiate しない)。
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }))

import worker, {
  handleVehicleLogBackfill,
  handleVehicleLogBackfillStatus,
  type RelayWorkerEnv,
} from '../src/index'

/**
 * `/kintai-relay/vehicle-log-backfill(-status)` (Refs ippoan/alc-app#1214) の関門と転送。
 * 認可・comp の引き方は `/kintai-relay/dtako-alc-upload-recent` と同じ (共通の前置き)。
 */

const SECRET = 'internal-shared-secret'
const TENANT = '11111111-1111-1111-1111-111111111111'
const OTHER_TENANT = '22222222-2222-2222-2222-222222222222'
const ACCOUNTS = JSON.stringify([
  { comp_id: '00000001', user_name: 'u1', user_pass: 'p1', tenant_id: TENANT },
  { comp_id: '00000002', user_name: 'u2', user_pass: 'p2', tenant_id: TENANT },
  { comp_id: '00000009', user_name: 'u9', user_pass: 'p9', tenant_id: OTHER_TENANT },
])

function fakeEnv(over: Record<string, unknown> = {}) {
  const doFetch =
    (over.doFetch as ReturnType<typeof vi.fn> | undefined) ??
    vi.fn(async () => new Response(JSON.stringify({ queued: true }), { status: 202 }))
  const idFromName = vi.fn((name: string) => name)
  const get = vi.fn((_id: string) => ({ fetch: doFetch }))
  const env = {
    RELAY: { idFromName, get },
    INTERNAL_SHARED_SECRET: SECRET,
    DTAKO_ACCOUNTS: ACCOUNTS,
    ...over,
  } as unknown as RelayWorkerEnv
  return { env, doFetch, get }
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request('https://relay.internal/kintai-relay/vehicle-log-backfill', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Alc-Proxy-Secret': SECRET, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function status(tenantId: string | null, headers: Record<string, string> = {}) {
  const q = tenantId === null ? '' : `?tenant_id=${encodeURIComponent(tenantId)}`
  return new Request(`https://relay.internal/kintai-relay/vehicle-log-backfill-status${q}`, {
    headers: { 'X-Alc-Proxy-Secret': SECRET, ...headers },
  })
}

const OK_BODY = { tenant_id: TENANT, read_date: '2026-12-21', vehicle_no: '3728' }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-21T01:00:00.000Z')) // JST 10:00
})
afterEach(() => {
  vi.useRealTimers()
})

describe('POST /kintai-relay/vehicle-log-backfill — 関門', () => {
  it('★ secret が違う → 401 / 未設定 → 503 (DO を叩かない)', async () => {
    const { env, doFetch } = fakeEnv()
    const res = await handleVehicleLogBackfill(post(OK_BODY, { 'X-Alc-Proxy-Secret': 'wrong' }), env)
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized' })
    const unset = fakeEnv({ INTERNAL_SHARED_SECRET: undefined })
    expect((await handleVehicleLogBackfill(post(OK_BODY), unset.env)).status).toBe(503)
    expect(doFetch).not.toHaveBeenCalled()
    expect(unset.doFetch).not.toHaveBeenCalled()
  })

  it('body が JSON でない → tenant_id が必要 (400)', async () => {
    const { env } = fakeEnv()
    const res = await handleVehicleLogBackfill(post('{'), env)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'tenant_id が必要です' })
  })

  it('★ tenant に comp が 0 件 → 404', async () => {
    const { env, doFetch } = fakeEnv()
    const res = await handleVehicleLogBackfill(post({ ...OK_BODY, tenant_id: 'no-such' }), env)
    expect(res.status).toBe(404)
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('★ read_date の形の不正・未来 → 400。JST の境界 (UTC 15:00 で翌日が今日になる)', async () => {
    const { env, doFetch } = fakeEnv()
    expect((await handleVehicleLogBackfill(post({ ...OK_BODY, read_date: '2026/12/21' }), env)).status).toBe(400)
    vi.setSystemTime(new Date('2026-12-21T14:59:59.000Z'))
    const future = await handleVehicleLogBackfill(post({ ...OK_BODY, read_date: '2026-12-22' }), env)
    expect(future.status).toBe(400)
    expect(await future.json()).toEqual({ error: 'read_date が JST の今日 (2026-12-21) より後です: "2026-12-22"' })
    expect(doFetch).not.toHaveBeenCalled()
    vi.setSystemTime(new Date('2026-12-21T15:00:00.000Z'))
    expect((await handleVehicleLogBackfill(post({ ...OK_BODY, read_date: '2026-12-22' }), env)).status).toBe(202)
  })

  it('★ vehicle_no が数字でない・7 桁・無い → 400 (DO を叩かない)', async () => {
    const { env, doFetch } = fakeEnv()
    for (const vehicle_no of ['堺3728', '1234567', undefined]) {
      const res = await handleVehicleLogBackfill(post({ ...OK_BODY, vehicle_no }), env)
      expect(res.status).toBe(400)
    }
    const res = await handleVehicleLogBackfill(post({ ...OK_BODY, vehicle_no: 'abc' }), env)
    expect(await res.json()).toEqual({ error: 'vehicle_no は車番の数字 (1〜6 桁) で指定してください: "abc"' })
    expect(doFetch).not.toHaveBeenCalled()
  })
})

describe('POST /kintai-relay/vehicle-log-backfill — 転送', () => {
  it('★ tenant の各 comp の DO へ {comp_id, read_date, vehicle_no (正規化済み)} だけを送り、202 {queued}', async () => {
    const { env, doFetch, get } = fakeEnv()
    const res = await worker.fetch(post({ ...OK_BODY, vehicle_no: '３７－２８', extra: 'x' }), env)
    expect(res.status).toBe(202)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({ queued: ['00000001', '00000002'] })
    expect(get.mock.calls.map((c) => c[0])).toEqual(['scraper-comp-00000001', 'scraper-comp-00000002'])
    expect(doFetch.mock.calls.map((c) => [c[0], c[1].method, JSON.parse(c[1].body)])).toEqual([
      ['https://relay.internal/cron/vehicle-log-backfill', 'POST', { comp_id: '00000001', read_date: '2026-12-21', vehicle_no: '3728' }],
      ['https://relay.internal/cron/vehicle-log-backfill', 'POST', { comp_id: '00000002', read_date: '2026-12-21', vehicle_no: '3728' }],
    ])
  })

  it('DO が 202 以外を返したら、その応答をそのまま返す', async () => {
    const doFetch = vi.fn(async () => new Response('{"error":"binding なし"}', { status: 503 }))
    const { env } = fakeEnv({ doFetch })
    const res = await handleVehicleLogBackfill(post(OK_BODY), env)
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('{"error":"binding なし"}')
    expect(doFetch).toHaveBeenCalledTimes(1)
  })
})

describe('GET /kintai-relay/vehicle-log-backfill-status', () => {
  const RUN = {
    comp_id: '00000001',
    read_date: '2026-12-21',
    vehicle_no: '3728',
    requested_at: '2026-12-21T01:00:00.000Z',
    started_at: '2026-12-21T01:00:01.000Z',
    finished_at: '2026-12-21T01:00:09.000Z',
    vehicle_cd: '13728',
    vehicle_name: '架空800か3728',
    points: 120,
    sent: 118,
  }
  const NEVER = {
    read_date: null,
    vehicle_no: null,
    requested_at: null,
    started_at: null,
    finished_at: null,
    vehicle_cd: null,
    vehicle_name: null,
    points: null,
    sent: null,
  }

  it('★ secret が違う → 401、tenant_id が無い → 400、comp 0 件 → 404', async () => {
    const { env, doFetch } = fakeEnv()
    expect((await handleVehicleLogBackfillStatus(status(TENANT, { 'X-Alc-Proxy-Secret': 'x' }), env)).status).toBe(401)
    expect((await handleVehicleLogBackfillStatus(status(null), env)).status).toBe(400)
    expect((await handleVehicleLogBackfillStatus(status('no-such'), env)).status).toBe(404)
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('★ tenant の comp を全部返す。未実行は comp_id 以外 null、読めない DO は null + error', async () => {
    const doFetch = vi.fn(async (url: string) => {
      expect(url).toBe('https://relay.internal/cron/vehicle-log-backfill/last')
      const n = doFetch.mock.calls.length
      if (n === 1) return new Response(JSON.stringify({ last: RUN }), { status: 200 })
      if (n === 2) return new Response(JSON.stringify({ last: null }), { status: 200 })
      return new Response('boom', { status: 500 })
    })
    const accounts = JSON.stringify([
      ...JSON.parse(ACCOUNTS),
      { comp_id: '00000003', user_name: 'u3', user_pass: 'p3', tenant_id: TENANT },
    ])
    const { env } = fakeEnv({ doFetch, DTAKO_ACCOUNTS: accounts })
    const res = await worker.fetch(status(TENANT), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      results: [
        RUN,
        { comp_id: '00000002', ...NEVER },
        { comp_id: '00000003', ...NEVER, error: 'HTTP 500: boom' },
      ],
    })
  })
})
