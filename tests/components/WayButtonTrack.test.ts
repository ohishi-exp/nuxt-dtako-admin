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
const Panel = { name: 'EventSpeedMapPanel', props: ['status', 'errorMessage', 'segments', 'speedPoints', 'range'], template: '<div />' }

describe('WayButtonTrack', () => {
  it('押してから切るまでの GPS と速度だけを地図パネルに渡す', async () => {
    const zip = new JSZip()
    zip.file('a/a.inf', 'x')
    const blob = await zip.generateAsync({ type: 'blob' })
    vi.stubGlobal('$fetch', vi.fn(async () => blob))
    const at = (s: number) => ({ ts: T + s, lat: 35 + s / 1e5, lon: 139 })
    __setMockResult({
      header: null, inf: null, distance_total_m: null, events: [], warnings: [],
      gps: [at(0), at(60), at(120), at(181), at(240)],
      speed: [0, 60, 100, 181, 240].map(s => ({ record_start_ts: T, offset_secs: s, speed_kmh: 70 })),
    })
    const w = mount(WayButtonTrack, {
      props: { operationNo: '2601050500000000000101', start: '2026-01-05 09:01:00', end: '2026-01-05 09:03:00' },
      global: { stubs: { EventSpeedMapPanel: Panel } },
    })
    await vi.waitFor(async () => {
      await flushPromises()
      expect(w.findComponent(Panel).props('status')).toBe('ready')
    })
    const p = w.findComponent(Panel).props()
    expect(p.range).toEqual({ fromTs: T + 60, toTs: T + 181 })
    expect(p.segments.map((s: { from: { ts: number }, to: { ts: number } }) => [s.from.ts - T, s.to.ts - T])).toEqual([[60, 120], [120, 181]])
    expect(p.speedPoints.map((s: { offset_secs: number }) => s.offset_secs)).toEqual([60, 100, 181])
  })
})
