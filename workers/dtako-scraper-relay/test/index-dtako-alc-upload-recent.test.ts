import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// index.ts は DtakoScraperRelayDO を re-export しており、そちらが module scope で
// "cloudflare:workers" を import する。bare class で stub する (DO は instantiate しない)。
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }))

import worker, {
  handleDtakoAlcUploadRecent,
  handleDtakoAlcUploadRecentStatus,
  type RelayWorkerEnv,
} from '../src/index'

/**
 * `/kintai-relay/dtako-alc-upload-recent(-status)` (Refs ippoan/alc-app#1214) の関門と転送。
 * 認可は `X-Alc-Proxy-Secret` だけ (tenant_id は選択子)、comp は DTAKO_ACCOUNTS の逆引き。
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
  return new Request('https://relay.internal/kintai-relay/dtako-alc-upload-recent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Alc-Proxy-Secret': SECRET, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function status(tenantId: string | null, headers: Record<string, string> = {}) {
  const q = tenantId === null ? '' : `?tenant_id=${encodeURIComponent(tenantId)}`
  return new Request(`https://relay.internal/kintai-relay/dtako-alc-upload-recent-status${q}`, {
    headers: { 'X-Alc-Proxy-Secret': SECRET, ...headers },
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-21T01:00:00.000Z')) // JST 10:00
})
afterEach(() => {
  vi.useRealTimers()
})

describe('POST /kintai-relay/dtako-alc-upload-recent — 関門', () => {
  it('★ secret が無い・違う → 401 (DO を叩かない)', async () => {
    const { env, doFetch } = fakeEnv()
    for (const req of [
      post({ tenant_id: TENANT, read_date: '2026-12-21' }, { 'X-Alc-Proxy-Secret': 'wrong' }),
      new Request('https://relay.internal/kintai-relay/dtako-alc-upload-recent', {
        method: 'POST',
        body: JSON.stringify({ tenant_id: TENANT, read_date: '2026-12-21' }),
      }),
    ]) {
      const res = await handleDtakoAlcUploadRecent(req, env)
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'Unauthorized' })
    }
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('INTERNAL_SHARED_SECRET 未設定 → 503', async () => {
    const { env, doFetch } = fakeEnv({ INTERNAL_SHARED_SECRET: undefined })
    expect((await handleDtakoAlcUploadRecent(post({ tenant_id: TENANT, read_date: '2026-12-21' }), env)).status).toBe(503)
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('body が JSON でない・tenant_id が無い → 400', async () => {
    const { env, doFetch } = fakeEnv()
    const res = await handleDtakoAlcUploadRecent(post('{'), env)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'tenant_id が必要です' })
    expect((await handleDtakoAlcUploadRecent(post({ read_date: '2026-12-21' }), env)).status).toBe(400)
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('★ tenant に comp が 0 件 → 404 (名指し)', async () => {
    const { env, doFetch } = fakeEnv()
    const res = await handleDtakoAlcUploadRecent(post({ tenant_id: 'no-such', read_date: '2026-12-21' }), env)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'tenant_id=no-such に対応する theearth アカウントがありません' })
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('DTAKO_ACCOUNTS が壊れていれば 503 (404 と同じ顔にしない)', async () => {
    const { env } = fakeEnv({ DTAKO_ACCOUNTS: '{not json' })
    expect((await handleDtakoAlcUploadRecent(post({ tenant_id: TENANT, read_date: '2026-12-21' }), env)).status).toBe(503)
  })

  it('★ read_date の形の不正・未来 (JST の明日) → 400 で、DO を叩かない', async () => {
    const { env, doFetch } = fakeEnv()
    const bad = await handleDtakoAlcUploadRecent(post({ tenant_id: TENANT, read_date: '12/21' }), env)
    expect(bad.status).toBe(400)
    const future = await handleDtakoAlcUploadRecent(post({ tenant_id: TENANT, read_date: '2026-12-22' }), env)
    expect(future.status).toBe(400)
    expect(await future.json()).toEqual({ error: 'read_date が JST の今日 (2026-12-21) より後です: "2026-12-22"' })
    expect(doFetch).not.toHaveBeenCalled()
  })
})

describe('POST /kintai-relay/dtako-alc-upload-recent — 転送', () => {
  it('★ tenant の各 comp の DO へ {comp_id, read_date} だけを送り、202 {queued: [comp_id…]}', async () => {
    const { env, doFetch, get } = fakeEnv()
    const res = await worker.fetch(post({ tenant_id: TENANT, read_date: '2026-12-20', extra: 'x' }), env)
    expect(res.status).toBe(202)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({ queued: ['00000001', '00000002'] })
    expect(get.mock.calls.map((c) => c[0])).toEqual(['scraper-comp-00000001', 'scraper-comp-00000002'])
    expect(doFetch.mock.calls.map((c) => [c[0], c[1].method, JSON.parse(c[1].body)])).toEqual([
      ['https://relay.internal/cron/dtako/alc-upload-recent', 'POST', { comp_id: '00000001', read_date: '2026-12-20' }],
      ['https://relay.internal/cron/dtako/alc-upload-recent', 'POST', { comp_id: '00000002', read_date: '2026-12-20' }],
    ])
  })

  it('DO が 202 以外を返したら、その応答をそのまま返す', async () => {
    const doFetch = vi.fn(async () => new Response('{"error":"INTERNAL_SHARED_SECRET 未設定"}', { status: 503 }))
    const { env } = fakeEnv({ doFetch })
    const res = await handleDtakoAlcUploadRecent(post({ tenant_id: TENANT, read_date: '2026-12-21' }), env)
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('{"error":"INTERNAL_SHARED_SECRET 未設定"}')
    expect(doFetch).toHaveBeenCalledTimes(1)
  })
})

describe('GET /kintai-relay/dtako-alc-upload-recent-status', () => {
  const RUN = {
    comp_id: '00000001',
    read_date: '2026-12-20',
    requested_at: '2026-12-21T01:00:00.000Z',
    started_at: '2026-12-21T01:00:01.000Z',
    finished_at: '2026-12-21T01:00:09.000Z',
    listed: 3,
    skipped: 1,
    uploaded: 2,
    failed: 0,
  }
  const NEVER = {
    read_date: null,
    requested_at: null,
    started_at: null,
    finished_at: null,
    listed: null,
    skipped: null,
    uploaded: null,
    failed: null,
  }

  it('★ secret が違う → 401、tenant_id が無い → 400、comp 0 件 → 404', async () => {
    const { env, doFetch } = fakeEnv()
    expect((await handleDtakoAlcUploadRecentStatus(status(TENANT, { 'X-Alc-Proxy-Secret': 'x' }), env)).status).toBe(401)
    expect((await handleDtakoAlcUploadRecentStatus(status(null), env)).status).toBe(400)
    expect((await handleDtakoAlcUploadRecentStatus(status('no-such'), env)).status).toBe(404)
    expect(doFetch).not.toHaveBeenCalled()
  })

  it('★ tenant の comp を全部返す。未実行は comp_id 以外 null、読めない DO は null + error', async () => {
    const doFetch = vi.fn(async (url: string) => {
      expect(url).toBe('https://relay.internal/cron/dtako/alc-upload-recent/last')
      const n = doFetch.mock.calls.length
      if (n === 1) return new Response(JSON.stringify({ last: RUN }), { status: 200 })
      if (n === 2) return new Response(JSON.stringify({ last: null }), { status: 200 })
      if (n === 3) return new Response('boom', { status: 500 })
      throw 'unreachable'
    })
    const accounts = JSON.stringify([
      ...JSON.parse(ACCOUNTS),
      { comp_id: '00000003', user_name: 'u3', user_pass: 'p3', tenant_id: TENANT },
      { comp_id: '00000004', user_name: 'u4', user_pass: 'p4', tenant_id: TENANT },
    ])
    const { env } = fakeEnv({ doFetch, DTAKO_ACCOUNTS: accounts })
    const res = await worker.fetch(status(TENANT), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      results: [
        RUN,
        { comp_id: '00000002', ...NEVER },
        { comp_id: '00000003', ...NEVER, error: 'HTTP 500: boom' },
        { comp_id: '00000004', ...NEVER, error: 'unreachable' },
      ],
    })
  })

  it('DO の fetch が Error を投げたらその文面', async () => {
    const doFetch = vi.fn(async () => {
      throw new Error('do down')
    })
    const { env } = fakeEnv({ doFetch, DTAKO_ACCOUNTS: JSON.stringify([JSON.parse(ACCOUNTS)[0]]) })
    const res = await handleDtakoAlcUploadRecentStatus(status(TENANT), env)
    expect(await res.json()).toEqual({ results: [{ comp_id: '00000001', ...NEVER, error: 'do down' }] })
  })
})
