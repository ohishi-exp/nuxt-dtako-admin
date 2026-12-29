import { describe, it, expect, vi, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { NUXT_UI_PAGE_STUBS } from '../helpers/stubs'

vi.mock('~/utils/api', () => ({
  currentAccessToken: vi.fn(() => 'dummy-token'),
  getDrivers: vi.fn(async () => [{ driver_cd: '11', driver_name: '山田 太郎' }]),
}))

import WayButtonsPage from '~/pages/way-buttons.vue'

afterEach(() => { vi.unstubAllGlobals() })

const way = (verdict: string, over: number) => ({
  button: '専用', start: '2026-01-05 09:01:40', end: '2026-01-05 09:03:40', verdict,
  start_kmh: 62.4, max_kmh: 80.1, off_route_over_secs: over, lat: 35, lon: 139,
})
const op = { operation_no: '2601050500000000000101', started_at: '2026-01-05 05:00:00', error: null }

async function open(fetch: (url?: string, opts?: { body?: unknown }) => Promise<unknown>) {
  vi.stubGlobal('$fetch', vi.fn(fetch))
  const w = mount(WayButtonsPage, { global: { stubs: { ...NUXT_UI_PAGE_STUBS, WayButtonRoadsMap: { props: ['remembered', 'detected'], template: '<div data-test="roads-map" @click="$emit(\'close\')">{{ JSON.stringify([remembered, detected]) }}</div>' }, WayButtonTrack: { props: ['operationNo', 'start', 'end', 'nextOperationNo', 'roads'], template: '<div :data-roads="JSON.stringify(roads)" :data-next="nextOperationNo"><div data-test="panel" @click="$emit(\'close\')">{{ operationNo }} {{ start }} {{ end }}</div><slot name="header" /><slot /></div>' }, UInput: { props: ['modelValue', 'type'], emits: ['update:modelValue'], template: '<input :type="type" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
  await flushPromises()
  return w
}

describe('/way-buttons', () => {
  it('確認候補だけを並べ、取れていない運行は理由つきで分けて出す', async () => {
    const w = await open(async () => ({
      month: '2026-01',
      highway_year: 2025,
      reviews: [],
      operations: [
        { ...op, driver_cds: ['11', '12'], ways: [way('candidate', 98.5), way('ok', 0), way('record', 2)] },
        { ...op, operation_no: '2', driver_cds: ['13'], ways: null, error: '一覧にありません' },
        { ...op, operation_no: '3', driver_cds: ['13'], ways: null },
      ],
    }))
    expect(w.find('[data-test="summary"]').text()).toMatch(/調べた運行 1 件 ・ 確認候補 1 回\s*・ アウト 0 回\s*・ これから調べる運行 1 件\s*・ 生データを取れていない運行 1 件/)
    const rows = w.findAll('tbody tr')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.findAll('td').map(td => td.text().replace(/\s+/g, ' '))).toEqual([
      '2026-01-05 09:01:40', '山田 太郎・12', '専用', '62 km/h', '80 km/h', '1分39秒', '経路 押した地点', '詳細', '確認済み誤検知要記憶無視',
    ])
    expect(rows[0]!.findAll('a').map(a => a.attributes('href'))).toEqual([
      'https://www.google.com/maps?q=35,139', `/operations/${op.operation_no}`,
    ])
    expect(w.find('[data-test="panel"]').exists()).toBe(false)
    await rows[0]!.find('[data-test="track"]').trigger('click')
    expect(w.find('[data-test="panel"]').text()).toBe(`${op.operation_no} 2026-01-05 09:01:40 2026-01-05 09:03:40`)
    await w.find('[data-test="panel"]').trigger('click')
    expect(w.find('[data-test="panel"]').exists()).toBe(false)
    expect(w.find('details').text()).toContain('13: 一覧にありません')
    expect(w.text()).toContain('2026 年以降に開通した専用道')
  })

  it('「今すぐ調べる」は選んだ日だけを渡して始め、断られたら理由を出す', async () => {
    const calls: [string, unknown][] = []
    let refuse = false
    const w = await open(async (url?: string, opts?: { body?: unknown }) => {
      calls.push([url!, opts?.body])
      if (refuse) throw new Error('いま調べている最中です')
      return { month: '2026-01', highway_year: 2025, reviews: [], operations: [] }
    })
    await w.find('[data-test="run"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toEqual(['/restraint-api/net780-ways/run', { date: undefined }])
    expect(w.find('[data-test="run-message"]').text()).toContain('調べ始めました')

    await w.find('input[type="date"]').setValue('2026-01-17')
    refuse = true
    await w.find('[data-test="run"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toEqual(['/restraint-api/net780-ways/run', { date: '2026-01-17' }])
    expect(w.find('[data-test="run-message"]').text()).toBe('いま調べている最中です')
  })

  it('確認済み・誤検知を付けると区分が移り、後から直せて、未確認にも戻せる', async () => {
    const sent: unknown[] = []
    let fail = false
    let saved: unknown[] = []
    const w = await open(async (url?: string, opts?: { body?: any }) => {
      if (url!.endsWith('/review')) {
        if (fail) throw new Error('保存できません')
        sent.push(opts!.body)
        const { status, note, ...target } = opts!.body
        const review = status && { ...target, status, note, reviewed_by: 'a@example.com', reviewed_at: '2026-01-06T00:00:00Z' }
        saved = review ? [review] : []
        return { review }
      }
      return { month: '2026-01', highway_year: 2025, reviews: saved, operations: [{ ...op, driver_cds: ['11'], ways: [way('candidate', 98.5)] }] }
    })
    const target = { operation_no: op.operation_no, button: '専用', start: '2026-01-05 09:01:40' }
    const counts = () => ['open', 'confirmed', 'false_positive', 'remember', 'ignore'].map(k => w.find(`[data-test="tab-${k}"]`).text().match(/\d+/)![0]).join()
    const press = async (name: string) => {
      await w.find(`[data-test="${name}"]`).trigger('click')
      await flushPromises()
    }
    expect(counts()).toBe('1,0,0,0,0')

    await press('false_positive')
    expect(counts()).toBe('0,0,1,0,0')
    expect(w.findAll('tbody tr')).toHaveLength(0)

    await press('tab-false_positive')
    vi.stubGlobal('prompt', () => '西名阪')
    await press('note')
    expect(w.find('[data-test="review"]').text()).toMatch(/^西名阪\s+\(a@example.com 2026\/1\/6 9:00:00\)$/)

    fail = true
    await press('confirmed')
    expect(w.find('[data-test="save-error"]').text()).toBe('保存できません')
    expect(counts()).toBe('0,0,1,0,0')

    fail = false
    await press('confirmed')
    expect(counts()).toBe('0,1,0,0,0')
    await press('tab-confirmed')
    await press('reopen')
    expect(counts()).toBe('1,0,0,0,0')
    expect(sent).toEqual([
      { ...target, status: 'false_positive', note: '' },
      { ...target, status: 'false_positive', note: '西名阪' },
      { ...target, status: 'confirmed', note: '西名阪' },
      { ...target, status: null, note: '' },
    ])
  })

  it('モーダルでは ↑↓ で前後の候補へ、A/S/D/F で印を付けて次へ進み、↑ で戻って G/H で直せる', async () => {
    const sent: unknown[] = []
    let fail = false
    const w = await open(async (url?: string, opts?: { body?: any }) => {
      if (!url!.endsWith('/review')) return { month: '2026-01', highway_year: 2025, reviews: [], operations: ['1', '2', '3'].map(operation_no => ({ ...op, operation_no, driver_cds: ['11'], ways: [way('candidate', 9)] })) }
      if (fail) throw new Error('保存できません')
      const { operation_no, status, note } = opts!.body
      sent.push([operation_no, status, note])
      return { review: status && { ...opts!.body, reviewed_by: null, reviewed_at: '2026-01-06T00:00:00Z' } }
    })
    const key = async (code: string, init = {}) => {
      const e = new KeyboardEvent('keydown', { code, cancelable: true, ...init })
      window.dispatchEvent(e)
      await flushPromises()
      return e.defaultPrevented
    }
    const now = () => ['opened', 'opened-review'].map(k => w.find(`[data-test="${k}"]`).text().replace(/\s+/g, ' ')).join(' ')
    // 閉じている間は何もしない
    expect(await key('KeyA')).toBe(false)
    expect(sent).toEqual([])

    await w.findAll('[data-test="track"]')[0]!.trigger('click')
    expect(now()).toBe('1 / 3山田 太郎2026-01-05 09:01:40 〜 09:03:40「専用」最高 80 km/h65km/h 超 9秒 未確認')
    await key('ArrowUp')
    expect(now()).toContain('1 / 3')
    expect(w.find('[data-next]').attributes('data-next')).toBe('2')
    await key('ArrowDown')
    expect(w.find('[data-test="panel"]').text()).toMatch(/^2 /)
    // 押しっぱなし・Ctrl+A・未確認へのメモ (印がまだ無い) では動かない
    await key('ArrowDown', { repeat: true })
    expect(await key('KeyA', { ctrlKey: true })).toBe(false)
    await key('KeyG')
    expect(now()).toContain('2 / 3')
    expect(sent).toEqual([])

    fail = true
    await key('KeyS')
    expect(w.find('[data-test="opened-error"]').text()).toBe('保存できません')
    expect(now()).toContain('2 / 3')

    fail = false
    await key('KeyS')
    expect(now()).toContain('3 / 3')
    // 一覧から消えた候補にも戻れる
    await key('ArrowUp')
    expect(now()).toMatch(/^2 \/ 3.*誤検知$/)
    vi.stubGlobal('prompt', () => '西名阪')
    await key('KeyG')
    expect(now()).toMatch(/^2 \/ 3.*誤検知 西名阪$/)
    await key('KeyH')
    expect(now()).toMatch(/^2 \/ 3.*未確認$/)
    await key('KeyA')
    await key('KeyD')
    // 最後の候補に付けたら閉じる
    expect(w.find('[data-test="opened"]').exists()).toBe(false)
    expect(sent).toEqual([['2', 'false_positive', ''], ['2', 'false_positive', '西名阪'], ['2', null, ''], ['2', 'confirmed', ''], ['3', 'remember', '']])
    w.unmount()
  })

  it('北海道で押した操作は印が無くても「無視」に入り、印を付ければそちらに移る。青森は未確認', async () => {
    const at = (lat: number | null, lon: number, operation_no: string) => ({ ...op, operation_no, driver_cds: ['11'], ways: [{ ...way('candidate', 9), lat, lon }] })
    const w = await open(async (url?: string, opts?: { body?: any }) => url!.endsWith('/review')
      ? { review: { ...opts!.body, reviewed_by: null, reviewed_at: '2026-01-06T00:00:00Z' } }
      : { month: '2026-01', highway_year: 2025, reviews: [], operations: [at(43.06, 141.35, '1'), at(41.43, 140.11, '2'), at(41.53, 140.91, '3'), at(41.25, 140.34, '4'), at(null, 0, '5')] })
    const count = (k: string) => w.find(`[data-test="tab-${k}"]`).text().match(/\d+/)![0]
    expect([count('open'), count('ignore')]).toEqual(['3', '2'])
    await w.find('[data-test="tab-ignore"]').trigger('click')
    await w.find('[data-test="track"]').trigger('click')
    expect(w.find('[data-test="opened-review"]').text()).toBe('無視 (北海道のため自動)')
    await w.find('[data-test="confirmed"]').trigger('click')
    await flushPromises()
    expect([count('confirmed'), count('ignore')]).toEqual(['1', '1'])
    w.unmount()
  })

  it('乗務員CD が 0 の運行は「無視」に入り、アウトに数えない。2 人のうち 1 人でも分かれば数える', async () => {
    const by = (operation_no: string, driver_cds: string[]) => ({ ...op, operation_no, driver_cds, ways: [{ ...way('candidate', 9), judge: 'out' }] })
    const w = await open(async () => ({ month: '2026-01', highway_year: 2025, reviews: [], operations: [by('1', ['0']), by('2', ['0', '11']), by('3', ['11'])] }))
    expect(w.find('[data-test="outs"]').text()).toBe('アウト 2 回')
    await w.find('[data-test="tab-ignore"]').trigger('click')
    expect(w.findAll('[data-test="auto"]').map(p => p.text())).toEqual(['乗務員CD が 0 のため自動'])
    w.unmount()
  })

  it('道路データでもアウトの「要記憶」は「記憶済み」に移る。「誤検知」は確かめる道のリンクか、食い違いを出す', async () => {
    const ops = [['1', 'remember', 'unknown', []], ['2', 'remember', 'out', ['国道A']], ['3', 'remember', 'ok', []], ['4', 'false_positive', 'out', ['国道A', '国道B']], ['5', 'false_positive', 'out', []], ['6', 'false_positive', 'ok', []]] as const
    const w = await open(async () => ({
      month: '2026-01', highway_year: 2025,
      reviews: ops.map(([operation_no, status]) => ({ operation_no, button: '専用', start: '2026-01-05 09:01:40', status, note: '', reviewed_by: 'a', reviewed_at: '2026-01-06T00:00:00Z' })),
      operations: ops.map(([operation_no, , data_judge, unspecified_roads]) => ({ ...op, operation_no, driver_cds: ['11'], ways: [{ ...way('candidate', 9), judge: 'out', data_judge, unspecified_roads }] })),
    }))
    const label = (k: string) => w.find(`[data-test="tab-${k}"]`).text()
    const notes = () => w.findAll('[data-test="review"]').map(r => r.text().replace(/^.*?\)\s*/, '').replace(/\s+/g, ' '))
    expect([label('remember'), label('remembered')]).toEqual(['要記憶 (2)', '記憶済み (1)'])
    expect(w.find('[data-test="outs"]').text()).toBe('アウト 3 回')
    expect(w.find('[data-test="verify-roads"]').text()).toBe('道の検証 (2)')
    await w.find('[data-test="tab-remember"]').trigger('click')
    expect(notes()).toEqual(['', '道路データの制限速度では押してよい道 (印を優先)'])
    await w.find('[data-test="tab-false_positive"]').trigger('click')
    expect(notes()).toEqual(['道の検証: 国道A国道B', '道路データの制限速度ではアウト (印を優先)', ''])
    expect(w.find('[data-test="roads-to-decide"] a').attributes('href')).toBe(`/way-button-roads?road=${encodeURIComponent('国道A')}`)
    w.unmount()
  })

  it('記憶済みの道と、その道で自動検知した場所を 1 枚の地図に出す。経路には自分以外の記憶済みの道を重ねる', async () => {
    const road = (operation_no: string, lat: number) => ({ operation_no, button: '専用', start: '2026-01-05 09:01:40', note: '国道', driver_cds: ['11'], points: [[0, lat, 131, 0], [60, lat, 131.1, 70]] })
    const line = (lat: number) => [{ lat, lng: 131 }, { lat, lng: 131.1 }]
    const w = await open(async () => ({
      month: '2026-01', highway_year: 2025, reviews: [], remembered: [road('1', 34), road('9', 35)],
      operations: [
        { ...op, operation_no: '1', driver_cds: ['11'], ways: [way('candidate', 9)] },
        { ...op, operation_no: '2', driver_cds: ['11'], ways: [{ ...way('candidate', 9), judge: 'out' }] },
      ],
    }))
    await w.find('[data-test="roads"]').trigger('click')
    const [remembered, detected] = JSON.parse(w.find('[data-test="roads-map"]').text())
    expect(remembered).toMatchObject([{ lat: 34, lng: 131, text: '要記憶: 2026-01-05 09:01:40 山田 太郎「専用」 国道', paths: [line(34)] }, { lat: 35 }])
    expect(detected).toEqual([{ lat: 35, lng: 139, text: '自動検知: 2026-01-05 09:01:40 山田 太郎「専用」 最高 80 km/h' }])
    await w.find('[data-test="roads-map"]').trigger('click')
    expect(w.find('[data-test="roads-map"]').exists()).toBe(false)

    await w.find('[data-test="track"]').trigger('click') // 運行 1 を開く
    expect(JSON.parse(w.find('[data-roads]').attributes('data-roads')!)).toEqual([line(35)])
    w.unmount() // 開いたままだと、次のテストのキーを拾う
  })

  it('自動の区分は理由つきで入り、人の印が先。「要記憶」を付けると、閉じた後に読み直してほかの候補へ効かせる', async () => {
    const saved = new Map<string, unknown>()
    let remembered = false
    const load = () => ({
      month: '2026-01', highway_year: 2025, reviews: [...saved.values()],
      operations: [
        { ...op, operation_no: '1', driver_cds: ['11'], ways: [{ ...way('candidate', 9), judge: 'unknown' }] },
        { ...op, operation_no: '2', driver_cds: ['11'], ways: [{ ...way('candidate', 9), judge: remembered ? 'out' : 'unknown' }] },
        { ...op, operation_no: '3', driver_cds: ['11'], ways: [{ ...way('candidate', 9), judge: 'ok' }] },
      ],
    })
    const mark = (operation_no: string, status: string) => ({ operation_no, button: '専用', start: '2026-01-05 09:01:40', status, note: '', reviewed_by: null, reviewed_at: '2026-01-06T00:00:00Z' })
    let loads = 0
    const w = await open(async (url?: string, opts?: { body?: any }) => {
      if (url!.endsWith('/review')) {
        const { operation_no: no, status } = opts!.body
        remembered ||= status === 'remember'
        saved.set(no, mark(no, status))
        return { review: saved.get(no) }
      }
      loads++
      return load()
    })
    const count = (k: string) => w.find(`[data-test="tab-${k}"]`).text().match(/\d+/)![0]
    const click = async (sel: string) => { await w.find(sel).trigger('click'); await flushPromises() }
    expect(['open', 'confirmed', 'false_positive'].map(count)).toEqual(['2', '0', '1'])
    await click('[data-test="tab-false_positive"]')
    expect(w.find('[data-test="auto"]').text()).toBe('押してよい道だけで超えたため自動')
    expect(w.find('[data-test="outs"]').text()).toBe('アウト 0 回')
    expect(w.find('[data-test="outs-by-driver"]').exists()).toBe(false)

    await click('[data-test="tab-open"]')
    expect(w.find('[data-test="auto"]').text()).toBe('近くに主な道が見つからない所で超えています (新しい専用道かもしれません)')
    await click('[data-test="track"]')
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyD' }))
    await flushPromises()
    expect(loads).toBe(1) // 開いている間は読み直さない
    await click('[data-test="panel"]')
    expect(loads).toBe(2)
    expect(['open', 'confirmed', 'remember'].map(count)).toEqual(['0', '1', '1'])
    await click('[data-test="tab-confirmed"]')
    expect(w.find('[data-test="auto"]').text()).toBe('制限 65km/h 以下の道で超えたため自動')
    expect(w.find('[data-test="outs"]').text()).toBe('アウト 2 回')
    expect(w.find('[data-test="outs-by-driver"] li').text()).toBe('山田 太郎 2 回')

    await click('[data-test="false_positive"]')
    expect(count('false_positive')).toBe('2')
    expect(loads).toBe(3) // 「誤検知」もほかの候補に効くので読み直す
  })

  it('モーダルに 1 秒とどまった運行だけ、後からの編集を比べて出す。比べ終えた運行は読み直さず、失敗は開き直すと読み直す', async () => {
    vi.useFakeTimers()
    const read: string[] = []
    const s = (name: string, a: string, b: string) => [name, `2026-01-05 ${a}`, `2026-01-05 ${b}`]
    const answers: Record<string, unknown[]> = {
      1: [
        { kind: 'changed', origin: s('専用', '09:00:00', '09:30:00'), now: s('高速', '09:00:00', '09:30:00') },
        { kind: 'removed', origin: s('降し', '10:00:00', '10:10:00'), now: null },
        { kind: 'added', origin: null, now: s('積み', '11:00:00', '11:10:00') },
        { kind: 'moving', origin: null, now: s('休憩', '12:00:00', '13:00:00'), moving_secs: 600 },
      ],
      3: [],
    }
    const w = await open(async (url?: string, opts?: { query?: any }) => {
      if (!url!.endsWith('/edits')) return { month: '2026-01', highway_year: 2025, reviews: [], operations: ['1', '2', '3', '4'].map(operation_no => ({ ...op, operation_no, driver_cds: ['11'], ways: [way('candidate', 9)] })) }
      const no = opts!.query.operation_no as string
      read.push(no)
      if (!answers[no]) throw new Error('読めません')
      return { edits: answers[no] }
    })
    const show = async (i: number, ms: number) => {
      await w.findAll('[data-test="track"]')[i]!.trigger('click')
      await vi.advanceTimersByTimeAsync(ms)
      await flushPromises()
      return w.find('[data-test="edits"]').text()
    }
    expect(await show(0, 999)).toContain('確認中')
    expect(await show(1, 999)).toContain('確認中')
    expect(read).toEqual([])
    expect(await show(0, 1000)).toContain('4 件')
    expect(w.findAll('[data-test="edits"] li').map(li => li.text())).toEqual([
      '「専用」01-05 09:00:00 〜 01-05 09:30:00 → 「高速」01-05 09:00:00 〜 01-05 09:30:00',
      '「降し」01-05 10:00:00 〜 01-05 10:10:00 が消えている',
      '「積み」01-05 11:00:00 〜 01-05 11:10:00 は車載器の記録に無い',
      '「休憩」01-05 12:00:00 〜 01-05 13:00:00 の間に 10分0秒 動いている',
    ])
    expect(await show(2, 1000)).toContain('見つかりません')
    expect(await show(3, 1000)).toContain('比べられませんでした (読めません')
    await show(0, 1000)
    await show(3, 1000)
    expect(read).toEqual(['1', '3', '4', '4'])
    w.unmount()
    vi.useRealTimers()
  })

  it('読めなければ理由を出し、0 件とは出さない', async () => {
    const w = await open(async () => { throw new Error('boom') })
    expect(w.find('[data-test="error"]').text()).toBe('boom')
    expect(w.find('[data-test="summary"]').exists()).toBe(false)
  })
})
