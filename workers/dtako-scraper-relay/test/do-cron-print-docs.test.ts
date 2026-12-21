import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// do-cron-vehicle-state.test.ts と同じ手 (DurableObject を素のクラスに差し替える)。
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

// theearth の帳票クライアントは daily-report-preview.test.ts が測る。ここは DO の配線だけ。
const preview = vi.hoisted(() => ({
  fetchReadOperations: vi.fn(),
  fetchDailyReportPdf: vi.fn(),
  fetchEtcUsageReportPdf: vi.fn(),
}))
vi.mock('../src/daily-report-preview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/daily-report-preview')>()),
  ...preview,
}))
const reportClient = vi.hoisted(() => ({ harvestEtcUsageReport: vi.fn() }))
vi.mock('../src/theearth-report-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/theearth-report-client')>()),
  ...reportClient,
}))

import type { AlcTenantDataInput, AlcTenantDataResult } from '../src/alc-tenant-rpc'
import { DtakoScraperRelayDO } from '../src/dtako-scraper-relay-do'
import type { PrintDocsCronLastRun } from '../src/print-docs'

/**
 * 印刷用 PDF (`/cron/print-docs`、Refs ippoan/alc-app#1191) の**配線**の対照。
 * どれを送るか・body の形は `print-docs.test.ts` が測る。ここで測るのは DO にしか無いもの:
 *
 * 1. `AUTH_WORKER_RPC` が無ければ theearth に触らず 503 (fail-closed)
 * 2. **書き先 tenant が `DTAKO_ACCOUNTS` 由来** (body の tenant_id は読まない)
 * 3. 覚え・直近の結末が DO storage に残り、次の回は送った分を取りに行かない
 * 4. 日報と ETC と 2 つの一覧が **1 回のログイン**を使い回す (theearth は同時ログインを許さない)
 * 6. ETC 明細の一覧 (F-NRS1030) に無い運行は ETC を取りに行かない
 * 5. 送信失敗の回は `last_success_at` を前回のまま持ち回る
 */

;(globalThis as unknown as { WebSocketRequestResponsePair: unknown }).WebSocketRequestResponsePair =
  class {
    constructor(_req: string, _res: string) {}
  }

const COMP_ID = '27324455'
const TENANT_ID = 'tenant-of-27324455' // 架空
const ACCOUNTS = [
  { comp_id: COMP_ID, tenant_id: TENANT_ID, user_name: 'u', user_pass: 'p' },
  { comp_id: '99999999', tenant_id: 'tenant-of-99999999', user_name: 'u2', user_pass: 'p2' },
]

/** 架空の運行 1 件 (F-DES1010 の行の形)。退社日時は「いま」にしておく (窓に入る)。 */
function row() {
  const jst = new Date(Date.now() + 9 * 3600 * 1000).toISOString()
  return {
    operationNo: '2612210612340000009999',
    startDateTime: '2026/12/21 6:12:34',
    workEndDateTime: `${jst.slice(0, 4)}/${jst.slice(5, 7)}/${jst.slice(8, 10)} ${jst.slice(11, 16)}`,
    vehicleCd: '9999',
    vehicleName: '品川100あ9999',
    branchCd: '1',
  }
}

const PDF = new TextEncoder().encode('%PDF-1.4\n%%EOF\n<html></html>')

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

function makeDO(rpcResults: AlcTenantDataResult[], opts: { withRpc?: boolean } = {}) {
  const rpcCalls: AlcTenantDataInput[] = []
  const queue = [...rpcResults]
  const env = {
    DTAKO_CONFIG_KV: {
      get: async (key: string) => (key === 'dtako_accounts' ? JSON.stringify(ACCOUNTS) : null),
    },
    AUTH_WORKER_RPC:
      opts.withRpc === false
        ? undefined
        : {
            forwardAlcTenantData: async (input: AlcTenantDataInput) => {
              rpcCalls.push(input)
              const res = queue.shift()
              if (!res) throw new Error('unexpected extra RPC call')
              return res
            },
          },
  }
  const stored = new Map<string, unknown>()
  const ctx = {
    setWebSocketAutoResponse: () => {},
    storage: {
      get: async (key: string) => stored.get(key),
      put: async (key: string, value: unknown) => {
        stored.set(key, value)
      },
      delete: async () => {},
    },
  }
  const relay = new DtakoScraperRelayDO(ctx as never, env as never)
  return { rpcCalls, relay, stored }
}

function handle(relay: DtakoScraperRelayDO, request: Request): Promise<Response> {
  return (relay as unknown as { fetch(r: Request): Promise<Response> }).fetch(request)
}

function cron(body: unknown): Request {
  return new Request('https://relay.internal/cron/print-docs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

const OK: AlcTenantDataResult = { status: 201, body: '{"ok":true}', contentType: 'application/json' }

beforeEach(() => {
  preview.fetchReadOperations.mockReset().mockResolvedValue([row()])
  preview.fetchDailyReportPdf.mockReset().mockResolvedValue(PDF)
  preview.fetchEtcUsageReportPdf.mockReset().mockResolvedValue(PDF)
  reportClient.harvestEtcUsageReport.mockReset().mockResolvedValue([row()])
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('/cron/print-docs — fail-closed', () => {
  it('★ AUTH_WORKER_RPC binding が無ければ 503 で、theearth に触らない', async () => {
    const { logins } = stubLogin()
    const { relay } = makeDO([], { withRpc: false })
    const res = await handle(relay, cron({ comp_id: COMP_ID }))
    expect(res.status).toBe(503)
    expect(logins()).toBe(0)
    expect(preview.fetchReadOperations).not.toHaveBeenCalled()
  })

  it('body が JSON でない・comp_id が無い・DTAKO_ACCOUNTS に無い', async () => {
    stubLogin()
    const { relay } = makeDO([])
    expect((await handle(relay, cron('{'))).status).toBe(400)
    expect((await handle(relay, cron({}))).status).toBe(400)
    expect((await handle(relay, cron({ comp_id: '00000001' }))).status).toBe(500)
  })
})

describe('/cron/print-docs — 送信', () => {
  it('★ 日報と ETC を DTAKO_ACCOUNTS の tenant へ送り、1 回のログインで済ませる', async () => {
    const { logins } = stubLogin()
    const { relay, rpcCalls } = makeDO([OK, OK])

    // body に別テナントを書いても使わない (陰性対照)
    const res = await handle(relay, cron({ comp_id: COMP_ID, tenant_id: 'tenant-of-99999999' }))
    expect(res.status).toBe(200)
    expect(rpcCalls.map((c) => [c.tenantId, c.path, c.method, c.contentType])).toEqual([
      [TENANT_ID, '/api/dtako/print-docs', 'POST', 'application/json'],
      [TENANT_ID, '/api/dtako/print-docs', 'POST', 'application/json'],
    ])
    expect(rpcCalls.map((c) => JSON.parse(c.body ?? '{}').kind)).toEqual(['daily', 'etc'])
    expect(logins()).toBe(1)
    // 一覧には読取日と窓を渡している
    const [, readDate, window] = preview.fetchReadOperations.mock.calls[0]
    expect(readDate.to).toMatch(/ 23:59$/)
    expect(window.from < window.to).toBe(true)

    const last = (await (
      await handle(relay, new Request('https://relay.internal/cron/print-docs/last'))
    ).json()) as { last: PrintDocsCronLastRun }
    expect(last.last).toMatchObject({ comp_id: COMP_ID, ok: true, operations: 1, sent: 2, failed: 0 })
    expect(last.last.last_success_at).toBe(last.last.finished_at)
  })

  it('★ 2 回目は送った分を取りに行かない (ログインも使い回す)', async () => {
    const { logins } = stubLogin()
    const { relay, rpcCalls } = makeDO([OK, OK])
    await handle(relay, cron({ comp_id: COMP_ID }))
    preview.fetchDailyReportPdf.mockClear()
    preview.fetchEtcUsageReportPdf.mockClear()

    const res = await handle(relay, cron({ comp_id: COMP_ID }))
    expect(res.status).toBe(200)
    expect(preview.fetchDailyReportPdf).not.toHaveBeenCalled()
    expect(preview.fetchEtcUsageReportPdf).not.toHaveBeenCalled()
    expect(rpcCalls).toHaveLength(2)
    expect(logins()).toBe(1)
  })

  it('送信が 404 (alc 側が未 deploy) なら 502、覚えず、last_success_at は前回のまま', async () => {
    stubLogin()
    const { relay, stored } = makeDO([OK, OK, { status: 404, body: 'Not Found', contentType: 'text/plain' }])
    await handle(relay, cron({ comp_id: COMP_ID }))
    const firstSuccess = (stored.get('print_docs_last_run') as PrintDocsCronLastRun).last_success_at

    // 別の運行が新しく読まれた
    preview.fetchReadOperations.mockResolvedValue([{ ...row(), operationNo: '2612210712340000008888' }])
    const res = await handle(relay, cron({ comp_id: COMP_ID }))
    expect(res.status).toBe(502)
    const last = stored.get('print_docs_last_run') as PrintDocsCronLastRun
    expect(last).toMatchObject({ ok: false, sent: 0, failed: 1, deferred: 1 })
    expect(last.error).toMatch(/送れませんでした .*\(404\)/)
    expect(last.last_success_at).toBe(firstSuccess)
    expect(Object.keys(stored.get('print_docs_sent') as object)).toHaveLength(2)
  })

  it('★ ETC 明細の一覧に無い運行は ETC を取りに行かず none (一覧には窓を渡す)', async () => {
    stubLogin()
    reportClient.harvestEtcUsageReport.mockResolvedValue([])
    const { relay, rpcCalls, stored } = makeDO([OK])
    const res = await handle(relay, cron({ comp_id: COMP_ID }))
    expect(res.status).toBe(200)
    expect(rpcCalls.map((c) => JSON.parse(c.body ?? '{}').kind)).toEqual(['daily'])
    expect(preview.fetchEtcUsageReportPdf).not.toHaveBeenCalled()
    const [, window] = reportClient.harvestEtcUsageReport.mock.calls[0]
    expect(window).toEqual(preview.fetchReadOperations.mock.calls[0][2])
    expect(stored.get('print_docs_last_run')).toMatchObject({ sent: 1, none: 1, ok: true })
  })

  it('まだ一度も回っていなければ last は null', async () => {
    const { relay } = makeDO([])
    const body = await (await handle(relay, new Request('https://relay.internal/cron/print-docs/last'))).json()
    expect(body).toEqual({ last: null })
  })
})
