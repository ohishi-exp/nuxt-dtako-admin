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

async function open(fetch: () => Promise<unknown>) {
  vi.stubGlobal('$fetch', vi.fn(fetch))
  const w = mount(WayButtonsPage, { global: { stubs: { ...NUXT_UI_PAGE_STUBS, UInput: true, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
  await flushPromises()
  return w
}

describe('/way-buttons', () => {
  it('確認候補だけを並べ、取れていない運行は理由つきで分けて出す', async () => {
    const w = await open(async () => ({
      month: '2026-01',
      highway_year: 2025,
      operations: [
        { ...op, driver_cds: ['11', '12'], ways: [way('candidate', 98.5), way('ok', 0), way('record', 2)] },
        { ...op, operation_no: '2', driver_cds: ['13'], ways: null, error: '一覧にありません' },
        { ...op, operation_no: '3', driver_cds: ['13'], ways: null },
      ],
    }))
    expect(w.find('[data-test="summary"]').text()).toMatch(/調べた運行 1 件 ・ 確認候補 1 回\s*・ これから調べる運行 1 件\s*・ 生データを取れていない運行 1 件/)
    const rows = w.findAll('tbody tr')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.findAll('td').map(td => td.text())).toEqual([
      '2026-01-05 09:01:40', '山田 太郎・12', '専用', '62 km/h', '80 km/h', '1分39秒', '地図', '詳細',
    ])
    expect(rows[0]!.findAll('a').map(a => a.attributes('href'))).toEqual([
      'https://www.google.com/maps?q=35,139', `/operations/${op.operation_no}`,
    ])
    expect(w.find('details').text()).toContain('13: 一覧にありません')
    expect(w.text()).toContain('2026 年以降に開通した専用道')
  })

  it('読めなければ理由を出し、0 件とは出さない', async () => {
    const w = await open(async () => { throw new Error('boom') })
    expect(w.find('[data-test="error"]').text()).toBe('boom')
    expect(w.find('[data-test="summary"]').exists()).toBe(false)
  })
})
