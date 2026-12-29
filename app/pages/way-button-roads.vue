<script setup lang="ts">
import { currentAccessToken, getDrivers } from '~/utils/api'
import { ONPREM_DTAKO_COMP_ID } from '~/utils/dtako-comps'
import { b64urlUtf8 } from '~/composables/useTheearthSession'
import { describeCaughtError } from '@ohishi-exp/dtako-kit'
import { roadLine, trackPaths, type TrackPoint } from '~/utils/way-button-map'

/**
 * 制限速度の書いていない道 (ふつうは 60km/h とみなしてアウト) のうち、「誤検知」の付いた道が「押してよい」例外かを地図で確かめて決める。
 * 決めた道は週 1 回、全国の道路データに取り込まれる (relay `net780-roads.ts`)。`?road=名前` でその道を開く。
 */

type Status = 'out' | 'ok'
interface Mark {
  operation_no: string
  button: string
  start: string
  status: 'remember' | 'false_positive'
  note: string
  driver_cds: string[]
  points: TrackPoint[]
  /** この道で 65km/h を超えた点の番号 */
  over_at: number[]
  /** もう道路データに取り込まれている */
  merged: boolean
  decision: { status: Status, decided_by: string | null, decided_at: string } | null
}
interface Road { road: string, marks: Mark[] }
/** `decided` = 決めると取り込まれる区間 */
interface Shape { kmh: number, source: number, shape: number[], decided: boolean }

const MARK_LABEL = { remember: '要記憶', false_positive: '誤検知' }
const STATUS_LABEL = { out: 'アウト', ok: '押してよい道' }
const TAKE_COLOR = '#9333ea'
const OVER_COLOR = '#dc2626'
const TRACK_COLOR = '#2563eb'
const LIMIT_COLOR = '#16a34a'
const REST_COLOR = '#6b7280'

const route = useRoute()
const router = useRouter()
const name = computed(() => String(route.query.road ?? ''))
const roads = ref<Road[]>([])
const version = ref<string | null>(null)
const shapes = ref<Shape[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const saving = ref(false)
const selected = ref<string | null>(null)
const driverNames = ref(new Map<string, string>())
const current = computed(() => roads.value.find(r => r.road === name.value) ?? null)

const request = <T>(opts: { query?: Record<string, string>, method?: 'PUT', body?: object } = {}) => $fetch<T>('/restraint-api/net780-ways/roads', {
  ...opts,
  headers: {
    'X-Theearth-Comp-Id': ONPREM_DTAKO_COMP_ID,
    'X-Theearth-User-B64': b64urlUtf8('viewer'),
    'Authorization': `Bearer ${currentAccessToken() ?? ''}`,
  },
})

/** 印の割れ方と、決まり方 */
function state({ marks }: Road): string {
  const decided = new Set(marks.map(m => m.decision?.status))
  if (decided.size === 1 && marks[0]!.decision) return `${STATUS_LABEL[marks[0]!.decision.status]}に決定・${marks.every(m => m.merged) ? '取り込み済み' : '取り込み待ち'}`
  if (new Set(marks.map(m => m.status)).size > 1) return '印が割れている'
  return decided.size > 1 ? '新しい印がある' : '未決定'
}
const count = (r: Road, status: Mark['status']) => r.marks.filter(m => m.status === status).length
const takeKm = computed(() => shapes.value.filter(s => s.decided).reduce((sum, s) => sum + lineKm(s), 0))
function lineKm({ shape }: Shape): number {
  let km = 0
  const cos = Math.cos(shape[1]! / 1e5 * Math.PI / 180)
  for (let i = 2; i < shape.length; i += 2) km += Math.hypot(shape[i]! * cos, shape[i + 1]!) * 1.1132 / 1000
  return km
}
const driverLabel = (cds: string[]) => cds.map(cd => driverNames.value.get(cd) ?? cd).join('・')
const googleMaps = computed(() => {
  const m = current.value?.marks[0]
  const p = m?.points[m.over_at[0]!]
  return p ? `https://www.google.com/maps?q=${p[1]},${p[2]}&t=k&z=16` : ''
})

async function loadList() {
  loading.value = true
  error.value = null
  try {
    const res = await request<{ version: string | null, roads: Road[] }>()
    roads.value = res.roads
    version.value = res.version
    if (!current.value && res.roads.length && !name.value) await router.replace({ query: { road: res.roads[0]!.road } })
  }
  catch (e) {
    error.value = describeCaughtError(e, '画面を開き直してください')
  }
  finally {
    loading.value = false
  }
}
async function loadShapes(road: string) {
  shapes.value = []
  selected.value = null
  try {
    const res = await request<{ shapes: Shape[] }>({ query: { road } })
    // 読んでいる間に別の道を開いたら、古い結果は捨てる
    if (name.value === road) shapes.value = res.shapes
  }
  catch (e) {
    if (name.value === road) error.value = describeCaughtError(e, '道を選び直してください')
  }
}
watch(() => current.value?.road, (road) => {
  error.value = null
  if (road) loadShapes(road)
})

async function decide(status: Status | null) {
  const { road, marks } = current.value!
  saving.value = true
  error.value = null
  try {
    const res = await request<{ road: Road }>({ method: 'PUT', body: { road, status, marks: marks.map(({ operation_no, button, start }) => ({ operation_no, button, start })) } })
    roads.value = roads.value.map(r => r.road === road ? res.road : r)
  }
  catch (e) {
    error.value = describeCaughtError(e, 'もう一度押してください')
  }
  finally {
    saving.value = false
  }
}

const mapEl = ref<HTMLDivElement | null>(null)
const { ensureMap, loadError } = useGoogleMap(mapEl)
let lines: google.maps.Polyline[] = []
let pins: google.maps.marker.AdvancedMarkerElement[] = []
async function draw() {
  const ready = await ensureMap()
  if (!ready) return
  const { map, markerLib } = ready
  lines.forEach(l => l.setMap(null))
  pins.forEach((p) => { p.map = null })
  lines = []
  pins = []
  if (!current.value) return
  const add = (path: google.maps.LatLngLiteral[], strokeColor: string, strokeWeight: number, strokeOpacity: number, zIndex: number, text?: string) => {
    const line = new google.maps.Polyline({ map, path, strokeColor, strokeWeight, strokeOpacity, zIndex })
    if (text) line.addListener('click', () => { selected.value = text })
    lines.push(line)
  }
  for (const s of shapes.value) {
    const [color, weight, text] = s.decided
      ? [TAKE_COLOR, 12, '取り込む区間 (制限速度の記載なし)'] as const
      : s.kmh ? [LIMIT_COLOR, 8, `制限 ${s.kmh} km/h (${s.source === 1 ? '警察' : 'OpenStreetMap'})。決めても変わりません`] as const : [REST_COLOR, 6, '制限速度の記載なし。走った操作が無いので取り込みません'] as const
    add(roadLine(s.shape), color, weight, 0.55, s.decided ? 2 : 1, text)
  }
  const bounds = new google.maps.LatLngBounds()
  for (const m of current.value.marks) {
    for (const path of trackPaths(m.points)) add(path, TRACK_COLOR, 2, 0.8, 3)
    for (const i of m.over_at) {
      const [, lat, lng, kmh] = m.points[i]!
      const text = `${MARK_LABEL[m.status]}: ${m.start} ${driverLabel(m.driver_cds)}「${m.button}」 ${Math.round(kmh)} km/h ${m.note}`
      const content = document.createElement('div')
      content.style.cssText = `width:14px;height:14px;border-radius:50%;background:${m.status === 'remember' ? OVER_COLOR : '#f59e0b'};border:2px solid #fff;box-shadow:0 1px 4px rgb(0 0 0 / .5)`
      const pin = new markerLib.AdvancedMarkerElement({ map, position: { lat, lng }, title: text, content, gmpClickable: true })
      pin.addListener('click', () => { selected.value = text })
      pins.push(pin)
      bounds.extend({ lat, lng })
    }
  }
  for (const s of shapes.value.filter(s => s.decided)) roadLine(s.shape).forEach(p => bounds.extend(p))
  if (!bounds.isEmpty()) map.fitBounds(bounds)
}
watch([() => current.value?.road, shapes], draw)

onMounted(() => {
  loadList()
  // 名前が引けなくても地図は出す (乗務員CD のまま表示)
  getDrivers().then((ds) => { driverNames.value = new Map(ds.map(d => [d.driver_cd, d.driver_name])) }).catch(() => {})
})
</script>

<template>
  <div class="p-4 lg:h-[calc(100vh-4rem)] flex flex-col">
    <div class="mb-3">
      <NuxtLink to="/way-buttons" class="text-sm text-blue-600 dark:text-blue-400 hover:underline">← 専用・高速ボタンの確認</NuxtLink>
      <h1 class="text-xl font-bold">
        道の検証
      </h1>
      <p class="text-sm text-gray-500 dark:text-gray-400">
        制限速度の指定が無い道は、法定の 60km/h とみなしてアウトにしています。「誤検知」を付けた道がその例外 (押してよい道) かを地図で確かめて決めると、週 1 回 (月曜 3:00) 全国の道路データに取り込まれ、同じ区間を走った全員の判定に効きます。
        <span v-if="version">道路データ: {{ version }}</span>
      </p>
    </div>
    <p v-if="error" class="text-sm text-red-600 dark:text-red-400 mb-2" data-test="error">
      {{ error }}
    </p>
    <p v-if="!loading && !error && !roads.length" class="text-sm" data-test="empty">
      「誤検知」の付いた、制限速度の指定が無い道はありません。
    </p>
    <div v-if="roads.length" class="flex-1 min-h-0 grid gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
      <ul class="lg:overflow-y-auto space-y-1">
        <li v-for="r in roads" :key="r.road">
          <NuxtLink
            :to="{ query: { road: r.road } }"
            class="block rounded-md border px-3 py-2"
            :class="r.road === name ? 'border-primary-500 bg-primary-50 dark:bg-primary-950' : 'border-gray-200 dark:border-gray-800'"
            data-test="road"
          >
            <span class="block font-bold">{{ r.road }}</span>
            <span class="block text-xs text-gray-500">記憶 {{ count(r, 'remember') }} ・ 誤検知 {{ count(r, 'false_positive') }}</span>
            <span class="block text-xs" :class="state(r) === '印が割れている' ? 'font-bold text-amber-600 dark:text-amber-400' : 'text-gray-500'">{{ state(r) }}</span>
          </NuxtLink>
        </li>
      </ul>
      <div class="flex flex-col min-h-[70vh] lg:min-h-0">
        <div v-if="current" class="flex flex-wrap items-center gap-2 mb-2">
          <span class="text-lg font-bold mr-2">{{ current.road }}</span>
          <span class="text-sm mr-2" data-test="take">取り込む区間 {{ takeKm.toFixed(1) }} km</span>
          <UButton size="sm" color="error" :disabled="saving" data-test="decide-out" @click="decide('out')">
            アウトとして取り込む
          </UButton>
          <UButton size="sm" color="primary" :disabled="saving" data-test="decide-ok" @click="decide('ok')">
            押してよい道として取り込む
          </UButton>
          <UButton v-if="current.marks.some(m => m.decision)" size="sm" variant="ghost" color="neutral" :disabled="saving" data-test="decide-cancel" @click="decide(null)">
            決定を取り消す
          </UButton>
          <a :href="googleMaps" target="_blank" rel="noopener" class="text-sm text-blue-600 dark:text-blue-400 hover:underline ml-auto">Google マップで開く</a>
        </div>
        <p v-else-if="name && !loading" class="text-sm mb-2" data-test="unknown-road">
          「{{ name }}」に「誤検知」の印はありません (制限速度で決まります)。
        </p>
        <p class="text-sm mb-2 min-h-5" data-test="selected">
          {{ selected ?? '線か丸を押すと内容が出ます' }}
        </p>
        <p v-if="loadError" class="text-sm text-red-600 dark:text-red-400 mb-2">
          地図を出せませんでした: {{ loadError }}
        </p>
        <div ref="mapEl" class="flex-1 min-h-0 rounded-md bg-gray-100 dark:bg-gray-800" />
        <div class="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs text-gray-600 dark:text-gray-300">
          <span><b :style="{ color: TAKE_COLOR }">━</b> 取り込む区間</span>
          <span><b :style="{ color: LIMIT_COLOR }">━</b> 制限速度の記載あり</span>
          <span><b :style="{ color: REST_COLOR }">━</b> 記載なし・走っていない</span>
          <span><b :style="{ color: TRACK_COLOR }">━</b> 走った線 (約 1 分に 1 点)</span>
          <span><b :style="{ color: OVER_COLOR }">●</b> 要記憶で 65km/h 超</span>
          <span><b style="color: #f59e0b">●</b> 誤検知で 65km/h 超</span>
        </div>
        <p class="text-xs text-gray-500 mt-1">
          出典: 「交通規制情報」(公益財団法人日本道路交通情報センター) を加工して作成、© OpenStreetMap contributors (ODbL)
        </p>
      </div>
    </div>
  </div>
</template>
