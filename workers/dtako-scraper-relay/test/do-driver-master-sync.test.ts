import { afterEach, describe, expect, it, vi } from "vitest";

// do-cron-history-tenant.test.ts と同じ手。`cloudflare:workers` は Workers ランタイム
// でしか解決できないので、DurableObject を素のクラスで差し替えて
// dtako-scraper-relay-do.ts を node vitest から読み込む。
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { DtakoScraperRelayDO } from "../src/dtako-scraper-relay-do";
import type { AlcTenantDataInput } from "../src/alc-tenant-rpc";

/**
 * `runDriverMasterSync` の**配線**に対する対照 (Refs ippoan/alc-app-s3#125)。
 *
 * pure 側 (`theearth-driver-master-client.test.ts`) が測るのは parse と畳み方まで。
 * ここで測るのは DO にしか無い 2 つ:
 *
 * 1. **書き先 tenant が DTAKO_ACCOUNTS の `tenant_id` であること** — request body から
 *    運べるようにすると comp_id を知っている呼び出し元が任意テナントへ書ける (#434 の再現)。
 * 2. **`skipped` が warn ログに `code` と `reason` の対で出ること** — 上流
 *    (ippoan/rust-alc-api#603 の `EmployeeUpsertSkipped`) はオブジェクト配列を返すので、
 *    文字列へ潰すと `[object Object]` になり「誰がなぜ弾かれたか」が消える。
 *
 * `dtako-scraper-relay-do.ts` は 100% gate の対象外なので、**カバレッジが緑であることは
 * この 2 点が守られている根拠にならない。**
 */

// DO の constructor が使う Workers ランタイムのグローバル (node には無い)。
(globalThis as unknown as { WebSocketRequestResponsePair: unknown }).WebSocketRequestResponsePair =
  class {
    constructor(_req: string, _res: string) {}
  };

const COMP_ID = "27324455";
const TENANT_ID = "tenant-of-27324455"; // 架空の値 (実物ではない)
const OTHER_TENANT = "tenant-of-99999999"; // 陰性対照用の別テナント

const ACCOUNTS = [
  { comp_id: COMP_ID, tenant_id: TENANT_ID, user_name: "u", user_pass: "p" },
  { comp_id: "99999999", tenant_id: OTHER_TENANT, user_name: "u2", user_pass: "p2" },
];

/** theearth のログインページ (login() の GET が読む hidden field を持つ)。 */
const LOGIN_PAGE = `<html><body><form>
  <input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="VS1" />
  <input name="txtPass" type="password" id="txtPass" />
</form></body></html>`

/** ログイン成功後に着地する一般ページ (txtPass も重複プロンプトも無い 200)。 */
const MENU_PAGE = `<html><body><div id="menu">メニュー</div></body></html>`

const HEADER_ROW =
  '<tr><th>&nbsp;</th><th>乗務員CD</th><th>乗務員名</th>' +
  '<th>退職年月日</th><th>乗務員分類4</th><th>交付年月日</th><th>有効期限</th></tr>'

function listPage(
  rows: Array<{ cd: string; name: string; issued: string; expires: string; retired?: string }>,
): string {
  const body = rows
    .map(
      (r, i) =>
        `<tr><td>&nbsp;</td>` +
        `<td><span id="lstMain_LabelValue1_${i}">${r.cd}</span></td>` +
        `<td><span id="lstMain_LabelValue2_${i}">${r.name}</span></td>` +
        `<td><span id="lstMain_LabelValue12_${i}">${r.retired ?? ''}</span></td>` +
        `<td><span id="lstMain_LabelValue13_${i}">001:正社員</span></td>` +
        `<td><span id="lstMain_LabelValue22_${i}">${r.issued}</span></td>` +
        `<td><span id="lstMain_LabelValue23_${i}">${r.expires}</span></td></tr>`,
    )
    .join('')
  return `<html><body><form>
  <input type="hidden" name="__VIEWSTATE" value="VS1" />
  <select name="ctl00$ddlSort"><option value="0" selected="selected">全事業所</option></select>
  <select name="ctl00$ddlRowCount"><option value="20" selected="selected">20</option><option value="30">30</option></select>
  <input type="submit" name="ctl00$btnChange" value="表示" />
  <table id="lstMain_itemPlaceholderContainer">${HEADER_ROW}${body}</table>
</form></body></html>`
}

const DRIVERS = [{ cd: '1009', name: '丁野 一郎', issued: '2021/04/01', expires: '2026/05/20' }]

function html(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
}

/** login GET → login POST → 一覧 GET → 表示 POST の 4 往復を順に返す。 */
function stubTheearth(
  rows: Array<{ cd: string; name: string; issued: string; expires: string; retired?: string }> = DRIVERS,
): void {
  const responses = [html(LOGIN_PAGE), html(MENU_PAGE), html(listPage([])), html(listPage(rows))]
  let i = 0
  vi.stubGlobal('fetch', async () => {
    const res = responses[i]
    i += 1
    if (!res) throw new Error(`unexpected extra fetch call (#${i})`)
    return res
  })
}

function makeDO(
  upstream: { status: number; body: string } | Array<{ status: number; body: string }>,
  ichiban?: { fetch(request: Request): Promise<Response> },
  mail?: Array<{ from: string; to: string; raw: string }>,
) {
  const calls: AlcTenantDataInput[] = []
  const queue = Array.isArray(upstream) ? [...upstream] : null
  const env = {
    ...(ichiban ? { ICHIBAN_DB: ichiban } : {}),
    ...(mail
      ? {
          ALERT_EMAIL: {
            send: async (m: { from: string; to: string; raw: string }) => {
              mail.push(m)
            },
          },
        }
      : {}),
    DTAKO_CONFIG_KV: {
      get: async (key: string) =>
        key === 'dtako_accounts'
          ? JSON.stringify(ACCOUNTS)
          : key === 'scrape_alert_email' && mail
            ? JSON.stringify({ from: 'relay@example.com', to: 'ops@example.com' })
            : null,
    },
    AUTH_WORKER_RPC: {
      forwardAlcTenantData: async (input: AlcTenantDataInput) => {
        calls.push(input)
        const res = queue ? queue.shift() : (upstream as { status: number; body: string })
        if (!res) throw new Error(`unexpected extra upstream call (#${calls.length})`)
        return { status: res.status, body: res.body, contentType: 'application/json' }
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
  const run = (
    relay as unknown as {
      runDriverMasterSync(
        account: { comp_id: string; tenant_id: string; user_name: string; user_pass: string },
        trigger?: 'cron' | 'manual',
        licenseMail?: boolean,
      ): Promise<Response>
    }
  ).runDriverMasterSync.bind(relay)
  const licenseExpiry = (body: Record<string, unknown>) =>
    (relay as unknown as { handleCronLicenseExpiry(r: Request): Promise<Response> }).handleCronLicenseExpiry(
      new Request('https://relay.internal/cron/license-expiry', { method: 'POST', body: JSON.stringify(body) }),
    )
  return { calls, run, stored, licenseExpiry }
}

const ACCOUNT = ACCOUNTS[0]!

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('DtakoScraperRelayDO#runDriverMasterSync — 免許証の有効期限メール', () => {
  const ROWS = [
    { cd: '1001', name: '期限 切れ', issued: '2021/04/01', expires: '2026/12/01' },
    { cd: '1002', name: '期限 間近', issued: '2021/04/01', expires: '2027/01/10' },
    { cd: '1003', name: '期限 先', issued: '2021/04/01', expires: '2027/06/01' },
    { cd: '1004', name: '退職 済み', issued: '2021/04/01', expires: '2026/11/01', retired: '2026/10/31' },
  ]

  it('★ license_mail の回は期限切れ・1 か月以内の在籍者だけを 1 通送る (退職者・1 か月より先は載せない)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T22:00:00Z')) // 2026-12-11 07:00 JST
    stubTheearth(ROWS)
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { calls, run } = makeDO({ status: 200, body: '{"created":0,"updated":4,"skipped":[]}' }, undefined, mail)

    const res = await run(ACCOUNT, 'cron', true)

    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1) // 同期そのものは今までどおり
    expect(mail).toHaveLength(1)
    const text = mail[0]!.raw // 本文は 8bit の生 UTF-8 なので raw にそのまま載る
    expect(text).toContain('1001 期限 切れ  2026/12/01 (10 日超過)')
    expect(text).toContain('1002 期限 間近  2027/01/10 (あと 30 日)')
    expect(text).not.toContain('1003')
    expect(text).not.toContain('1004')
  })

  it('★ 該当者 0 名でも送る (なくても送信)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T22:00:00Z'))
    stubTheearth([ROWS[2]!])
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { run } = makeDO({ status: 200, body: '{"created":0,"updated":1,"skipped":[]}' }, undefined, mail)

    await run(ACCOUNT, 'cron', true)

    expect(mail).toHaveLength(1)
    expect(mail[0]!.raw).toContain('期限切れ・期限まで 1 か月以内の乗務員はいません。')
  })

  it('★ 一覧を読めずに落ちた回も「確認できず」を 1 通送る', async () => {
    stubTheearth([])
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { run } = makeDO({ status: 200, body: '{}' }, undefined, mail)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run(ACCOUNT, 'cron', true)
    spy.mockRestore()

    expect(res.status).toBe(502)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.raw).toContain('確認できませんでした')
  })

  it('★ alc への書き込みが落ちても、お知らせは 1 通だけ (二重に送らない)', async () => {
    stubTheearth(ROWS)
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { run } = makeDO({ status: 500, body: 'boom' }, undefined, mail)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run(ACCOUNT, 'cron', true)
    spy.mockRestore()

    expect(res.status).toBe(502)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.raw).not.toContain('確認できませんでした')
  })

  it('★ 同期のたびに一覧を 1 件残し、応答にも載せる (メールの無い回も)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T22:00:00Z'))
    stubTheearth(ROWS)
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { run, stored } = makeDO({ status: 200, body: '{"created":0,"updated":4,"skipped":[]}' }, undefined, mail)

    const res = await run(ACCOUNT, 'cron')

    expect(mail).toHaveLength(0)
    const snap = stored.get('license_expiry_last') as { today: string; limit: string; expired: Array<{ code: string }>; soon: Array<{ code: string }> }
    expect(snap).toMatchObject({ as_of: '2026-12-10T22:00:00.000Z', today: '2026-12-11', limit: '2027-01-11', unregistered: 0 })
    expect(snap.expired.map((e) => e.code)).toEqual(['1001'])
    expect(snap.soon.map((e) => e.code)).toEqual(['1002'])
    // DO には在籍者全員 (任意の期限で振り分け直す材料) を残すが、応答には載せない
    expect((snap as unknown as { drivers: Array<{ code: string }> }).drivers.map((x) => x.code)).toEqual(['1001', '1002', '1003'])
    const { drivers: _d, ...shown } = snap as unknown as Record<string, unknown>
    expect(((await res.json()) as { license_expiry: unknown }).license_expiry).toEqual(shown)
  })

  it('/cron/license-expiry: 既定は残った一覧を返すだけ (theearth・alc・メールに触らない)', async () => {
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { calls, stored, licenseExpiry } = makeDO({ status: 200, body: '{}' }, undefined, mail)
    vi.stubGlobal('fetch', async () => {
      throw new Error('theearth に触った')
    })
    const empty = (await (await licenseExpiry({ comp_id: COMP_ID })).json()) as Record<string, unknown>
    expect(empty).toEqual({ ok: true, comp_id: COMP_ID, mail_attempted: false, license_expiry: null })

    stored.set('license_expiry_last', { as_of: 'x', today: '2026-12-11', limit: '2027-01-11', expired: [], soon: [], unregistered: 0 })
    const res = await licenseExpiry({ comp_id: COMP_ID })
    expect(((await res.json()) as { license_expiry: { today: string } }).license_expiry.today).toBe('2026-12-11')
    expect(calls).toHaveLength(0)
    expect(mail).toHaveLength(0)
  })

  it('/cron/license-expiry: send "1" は同期を走らせて 1 通送り、新しい一覧を返す', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T22:00:00Z'))
    stubTheearth(ROWS)
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { calls, licenseExpiry } = makeDO({ status: 200, body: '{"created":0,"updated":4,"skipped":[]}' }, undefined, mail)

    const res = await licenseExpiry({ comp_id: COMP_ID, send: '1' })

    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(mail).toHaveLength(1)
    const body = (await res.json()) as { ok: boolean; mail_attempted: boolean; license_expiry: { expired: Array<{ code: string }> } }
    expect(body.ok).toBe(true)
    expect(body.mail_attempted).toBe(true)
    expect(body.license_expiry.expired.map((e) => e.code)).toEqual(['1001'])
  })

  it('/cron/license-expiry: 同期が落ちたら 502 + error (「確認できず」の 1 通は送っている)', async () => {
    stubTheearth([])
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { licenseExpiry } = makeDO({ status: 200, body: '{}' }, undefined, mail)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await licenseExpiry({ comp_id: COMP_ID, send: '1' })
    spy.mockRestore()

    expect(res.status).toBe(502)
    const body = (await res.json()) as { ok: boolean; error: string; license_expiry: unknown }
    expect(body.ok).toBe(false)
    expect(body.error).toBeTruthy()
    expect(body.license_expiry).toBeNull()
    expect(mail).toHaveLength(1)
  })

  it('★ /cron/license-expiry: until で任意の期限に振り分け直す (今日基準・drivers は返さない)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T22:00:00Z'))
    stubTheearth(ROWS)
    const { run, licenseExpiry } = makeDO({ status: 200, body: '{"created":0,"updated":4,"skipped":[]}' })
    await run(ACCOUNT, 'cron')

    const res = await licenseExpiry({ comp_id: COMP_ID, until: '2027-06-30' })
    const body = (await res.json()) as { license_expiry: { limit: string; soon: Array<{ code: string }>; expired: Array<{ code: string }> } }
    expect(body.license_expiry.limit).toBe('2027-06-30')
    expect(body.license_expiry.soon.map((e) => e.code)).toEqual(['1002', '1003'])
    expect(body.license_expiry.expired.map((e) => e.code)).toEqual(['1001'])
    expect(body.license_expiry).not.toHaveProperty('drivers')

    expect((await licenseExpiry({ comp_id: COMP_ID, until: '2027/06/30' })).status).toBe(400)
  })

  it('★ /cron/license-expiry: send + until は、その期限の一覧で 1 通送る', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T22:00:00Z'))
    stubTheearth(ROWS)
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { licenseExpiry } = makeDO({ status: 200, body: '{"created":0,"updated":4,"skipped":[]}' }, undefined, mail)

    const res = await licenseExpiry({ comp_id: COMP_ID, send: '1', until: '2027-06-30' })

    expect(res.status).toBe(200)
    expect(mail).toHaveLength(1)
    expect(mail[0]!.raw).toContain('2027/06/30 までに期限 2 名')
    expect(mail[0]!.raw).toContain('1003 期限 先')
    expect(((await res.json()) as { license_expiry: { limit: string } }).license_expiry.limit).toBe('2027-06-30')
  })

  it('★ /cron/license-expiry: refresh "1" は同期を走らせて一覧を読み直すだけ (メールは送らない)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T22:00:00Z'))
    stubTheearth(ROWS)
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { calls, licenseExpiry } = makeDO({ status: 200, body: '{"created":0,"updated":4,"skipped":[]}' }, undefined, mail)

    const res = await licenseExpiry({ comp_id: COMP_ID, refresh: '1', until: '2027-06-30' })

    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1) // 同期は走る
    expect(mail).toHaveLength(0) // メールは送らない
    const body = (await res.json()) as { mail_attempted: boolean; license_expiry: { limit: string; soon: Array<{ code: string }> } }
    expect(body.mail_attempted).toBe(false)
    expect(body.license_expiry.limit).toBe('2027-06-30')
    expect(body.license_expiry.soon.map((e) => e.code)).toEqual(['1002', '1003'])
  })

  it('/cron/license-expiry: refresh で同期が落ちたら 502、メールは送らない', async () => {
    stubTheearth([])
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { licenseExpiry } = makeDO({ status: 200, body: '{}' }, undefined, mail)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await licenseExpiry({ comp_id: COMP_ID, refresh: '1' })
    spy.mockRestore()

    expect(res.status).toBe(502)
    expect(((await res.json()) as { mail_attempted: boolean }).mail_attempted).toBe(false)
    expect(mail).toHaveLength(0)
  })

  it('/cron/license-expiry: comp_id 無しは 400、未知の会社は 500', async () => {
    const { licenseExpiry } = makeDO({ status: 200, body: '{}' })
    expect((await licenseExpiry({})).status).toBe(400)
    expect((await licenseExpiry({ comp_id: '00000000', send: '1' })).status).toBe(500)
  })

  it('license_mail の無い回は送らない', async () => {
    stubTheearth(ROWS)
    const mail: Array<{ from: string; to: string; raw: string }> = []
    const { run } = makeDO({ status: 200, body: '{"created":0,"updated":4,"skipped":[]}' }, undefined, mail)

    await run(ACCOUNT, 'cron')

    expect(mail).toHaveLength(0)
  })
})

describe('DtakoScraperRelayDO#runDriverMasterSync', () => {
  it('★ 書き先 tenant は DTAKO_ACCOUNTS の tenant_id で、送るのは 5 列だけ', async () => {
    stubTheearth()
    const { calls, run } = makeDO({ status: 200, body: '{"created":1,"updated":0,"skipped":[]}' })

    const res = await run(ACCOUNT)

    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.path).toBe('/api/employees/bulk-by-code')
    expect(calls[0]!.method).toBe('PUT')
    // ★ 対照 — body 由来の tenant を読むようにすると、ここが別テナントに変えられる
    expect(calls[0]!.tenantId).toBe(TENANT_ID)
    expect(calls[0]!.tenantId).not.toBe(OTHER_TENANT)

    const sent = JSON.parse(calls[0]!.body!) as { items: Array<Record<string, unknown>> }
    expect(sent.items).toEqual([
      {
        code: '1009',
        name: '丁野 一郎',
        nfc_id: '2021040120260520',
        license_issue_date: '2021-04-01',
        license_expiry_date: '2026-05-20',
      },
    ])
    // tenant を body に混ぜない (上流は tenant をヘッダで受け取る)
    expect(calls[0]!.body).not.toContain('tenant')

    expect(await res.json()).toMatchObject({ ok: true, rows: 1, items: 1, created: 1, updated: 0, skipped: [] })
  })

  it('★ 500 件を超えたら分割して逐次 PUT する (上流の MAX_BULK_UPSERT_ITEMS = 400 の原因)', async () => {
    // 2026-09-02 の本番実行で `alc employees bulk-by-code failed (400): items が不正です`。
    // 上流は 1 リクエスト 500 件までで、501 件目から丸ごと拒否される。
    const many = Array.from({ length: 501 }, (_, i) => ({
      cd: String(1000 + i),
      name: `乗務員${i}`,
      issued: '2021/04/01',
      expires: '2026/05/20',
    }))
    stubTheearth(many)
    const { calls, run } = makeDO([
      { status: 200, body: '{"created":2,"updated":498,"skipped":[]}' },
      { status: 200, body: '{"created":1,"updated":0,"skipped":[]}' },
    ])

    const res = await run(ACCOUNT)

    expect(res.status).toBe(200)
    // ★ 1 回で投げると 400 になる。2 回に割れていることを件数で見る
    expect(calls).toHaveLength(2)
    const sizes = calls.map((c) => (JSON.parse(c.body!) as { items: unknown[] }).items.length)
    expect(sizes).toEqual([500, 1])
    // 全件が 1 度ずつ送られている (重複も欠けも無い)
    const sentCodes = calls.flatMap((c) => (JSON.parse(c.body!) as { items: Array<{ code: string }> }).items.map((i) => i.code))
    expect(new Set(sentCodes).size).toBe(501)
    // 応答の created / updated はチャンクの合計
    expect(await res.json()).toMatchObject({ ok: true, rows: 501, items: 501, chunks: 2, created: 3, updated: 498 })
  })

  it('★ 退職者も送る。何名が退職者だったかは応答に載せる (2026-09-02 に除外をやめた)', async () => {
    stubTheearth([{ ...DRIVERS[0]!, retired: '2025/03/31' }])
    const { calls, run } = makeDO({ status: 200, body: '{"created":0,"updated":1,"skipped":[]}' })

    const res = await run(ACCOUNT)

    // 退職者でも 1 件送る (在籍者だけに絞ると alc 側で当たらない乗務員が残る)
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(await res.json()).toMatchObject({ ok: true, rows: 1, items: 1, retired: 1, updated: 1 })
  })

  it('★ 乗務員CD が 1 件も無ければ上流を叩かず rows と items を名指しして 502', async () => {
    // 空のまま PUT すると上流は 500 件超と**同じ本文** (`items が不正です`) の 400 を
    // 返すので、原因が切り分けられなくなる。手前で止めて名指しする。
    // (一覧そのものが 0 行の場合は、その手前 `fetchDriverMaster` が構造を添えて落ちる)
    stubTheearth([{ ...DRIVERS[0]!, cd: '  ' }])
    const { calls, run } = makeDO({ status: 200, body: '{"created":0,"updated":0,"skipped":[]}' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run(ACCOUNT)
    spy.mockRestore()

    expect(res.status).toBe(502)
    expect(calls).toHaveLength(0)
    const body = (await res.json()) as { ok: boolean; rows: number; items: number; error: string }
    expect(body.ok).toBe(false)
    expect(body.rows).toBe(1)
    expect(body.items).toBe(0)
    expect(body.error).toContain('送れる在籍者が 1 件もありません')
  })

  it('★ 一覧が 1 行も読めなければ、上流を叩かず構造要約を添えて 502 (2026-09-02 の rows=0)', async () => {
    stubTheearth([])
    const { calls, run } = makeDO({ status: 200, body: '{"created":0,"updated":0,"skipped":[]}' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run(ACCOUNT)
    spy.mockRestore()

    expect(res.status).toBe(502)
    expect(calls).toHaveLength(0)
    const body = (await res.json()) as { ok: boolean; rows: null; error: string }
    // theearth の一覧を読む前に落ちたので件数は null (alc は 1 度も叩いていない)
    expect(body.rows).toBeNull()
    expect(body.error).toContain('乗務員マスタ一覧から 1 行も読めませんでした')
    // ★ 見出しの実物が載る (完全一致で引いているので、記号 1 つの差で 0 行になる)
    expect(body.error).toContain('見出し候補=[')
    expect(body.error).toContain('乗務員CD')
  })

  it('★ 失敗応答にも rows / items が載る (どこまで進んだかが応答だけで分かる)', async () => {
    stubTheearth()
    const { run } = makeDO({ status: 500, body: 'db down' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run(ACCOUNT)
    spy.mockRestore()

    // 2026-09-02 の 400 は本文が `items が不正です` だけで、0 件なのか 500 件超なのかが
    // 分からず切り分けに 1 往復かかった。件数を応答に残す。
    expect(await res.json()).toMatchObject({ ok: false, rows: 1, items: 1, chunks: 1 })
  })

  it('★ skipped は code と reason の対で warn に出る ([object Object] に潰さない)', async () => {
    stubTheearth()
    const { run } = makeDO({
      status: 200,
      body: '{"created":0,"updated":1,"skipped":[{"code":"1009","reason":"nfc_id_conflict"}]}',
    })
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      warns.push(String(line))
    })

    const res = await run(ACCOUNT)
    spy.mockRestore()

    const line = warns.map((w) => JSON.parse(w) as { driver_master_sync?: string; skipped?: unknown }).find((o) => o.driver_master_sync)
    expect(line?.driver_master_sync).toBe('done_with_warnings')
    expect(line?.skipped).toEqual([{ code: '1009', reason: 'nfc_id_conflict' }])
    // ★ 直す前の `String(v)` が復活したらここで落ちる
    expect(warns.join('\n')).not.toContain('[object Object]')
    expect(warns.join('\n')).toContain('nfc_id_conflict')
    expect(await res.json()).toMatchObject({ skipped: [{ code: '1009', reason: 'nfc_id_conflict' }] })
  })

  it('skipped が空なら warn を出さない', async () => {
    stubTheearth()
    const { run } = makeDO({ status: 200, body: '{"created":1,"updated":0,"skipped":[]}' })
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      warns.push(String(line))
    })

    await run(ACCOUNT)
    spy.mockRestore()

    expect(warns.filter((w) => w.includes('driver_master_sync'))).toEqual([])
  })

  it('上流の応答が読めないときは job を失敗させず unreadable で warn する', async () => {
    stubTheearth()
    const { run } = makeDO({ status: 200, body: '<html>proxy error</html>' })
    const warns: string[] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      warns.push(String(line))
    })

    const res = await run(ACCOUNT)
    spy.mockRestore()

    // 書き込み自体は 2xx で通っているので ok=true のまま。ただし黙らせない。
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true })
    expect(warns.join('\n')).toContain('応答が JSON として読めません')
  })

  it('上流が non-2xx なら 502 で名指しして失敗する', async () => {
    stubTheearth()
    const { run } = makeDO({ status: 500, body: 'db down' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run(ACCOUNT)
    spy.mockRestore()

    expect(res.status).toBe(502)
    const body = (await res.json()) as { ok: boolean; error: string }
    expect(body.ok).toBe(false)
    expect(body.error).toContain('alc employees bulk-by-code failed (500)')
  })

  it('AUTH_WORKER_RPC binding が無ければ theearth に 1 度も繋がず名指しで失敗する', async () => {
    let fetchCalls = 0
    vi.stubGlobal('fetch', async () => {
      fetchCalls += 1
      return html(MENU_PAGE)
    })
    const ctx = { setWebSocketAutoResponse: () => {}, storage: { get: async () => undefined, put: async () => {}, delete: async () => {} } }
    const relay = new DtakoScraperRelayDO(ctx as never, { DTAKO_CONFIG_KV: { get: async () => null } } as never)
    const run = (
      relay as unknown as { runDriverMasterSync(account: unknown): Promise<Response> }
    ).runDriverMasterSync.bind(relay)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await run(ACCOUNT)
    spy.mockRestore()

    expect(res.status).toBe(502)
    expect((await res.json() as { error: string }).error).toContain('AUTH_WORKER_RPC binding がありません')
    // binding が無いと分かっている時に人のセッションを蹴りにいかない
    expect(fetchCalls).toBe(0)
  })
})

describe('一番星の退職日 (ICHIBAN_DB が在る本番だけ)', () => {
  it('★ 社員番号と氏名が合う社員に retire_date を付けて送り、件数を応答に載せる', async () => {
    stubTheearth([
      { cd: '1009', name: '丁野 一郎', issued: '2021/04/01', expires: '2026/05/20' },
      { cd: '1010', name: '丙川 二郎', issued: '2021/04/01', expires: '2026/05/20' },
    ])
    const ichiban = {
      fetch: async () =>
        Response.json({ data: [{ employee_code: '1009', employee_name: '丁野一郎', retire_date: '2023-02-27' }] }),
    }
    const { calls, run } = makeDO({ status: 200, body: '{"created":0,"updated":2,"skipped":[]}' }, ichiban)

    const res = await run(ACCOUNT)

    const sent = JSON.parse(calls[0]!.body!) as { items: Array<Record<string, unknown>> }
    expect(sent.items[0]!.retire_date).toBe('2023-02-27')
    // 一番星に居ない社員にはキーごと付けない (alc は退職日を触らない)
    expect('retire_date' in sent.items[1]!).toBe(false)
    // theearth に居ない社員が一番星に居なければ retire_dates は送らない
    expect('retire_dates' in sent).toBe(false)
    expect(await res.json()).toMatchObject({
      ok: true,
      retire_dates: { matched: 1, retired: 1, name_mismatch: [], outside: 0, outside_dropped: 0, outside_updated: null },
    })
  })

  it('★ theearth に居ない社員の退職日は retire_dates として送り、alc で変わった件数を応答に載せる', async () => {
    stubTheearth()
    const ichiban = {
      fetch: async () =>
        Response.json({
          data: [
            { employee_code: '1009', employee_name: '丁野 一郎', retire_date: null },
            { employee_code: '2001', employee_name: '外部 次郎', retire_date: '2022-10-02' },
          ],
        }),
    }
    const { calls, run } = makeDO(
      { status: 200, body: '{"created":0,"updated":1,"skipped":[],"retire_dates_updated":1}' },
      ichiban,
    )

    const res = await run(ACCOUNT)

    const sent = JSON.parse(calls[0]!.body!) as { retire_dates: unknown }
    expect(sent.retire_dates).toEqual([{ code: '2001', name: '外部次郎', retire_date: '2022-10-02' }])
    expect(await res.json()).toMatchObject({
      ok: true,
      retire_dates: { matched: 1, outside: 1, outside_dropped: 0, outside_updated: 1 },
    })
  })

  it('★ 部門名も載せる。部門の一覧だけ読めなければ department を付けずに退職日は送る', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const employees = { data: [{ employee_code: '1009', employee_name: '丁野一郎', retire_date: null, dept_code: '010' }] }
    const ichiban = (departments: Response) => ({
      fetch: async (req: Request) => (req.url.endsWith('/api/sales/departments') ? departments : Response.json(employees)),
    })
    const send = async (departments: Response) => {
      stubTheearth()
      const { calls, run } = makeDO({ status: 200, body: '{"created":0,"updated":1,"skipped":[]}' }, ichiban(departments))
      await run(ACCOUNT)
      return (JSON.parse(calls[0]!.body!) as { items: Array<Record<string, unknown>> }).items[0]!
    }

    const ok = await send(Response.json({ data: [{ department_code: '010', department_name: '本社' }] }))
    expect(ok).toMatchObject({ retire_date: null, department: '本社', department_code: '010' })

    const failed = await send(new Response('down', { status: 503 }))
    expect(failed.retire_date).toBeNull()
    expect('department' in failed).toBe(false)
    expect('department_code' in failed).toBe(false)
    expect(warn.mock.calls.some(([line]) => String(line).includes('departments_failed'))).toBe(true)
    warn.mockRestore()
  })

  it('★ 一番星が読めなくても同期は止めず、retire_date を付けずに送って理由を応答に載せる', async () => {
    stubTheearth()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ichiban = { fetch: async () => new Response('down', { status: 503 }) }
    const { calls, run } = makeDO({ status: 200, body: '{"created":0,"updated":1,"skipped":[]}' }, ichiban)

    const res = await run(ACCOUNT)

    const sent = JSON.parse(calls[0]!.body!) as { items: Array<Record<string, unknown>> }
    expect('retire_date' in sent.items[0]!).toBe(false)
    expect(await res.json()).toMatchObject({
      ok: true,
      retire_dates: { error: 'Error: 一番星の社員の一覧が HTTP 503 を返しました' },
    })
    expect(warn.mock.calls.some(([line]) => String(line).includes('retire_dates_failed'))).toBe(true)
    warn.mockRestore()
  })

  it('binding が無ければ (staging) 一番星を引かず retire_dates は null', async () => {
    stubTheearth()
    const { run } = makeDO({ status: 200, body: '{"created":0,"updated":1,"skipped":[]}' })
    expect(await (await run(ACCOUNT)).json()).toMatchObject({ ok: true, retire_dates: null })
  })
})

describe('直近 1 回の結末 (get_driver_master_status が読む記録)', () => {
  it('★ 成功した回を DO storage に残す (cron が成功したかを後から答えられるように)', async () => {
    stubTheearth()
    const { run, stored } = makeDO({ status: 200, body: '{"created":1,"updated":0,"skipped":[]}' })

    await run(ACCOUNT, 'cron')

    const last = stored.get('driver_master_last_run') as Record<string, unknown>
    expect(last).toMatchObject({
      comp_id: COMP_ID,
      trigger: 'cron',
      ok: true,
      rows: 1,
      items: 1,
      retired: 0,
      chunks: 1,
      created: 1,
      updated: 0,
      skipped: 0,
      error: null,
    })
    expect(typeof last.started_at).toBe('string')
    expect(typeof last.finished_at).toBe('string')
  })

  it('★ 失敗した回も残す (成功だけ残すと「走ったのに記録が無い」が作れる)', async () => {
    stubTheearth()
    const { run, stored } = makeDO({ status: 500, body: 'db down' })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await run(ACCOUNT, 'cron')
    spy.mockRestore()

    const last = stored.get('driver_master_last_run') as Record<string, unknown>
    expect(last).toMatchObject({ trigger: 'cron', ok: false, rows: 1, items: 1 })
    expect(String(last.error)).toContain('failed (500)')
  })

  it('trigger を渡さなければ manual 扱い (札の無い実行を cron の実績にしない)', async () => {
    stubTheearth()
    const { run, stored } = makeDO({ status: 200, body: '{"created":0,"updated":1,"skipped":[]}' })

    await run(ACCOUNT)

    expect((stored.get('driver_master_last_run') as Record<string, unknown>).trigger).toBe('manual')
  })
})
