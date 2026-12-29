import { describe, it, expect, vi, afterEach } from 'vitest'
import { reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'
import { NUXT_UI_PAGE_STUBS } from '../helpers/stubs'

vi.mock('~/utils/api', () => ({
  currentAccessToken: vi.fn(() => 'dummy-token'),
  getDrivers: vi.fn(async () => []),
}))
// 地図の描画は Google に任せる (ここでは一覧・リンク・決定だけを見る)
const route = reactive({ query: {} as { road?: string } })
mockNuxtImport('useRoute', () => () => route)
mockNuxtImport('useRouter', () => () => ({ replace: async (to: { query: { road: string } }) => { route.query = to.query } }))
mockNuxtImport('useGoogleMap', () => () => ({ ensureMap: async () => null, loadError: ref(null) }))

import RoadsPage from '~/pages/way-button-roads.vue'

afterEach(() => { vi.unstubAllGlobals() })

const mark = (no: string, status: string, decision: object | null = null) => ({
  operation_no: no, button: '専用', start: '2026-01-05 09:01:40', status, note: '', driver_cds: ['11'], points: [[0, 34, 131, 70]], over_at: [0], merged: false, decision,
})

async function open(road?: string) {
  route.query = { road }
  const w = mount(RoadsPage, { global: { stubs: { ...NUXT_UI_PAGE_STUBS, NuxtLink: { props: ['to'], template: '<a><slot /></a>' } } } })
  await flushPromises()
  return w
}

describe('/way-button-roads', () => {
  it('道の一覧を割れ方つきで出し、?road= の道を開いて、決めた・取り消した結果を映す', async () => {
    const calls: { method?: string, query?: { road?: string }, body?: any }[] = []
    let refuse = false
    vi.stubGlobal('$fetch', vi.fn(async (_url: string, opts: any) => {
      calls.push(opts)
      if (opts.method === 'PUT') {
        if (refuse) throw new Error('一覧を読み直してください')
        const decision = opts.body.status && { status: opts.body.status, decided_by: 'a', decided_at: '2026-01-06T00:00:00Z' }
        return { road: { road: '国道B', marks: [mark('2', 'remember', decision)] } }
      }
      if (opts.query?.road) return { shapes: [{ kmh: 0, source: 0, shape: [13100000, 3400000, 1000, 0], decided: true }, { kmh: 60, source: 1, shape: [13100000, 3400000, 9000, 0], decided: false }] }
      return { version: '2026-12-29', roads: [{ road: '国道A', marks: [mark('1', 'remember'), mark('3', 'false_positive')] }, { road: '国道B', marks: [mark('2', 'remember')] }] }
    }))
    const w = await open('国道B')
    const list = () => w.findAll('[data-test="road"]').map(r => r.text().replace(/\s+/g, ' '))
    expect(list()).toEqual(['国道A要記憶 1 ・ 誤検知 1印が割れている', '国道B要記憶 1 ・ 誤検知 0未決定'])
    expect(calls.at(-1)!.query).toEqual({ road: '国道B' })
    expect(w.find('[data-test="take"]').text()).toBe('取り込む区間 0.9 km') // 制限の書いてある区間は数えない

    await w.find('[data-test="decide-out"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { road: '国道B', status: 'out', marks: [{ operation_no: '2', button: '専用', start: '2026-01-05 09:01:40' }] } })
    expect(list()[1]).toContain('アウトに決定・取り込み待ち')

    await w.find('[data-test="decide-cancel"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.body.status).toBeNull()
    expect(list()[1]).toContain('未決定')

    refuse = true
    await w.find('[data-test="decide-ok"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="error"]').text()).toContain('一覧を読み直してください')
    expect(list()[1]).toContain('未決定')
  })

  it('決める必要の無い道のリンクは、そう書いて一覧を残す', async () => {
    vi.stubGlobal('$fetch', vi.fn(async () => ({ version: null, roads: [{ road: '国道A', marks: [mark('1', 'remember')] }] })))
    const w = await open('X')
    expect(w.find('[data-test="unknown-road"]').text()).toContain('「X」は、決める必要がありません')
    expect(w.findAll('[data-test="road"]')).toHaveLength(1)
  })

  it('道を指定しなければ先頭を開く。取り込み済みの道も出し、取り消せる', async () => {
    const done = { ...mark('1', 'remember', { status: 'ok', decided_by: 'a', decided_at: 't' }), merged: true }
    vi.stubGlobal('$fetch', vi.fn(async (_url: string, opts: any) => opts.query ? { shapes: [] } : { version: null, roads: [{ road: '国道A', marks: [done] }] }))
    const w = await open()
    expect(route.query.road).toBe('国道A')
    expect(w.find('[data-test="road"]').text()).toContain('押してよい道に決定・取り込み済み')
    expect(w.find('[data-test="decide-cancel"]').exists()).toBe(true)
  })
})
