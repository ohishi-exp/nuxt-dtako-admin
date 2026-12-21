import { describe, expect, it, vi } from 'vitest'
import {
  ALC_UPLOAD_RECENT_MEMO_TTL_MS,
  jstToday,
  parseReadDate,
  pruneAlcUploadRecentMemo,
  readDateRange,
  runAlcUploadRecent,
  type AlcUploadRecentDeps,
  type AlcUploadRecentOperation,
} from '../src/alc-upload-recent'
import type { DtakoAlcUploadItem } from '../src/cron-batch'

/** 架空の運行 (22 桁 + StartOpe)。 */
function op(n: number): AlcUploadRecentOperation {
  return { operationNo: `26122106123400000${String(n).padStart(5, '0')}`, startDateTime: '2026/12/21 6:12:34' }
}

// 2026-12-21 14:59 UTC = JST 23:59 (まだ 21 日) / 15:00 UTC = JST 22 日 0:00
const JST_2359 = new Date('2026-12-21T14:59:59.999Z')
const JST_0000_NEXT = new Date('2026-12-21T15:00:00.000Z')

describe('jstToday — JST の境界', () => {
  it('★ UTC 15:00 の前は JST の同じ日、ちょうど 15:00 で翌日', () => {
    expect(jstToday(JST_2359)).toBe('2026-12-21')
    expect(jstToday(JST_0000_NEXT)).toBe('2026-12-22')
  })
  it('UTC では前日でも JST では今日 (UTC 0 時台より前の JST 朝)', () => {
    expect(jstToday(new Date('2026-12-20T23:30:00Z'))).toBe('2026-12-21')
  })
})

describe('parseReadDate', () => {
  it('★ JST の今日は通り、明日は 400 相当 (境界は UTC 15:00)', () => {
    expect(parseReadDate('2026-12-21', JST_2359)).toEqual({ readDate: '2026-12-21' })
    expect(parseReadDate('2026-12-22', JST_2359)).toEqual({
      error: 'read_date が JST の今日 (2026-12-21) より後です: "2026-12-22"',
    })
    // 15:00 UTC を過ぎると 22 日は「今日」
    expect(parseReadDate('2026-12-22', JST_0000_NEXT)).toEqual({ readDate: '2026-12-22' })
  })

  it('過去の日付は通る (前後の空白は落とす)', () => {
    expect(parseReadDate(' 2026-11-30 ', JST_2359)).toEqual({ readDate: '2026-11-30' })
  })

  it.each([
    ['2026/12/21'],
    ['2026-12-1'],
    ['20261221'],
    ['2026-12-21T00:00'],
    [''],
  ])('形が違う "%s" は error', (raw) => {
    expect(parseReadDate(raw, JST_2359)).toEqual({
      error: `read_date は JST の日付 YYYY-MM-DD で指定してください: "${raw}"`,
    })
  })

  it('文字列でないものは空として形の error', () => {
    expect(parseReadDate(20261221, JST_2359)).toEqual({
      error: 'read_date は JST の日付 YYYY-MM-DD で指定してください: ""',
    })
    expect(parseReadDate(undefined, JST_2359)).toHaveProperty('error')
  })

  it.each([['2026-02-29'], ['2026-13-01'], ['2026-00-10'], ['2026-04-31'], ['2026-12-00']])(
    '暦に無い "%s" は error',
    (raw) => {
      expect(parseReadDate(raw, JST_2359)).toEqual({ error: `read_date が暦にない日付です: "${raw}"` })
    },
  )

  it('閏年の 2/29 は通る', () => {
    expect(parseReadDate('2024-02-29', JST_2359)).toEqual({ readDate: '2024-02-29' })
  })
})

describe('readDateRange', () => {
  it('★ JST の日付をそのまま theearth の形 (YYYY/MM/DD) にして 1 日まるごと', () => {
    expect(readDateRange('2026-12-01')).toEqual({ from: '2026/12/01 00:00', to: '2026/12/01 23:59' })
  })
})

describe('pruneAlcUploadRecentMemo', () => {
  const now = new Date('2026-12-21T03:00:00Z')
  it('2 日以内だけ残し、期限切れ・読めない日時・undefined は捨てる', () => {
    const fresh = new Date(now.getTime() - ALC_UPLOAD_RECENT_MEMO_TTL_MS + 1).toISOString()
    const stale = new Date(now.getTime() - ALC_UPLOAD_RECENT_MEMO_TTL_MS).toISOString()
    expect(pruneAlcUploadRecentMemo({ a: fresh, b: stale, c: 'x' }, now)).toEqual({ a: fresh })
    expect(pruneAlcUploadRecentMemo(undefined, now)).toEqual({})
  })
})

function deps(over: Partial<AlcUploadRecentDeps> = {}) {
  const listOperations = vi.fn(over.listOperations ?? (async () => [op(1)]))
  const batches: DtakoAlcUploadItem[][] = []
  const uploadBatch = vi.fn(
    over.uploadBatch ??
      (async (items: DtakoAlcUploadItem[]) => {
        batches.push(items)
        return items.map(() => ({ ok: true }))
      }),
  )
  return { d: { listOperations, uploadBatch }, batches, listOperations, uploadBatch }
}

describe('runAlcUploadRecent', () => {
  const now = new Date('2026-12-21T03:00:00Z')

  it('★ 指定日の条件で列挙し、ope_no/start_ope で取り込み、取り込めたものを覚える', async () => {
    const { d, listOperations, batches } = deps()
    const r = await runAlcUploadRecent(d, '2026-12-20', now, undefined)
    expect(listOperations).toHaveBeenCalledWith({ from: '2026/12/20 00:00', to: '2026/12/20 23:59' })
    expect(batches).toEqual([[{ opeNo: op(1).operationNo, startOpe: '2026/12/21 6:12:34' }]])
    expect(r).toEqual({
      memo: { [op(1).operationNo]: now.toISOString() },
      listed: 1,
      skipped: 0,
      uploaded: 1,
      failed: 0,
    })
  })

  it('★ 覚えにある運行は飛ばす (同じ運行NO の 2 行目も 1 回)', async () => {
    const { d, batches } = deps({ listOperations: async () => [op(1), op(2), op(2)] })
    const memo = { [op(1).operationNo]: new Date(now.getTime() - 3600_000).toISOString() }
    const r = await runAlcUploadRecent(d, '2026-12-21', now, memo)
    expect(batches).toEqual([[{ opeNo: op(2).operationNo, startOpe: op(2).startDateTime }]])
    expect(r).toMatchObject({ listed: 3, skipped: 1, uploaded: 1, failed: 0 })
    expect(Object.keys(r.memo).sort()).toEqual([op(1).operationNo, op(2).operationNo])
  })

  it('全部覚えにあれば uploadBatch を呼ばない', async () => {
    const { d, uploadBatch } = deps()
    const r = await runAlcUploadRecent(d, '2026-12-21', now, { [op(1).operationNo]: now.toISOString() })
    expect(uploadBatch).not.toHaveBeenCalled()
    expect(r).toMatchObject({ listed: 1, skipped: 1, uploaded: 0, failed: 0 })
  })

  it('★ 45 件は 20 / 20 / 5 に分けて渡す', async () => {
    const ops = Array.from({ length: 45 }, (_, i) => op(i))
    const { d, batches } = deps({ listOperations: async () => ops })
    const r = await runAlcUploadRecent(d, '2026-12-21', now, undefined)
    expect(batches.map((b) => b.length)).toEqual([20, 20, 5])
    expect(batches.flat().map((i) => i.opeNo)).toEqual(ops.map((o) => o.operationNo))
    expect(r).toMatchObject({ listed: 45, uploaded: 45, failed: 0 })
  })

  it('★ 失敗は覚えず数えて続ける。文面の運行NO は伏せ、最初の失敗だけ残す', async () => {
    const ops = Array.from({ length: 22 }, (_, i) => op(i))
    const { d } = deps({
      listOperations: async () => ops,
      uploadBatch: async (items) =>
        items.map((it, i) =>
          i === 1 ? { ok: false, error: `zip 取得失敗 ${it.opeNo}` } : i === 2 ? { ok: false } : { ok: true },
        ),
    })
    const r = await runAlcUploadRecent(d, '2026-12-21', now, undefined)
    expect(r.uploaded).toBe(19)
    expect(r.failed).toBe(3)
    expect(r.error).toBe('取り込めませんでした (2 件目): zip 取得失敗 <運行NO>')
    expect(r.memo[ops[1].operationNo]).toBeUndefined()
    expect(r.memo[ops[2].operationNo]).toBeUndefined()
    expect(r.memo[ops[21].operationNo]).toBeUndefined()
    expect(r.memo[ops[0].operationNo]).toBe(now.toISOString())
    expect(r.memo[ops[20].operationNo]).toBe(now.toISOString())
  })

  it('失敗の理由が無くても文面は作る', async () => {
    const { d } = deps({ uploadBatch: async () => [{ ok: false }] })
    const r = await runAlcUploadRecent(d, '2026-12-21', now, undefined)
    expect(r).toMatchObject({ uploaded: 0, failed: 1, error: '取り込めませんでした (1 件目): ' })
  })

  it('セッション切れで results が短ければ、残りは失敗に数えて覚えない', async () => {
    const { d } = deps({
      listOperations: async () => [op(1), op(2), op(3)],
      uploadBatch: async () => [{ ok: true }],
    })
    const r = await runAlcUploadRecent(d, '2026-12-21', now, undefined)
    expect(r).toMatchObject({ uploaded: 1, failed: 2, error: '取り込めませんでした (2 件目): セッション切れで打ち切りました' })
    expect(Object.keys(r.memo)).toEqual([op(1).operationNo])
  })

  it('★ 一覧が取れなければ取り込まず error (listed/skipped は null、覚えは前のまま)', async () => {
    const { d, uploadBatch } = deps({
      listOperations: async () => {
        throw new Error('timeout 26122106123400000000001')
      },
    })
    const memo = { [op(1).operationNo]: now.toISOString() }
    const r = await runAlcUploadRecent(d, '2026-12-21', now, memo)
    expect(uploadBatch).not.toHaveBeenCalled()
    expect(r).toEqual({
      memo,
      listed: null,
      skipped: null,
      uploaded: 0,
      failed: 0,
      error: '運行一覧 (F-DES1010) を取れませんでした: timeout <運行NO>',
    })
  })

  it('一覧の失敗が Error でなくても文面にする', async () => {
    const { d } = deps({
      listOperations: async () => {
        throw 'boom'
      },
    })
    const r = await runAlcUploadRecent(d, '2026-12-21', now, undefined)
    expect(r.error).toBe('運行一覧 (F-DES1010) を取れませんでした: boom')
  })
})
