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
  const w = mount(WayButtonsPage, { global: { stubs: { ...NUXT_UI_PAGE_STUBS, WayButtonTrack: { props: ['operationNo', 'start', 'end'], template: '<div data-test="panel" @click="$emit(\'close\')">{{ operationNo }} {{ start }} {{ end }}</div>' }, UInput: { props: ['modelValue', 'type'], emits: ['update:modelValue'], template: '<input :type="type" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)">' }, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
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
    expect(w.find('[data-test="summary"]').text()).toMatch(/調べた運行 1 件 ・ 確認候補 1 回\s*・ これから調べる運行 1 件\s*・ 生データを取れていない運行 1 件/)
    const rows = w.findAll('tbody tr')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.findAll('td').map(td => td.text().replace(/\s+/g, ' '))).toEqual([
      '2026-01-05 09:01:40', '山田 太郎・12', '専用', '62 km/h', '80 km/h', '1分39秒', '経路 押した地点', '詳細', '確認済み 誤検知',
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
    const w = await open(async (url?: string, opts?: { body?: any }) => {
      if (url!.endsWith('/review')) {
        if (fail) throw new Error('保存できません')
        sent.push(opts!.body)
        const { status, note, ...target } = opts!.body
        return { review: status && { ...target, status, note, reviewed_by: 'a@example.com', reviewed_at: '2026-01-06T00:00:00Z' } }
      }
      return { month: '2026-01', highway_year: 2025, reviews: [], operations: [{ ...op, driver_cds: ['11'], ways: [way('candidate', 98.5)] }] }
    })
    const target = { operation_no: op.operation_no, button: '専用', start: '2026-01-05 09:01:40' }
    const counts = () => ['open', 'confirmed', 'false_positive'].map(k => w.find(`[data-test="tab-${k}"]`).text().match(/\d+/)![0]).join()
    const press = async (name: string) => {
      await w.find(`[data-test="${name}"]`).trigger('click')
      await flushPromises()
    }
    expect(counts()).toBe('1,0,0')

    await press('false-positive')
    expect(counts()).toBe('0,0,1')
    expect(w.findAll('tbody tr')).toHaveLength(0)

    await press('tab-false_positive')
    vi.stubGlobal('prompt', () => '西名阪')
    await press('note')
    expect(w.find('[data-test="review"]').text()).toMatch(/^西名阪\s+\(a@example.com 2026\/1\/6 9:00:00\)$/)

    fail = true
    await press('confirm')
    expect(w.find('[data-test="save-error"]').text()).toBe('保存できません')
    expect(counts()).toBe('0,0,1')

    fail = false
    await press('confirm')
    expect(counts()).toBe('0,1,0')
    await press('tab-confirmed')
    await press('reopen')
    expect(counts()).toBe('1,0,0')
    expect(sent).toEqual([
      { ...target, status: 'false_positive', note: '' },
      { ...target, status: 'false_positive', note: '西名阪' },
      { ...target, status: 'confirmed', note: '西名阪' },
      { ...target, status: null, note: '' },
    ])
  })

  it('読めなければ理由を出し、0 件とは出さない', async () => {
    const w = await open(async () => { throw new Error('boom') })
    expect(w.find('[data-test="error"]').text()).toBe('boom')
    expect(w.find('[data-test="summary"]').exists()).toBe(false)
  })
})
