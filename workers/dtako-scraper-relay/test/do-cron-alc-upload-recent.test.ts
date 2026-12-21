import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// do-cron-print-docs.test.ts と同じ手 (DurableObject を素のクラスに差し替える)。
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

// theearth の一覧は daily-report-preview.test.ts が測る。ここは DO の配線だけ。
const preview = vi.hoisted(() => ({ fetchReadOperations: vi.fn() }))
vi.mock('../src/daily-report-preview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/daily-report-preview')>()),
  ...preview,
}))

import type { AlcUploadRecentLastRun } from '../src/alc-upload-recent'
import type { DtakoAlcUploadItem } from '../src/cron-batch'
import { DtakoScraperRelayDO } from '../src/dtako-scraper-relay-do'

/**
 * 読取日 1 日ぶんを今すぐ取り込む口 (`/cron/dtako/alc-upload-recent`、Refs ippoan/alc-app#1214) の
 * **配線**の対照。どれを取るか・数え方は `alc-upload-recent.test.ts` が測る。ここで測るのは DO にしか無いもの:
 *
 * 1. キューに積んで**取り込みの終わりを待たずに** 202 `{queued: true}` を返す
 * 2. 指定した読取日がそのまま theearth の条件 (読取日・退社日時の窓の両方) に入る
 * 3. 覚えが DO storage に残り、次の回は取り込めた運行を飛ばす。失敗した運行は次の回に取り直す
 * 4. 直近の結末 (last-run) が 積んだ → 始まった → 終わった で上書きされる
 * 5. 取り込みは既存のバッチ (`runDtakoAlcUploadBatchBody`) を 20 件ずつ呼ぶ
 */

;(globalThis as unknown as { WebSocketRequestResponsePair: unknown }).WebSocketRequestResponsePair =
  class {
    constructor(_req: string, _res: string) {}
  }

const COMP_ID = '27324455'
const ACCOUNTS = [{ comp_id: COMP_ID, tenant_id: 'tenant-of-27324455', user_name: 'u', user_pass: 'p' }]
// 2026-12-21 10:00 JST
const NOW = new Date('2026-12-21T01:00:00.000Z')

function op(n: number) {
  return { operationNo: `26122106123400000${String(n).padStart(5, '0')}`, startDateTime: '2026/12/21 6:12:34' }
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

type BatchOutcome = { ok: boolean; error?: string }

function makeDO(opts: { secret?: string | undefined; failPutKey?: string } = {}) {
  const env = {
    DTAKO_CONFIG_KV: {
      get: async (key: string) => (key === 'dtako_accounts' ? JSON.stringify(ACCOUNTS) : null),
    },
    INTERNAL_SHARED_SECRET: 'secret' in opts ? opts.secret : 's3cret',
  }
  const stored = new Map<string, unknown>()
  const lastRunHistory: AlcUploadRecentLastRun[] = []
  const pending: Promise<unknown>[] = []
  const ctx = {
    setWebSocketAutoResponse: () => {},
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p)
    },
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => {
        if (key === opts.failPutKey) throw new Error('storage put failed')
        if (key === 'alc_upload_recent_last_run') lastRunHistory.push(value as AlcUploadRecentLastRun)
        stored.set(key, value)
      },
      delete: async () => {},
    },
  }
  const relay = new DtakoScraperRelayDO(ctx as never, env as never)
  const batches: DtakoAlcUploadItem[][] = []
  let decide: (item: DtakoAlcUploadItem) => BatchOutcome = () => ({ ok: true })
  const batchSpy = vi
    .spyOn(relay as unknown as { runDtakoAlcUploadBatchBody: (...a: unknown[]) => Promise<unknown> }, 'runDtakoAlcUploadBatchBody')
    .mockImplementation(async (...args: unknown[]) => {
      const items = args[1] as DtakoAlcUploadItem[]
      batches.push(items)
      return { results: items.map((i) => decide(i)) }
    })
  return {
    relay,
    stored,
    lastRunHistory,
    batches,
    batchSpy,
    setDecide: (f: typeof decide) => {
      decide = f
    },
    settle: () => Promise.all(pending.splice(0)),
  }
}

function handle(relay: DtakoScraperRelayDO, request: Request): Promise<Response> {
  return (relay as unknown as { fetch(r: Request): Promise<Response> }).fetch(request)
}

function cron(body: unknown): Request {
  return new Request('https://relay.internal/cron/dtako/alc-upload-recent', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function last(relay: DtakoScraperRelayDO): Promise<AlcUploadRecentLastRun | null> {
  const res = await handle(relay, new Request('https://relay.internal/cron/dtako/alc-upload-recent/last'))
  return ((await res.json()) as { last: AlcUploadRecentLastRun | null }).last
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  preview.fetchReadOperations.mockReset().mockResolvedValue([op(1), op(2)])
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('/cron/dtako/alc-upload-recent — 受け付けない', () => {
  it('body が JSON でない・comp_id が無い → 400', async () => {
    const { relay } = makeDO()
    expect((await handle(relay, cron('{'))).status).toBe(400)
    const res = await handle(relay, cron({ read_date: '2026-12-21' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'comp_id が必要です' })
  })

  it('★ read_date の形の不正・未来 (JST の明日) → 400 で、何も積まない', async () => {
    const { logins } = stubLogin()
    const { relay, stored } = makeDO()
    const bad = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026/12/21' }))
    expect(bad.status).toBe(400)
    const future = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-22' }))
    expect(future.status).toBe(400)
    expect(await future.json()).toEqual({ error: 'read_date が JST の今日 (2026-12-21) より後です: "2026-12-22"' })
    expect(stored.size).toBe(0)
    expect(logins()).toBe(0)
  })

  it('★ JST の境界: UTC 14:59 では JST の翌日は未来、UTC 15:00 で今日になる', async () => {
    stubLogin()
    const { relay, settle } = makeDO()
    vi.setSystemTime(new Date('2026-12-21T14:59:59.000Z'))
    expect((await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-22' }))).status).toBe(400)
    vi.setSystemTime(new Date('2026-12-21T15:00:00.000Z'))
    expect((await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-22' }))).status).toBe(202)
    await settle()
    const [, readDate] = preview.fetchReadOperations.mock.calls[0]
    expect(readDate).toEqual({ from: '2026/12/22 00:00', to: '2026/12/22 23:59' })
  })

  it('DTAKO_ACCOUNTS に無い comp → 500 / INTERNAL_SHARED_SECRET 未設定 → 503', async () => {
    expect((await handle(makeDO().relay, cron({ comp_id: '00000001', read_date: '2026-12-21' }))).status).toBe(500)
    const res = await handle(makeDO({ secret: undefined }).relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21' }))
    expect(res.status).toBe(503)
  })

  it('一度も実行していなければ last は null', async () => {
    expect(await last(makeDO().relay)).toBeNull()
  })
})

describe('/cron/dtako/alc-upload-recent — 積んで取り込む', () => {
  it('★ 取り込みの終わりを待たずに 202 {queued: true} を返し、積んだ状態が last に見える', async () => {
    stubLogin()
    let release!: (rows: unknown) => void
    preview.fetchReadOperations.mockReturnValue(new Promise((r) => (release = r)))
    const { relay, batches, settle } = makeDO()

    const res = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-20' }))
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ queued: true })
    expect(batches).toEqual([]) // まだ取り込んでいない
    expect(await last(relay)).toMatchObject({
      comp_id: COMP_ID,
      read_date: '2026-12-20',
      requested_at: NOW.toISOString(),
      finished_at: null,
    })

    release([op(1)])
    await settle()
    expect(batches).toHaveLength(1)
    expect((await last(relay))?.finished_at).toBe(NOW.toISOString())
  })

  it('★ 指定日がそのまま theearth の条件 (読取日・窓とも) に入り、ope_no/start_ope で取り込む。結末の値', async () => {
    const { logins } = stubLogin()
    const { relay, batches, lastRunHistory, settle } = makeDO()
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-20' }))
    await settle()

    const [, readDate, window] = preview.fetchReadOperations.mock.calls[0]
    expect(readDate).toEqual({ from: '2026/12/20 00:00', to: '2026/12/20 23:59' })
    expect(window).toEqual(readDate)
    expect(batches).toEqual([
      [
        { opeNo: op(1).operationNo, startOpe: '2026/12/21 6:12:34' },
        { opeNo: op(2).operationNo, startOpe: '2026/12/21 6:12:34' },
      ],
    ])
    expect(logins()).toBe(1)

    const queued = {
      comp_id: COMP_ID,
      read_date: '2026-12-20',
      requested_at: NOW.toISOString(),
      started_at: null,
      finished_at: null,
      listed: null,
      skipped: null,
      uploaded: 0,
      failed: 0,
    }
    // 積んだ → 始まった → 終わった の 3 回上書き
    expect(lastRunHistory).toEqual([
      queued,
      { ...queued, started_at: NOW.toISOString() },
      {
        ...queued,
        started_at: NOW.toISOString(),
        finished_at: NOW.toISOString(),
        listed: 2,
        skipped: 0,
        uploaded: 2,
        failed: 0,
      },
    ])
    expect(await last(relay)).toEqual(lastRunHistory[2])
  })

  it('★ 2 回目は取り込めた運行を飛ばし、失敗した運行だけ取り直す', async () => {
    stubLogin()
    const { relay, batches, setDecide, settle } = makeDO()
    setDecide((item) => (item.opeNo === op(2).operationNo ? { ok: false, error: 'zip 取得失敗' } : { ok: true }))
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21' }))
    await settle()
    expect(await last(relay)).toMatchObject({
      listed: 2,
      skipped: 0,
      uploaded: 1,
      failed: 1,
      error: '取り込めませんでした (2 件目): zip 取得失敗',
    })

    setDecide(() => ({ ok: true }))
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21' }))
    await settle()
    expect(batches[1]).toEqual([{ opeNo: op(2).operationNo, startOpe: op(2).startDateTime }])
    const after = await last(relay)
    expect(after).toMatchObject({ listed: 2, skipped: 1, uploaded: 1, failed: 0 })
    expect(after).not.toHaveProperty('error')

    // 3 回目は全部飛ばす (取り込みを呼ばない)
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21' }))
    await settle()
    expect(batches).toHaveLength(2)
    expect(await last(relay)).toMatchObject({ listed: 2, skipped: 2, uploaded: 0, failed: 0 })
  })

  it('★ 45 件は既存のバッチを 20 / 20 / 5 で呼ぶ', async () => {
    stubLogin()
    preview.fetchReadOperations.mockResolvedValue(Array.from({ length: 45 }, (_, i) => op(i)))
    const { relay, batches, settle } = makeDO()
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21' }))
    await settle()
    expect(batches.map((b) => b.length)).toEqual([20, 20, 5])
    expect(await last(relay)).toMatchObject({ listed: 45, uploaded: 45, failed: 0 })
  })

  it('一覧が取れなければ取り込まず、finished_at と error を残す', async () => {
    stubLogin()
    preview.fetchReadOperations.mockRejectedValue(new Error('timeout'))
    const { relay, batches, settle } = makeDO()
    await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21' }))
    await settle()
    expect(batches).toEqual([])
    expect(await last(relay)).toMatchObject({
      finished_at: NOW.toISOString(),
      listed: null,
      error: '運行一覧 (F-DES1010) を取れませんでした: timeout',
    })
  })

  it('積んだ処理が投げても waitUntil の外へ漏らさず console.error に残す', async () => {
    stubLogin()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { relay, settle } = makeDO({ failPutKey: 'alc_upload_recent_done' })
    const res = await handle(relay, cron({ comp_id: COMP_ID, read_date: '2026-12-21' }))
    expect(res.status).toBe(202)
    await expect(settle()).resolves.toBeDefined()
    expect(errors.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"dtako_alc_upload_recent":"unexpected_error"'))).toBe(true)
  })
})
