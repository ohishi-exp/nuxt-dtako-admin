import { describe, it, expect, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import JSZip from 'jszip'
import WayButtonTrack from '~/components/WayButtonTrack.vue'
import { __setMockResult, __reset } from '../mocks/net780-wasm'

afterEach(() => {
  __reset()
  vi.unstubAllGlobals()
})

const T = Date.UTC(2026, 0, 5, 9, 0, 0) / 1000
const Panel = { name: 'EventSpeedMapPanel', props: ['status', 'errorMessage', 'segments', 'speedPoints', 'range', 'limit', 'markerLabels'], emits: ['close'], template: '<div />' }
const Modal = { name: 'UModal', props: ['open'], emits: ['update:open'], template: '<div><slot name="content" /></div>' }

describe('WayButtonTrack', () => {
  it('押してから切るまでの GPS と速度だけを地図パネルに渡す', async () => {
    const zip = new JSZip()
    zip.file('a/a.inf', 'x')
    const blob = await zip.generateAsync({ type: 'blob' })
    const fetch = vi.fn(async (_url: string, _opts: { query: { operationNo: string } }) => blob)
    vi.stubGlobal('$fetch', fetch)
    const at = (s: number) => ({ ts: T + s, lat: 35 + s / 1e5, lon: 139 })
    __setMockResult({
      header: null, inf: null, distance_total_m: null, events: [], warnings: [],
      gps: [at(0), at(60), at(120), at(181), at(240)],
      speed: [0, 60, 100, 181, 240].map(s => ({ record_start_ts: T, offset_secs: s, speed_kmh: s === 100 ? 65.1 : 65 })),
    })
    const w = mount(WayButtonTrack, {
      props: { operationNo: '2601050500000000000101', start: '2026-01-05 09:01:00', end: '2026-01-05 09:03:00', nextOperationNo: '2601050500000000000202' },
      global: { stubs: { EventSpeedMapPanel: Panel, UModal: Modal } },
    })
    await vi.waitFor(async () => {
      await flushPromises()
      expect(w.findComponent(Panel).props('status')).toBe('ready')
    })
    // 出し終えたら次の運行を先に読む
    await flushPromises()
    expect(fetch.mock.calls.map(c => c[1].query.operationNo.slice(-3))).toEqual(['101', '202'])
    const p = w.findComponent(Panel).props()
    expect(p.range).toEqual({ fromTs: T + 60, toTs: T + 181 })
    expect(p.segments.map((s: { from: { ts: number }, to: { ts: number } }) => [s.from.ts - T, s.to.ts - T])).toEqual([[60, 120], [120, 181]])
    expect(p.speedPoints.map((s: { offset_secs: number }) => s.offset_secs)).toEqual([60, 100, 181])

    // 65km/h を 1 点でも超えた線だけ「超」の色
    expect(p.segments.map((s: { color: string }) => s.color)).toEqual([p.limit.over, p.limit.under])

    // モーダルの中に大きく出し、✕ でも枠の外でも閉じる
    expect(p.markerLabels).toEqual(['押した', '切った'])
    expect(w.findComponent(Modal).props('open')).toBe(true)
    w.findComponent(Panel).vm.$emit('close')
    w.findComponent(Modal).vm.$emit('update:open', false)
    expect(w.emitted('close')).toHaveLength(2)
  })
})
