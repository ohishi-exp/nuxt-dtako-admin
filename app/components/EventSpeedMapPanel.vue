<script setup lang="ts">
/**
 * `/operations/[unko_no]` の「イベント」タブ: 行選択 (複数可) → 画面右下に
 * フローティング表示する速度カラー Google Map。`Net780Map.vue` と同じローダ方式
 * (@googlemaps/js-api-loader、`/api/vid-check/map-key`、`DEMO_MAP_ID`) を踏襲するが、
 * 単色 polyline ではなく `buildSpeedColoredSegments` が算出した区間ごとの色で
 * 複数の Polyline を描画する (Google Maps の Polyline は頂点ごとのグラデーションを
 * 持てないため、隣接2点ずつのセグメントに分けて色分けする定番手法)。
 *
 * データ変換 (GPSフィルタ・時刻レンジ絞り込み・速度カラー算出) は全て呼び出し側
 * (`app/pages/operations/[unko_no].vue`) が utils で行い、このコンポーネントは
 * 地図描画に専念する (dumb component、Google Maps 描画コンポーネントは他と同様
 * unit test 対象外のため、ロジックを持ち込まないことでテスト可能な範囲を保つ)。
 */
import { Loader } from '@googlemaps/js-api-loader'
import { currentAccessToken } from '~/utils/api'
import { formatNet780Ts, buildSpeedChartData } from '~/utils/net780'
import type { SpeedColoredSegment, Net780SpeedPoint } from '~/utils/net780'
import type { Net780DataStatus } from '~/composables/useNet780OperationData'

const props = defineProps<{
  status: Net780DataStatus
  errorMessage?: string | null
  /** status==='not-found' 時、/net780 検索への導線。 */
  net780SearchLink?: string
  segments: SpeedColoredSegment[]
  /** 選択範囲内の .spd サンプル (呼び出し側で時刻範囲フィルタ済み)。Map の下に
   * 速度チャートを表示するのに使う (`/net780` ビューア・NET780タブと同じ
   * `buildSpeedChartData` を選択範囲固定で利用)。 */
  speedPoints: Net780SpeedPoint[]
  range: { fromTs: number, toTs: number } | null
  /** 渡すと「この速度を超えたか」で見る版になる: 呼び出し側の全画面モーダルいっぱいに置き、グラフに線を引き、
   *  凡例を 2 色にする (`segments` の色は呼び出し側が同じ 2 色で塗る)。既定は画面右下のフローティング。 */
  limit?: { kmh: number, over: string, under: string }
  /** 地図の開始・終了のピンに書く文字。 */
  markerLabels?: [start: string, end: string]
}>()

// --- 速度チャート (Map の下、`Net780OperationSummary.vue` と同じ描画ロジックを
// 選択範囲固定 (fixedMinTime/fixedMaxTime) で利用。シーク操作はここでは不要)。
const CHART_WIDTH = 380
const CHART_HEIGHT = 96
const CHART_PADDING = 6

const chartData = computed(() => {
  if (!props.range) return null
  return buildSpeedChartData(
    props.speedPoints,
    CHART_WIDTH,
    CHART_HEIGHT,
    CHART_PADDING,
    300,
    props.range.fromTs,
    props.range.toTs,
  )
})

/** グラフの中の制限速度の線の高さ (viewBox 座標)。一度も超えていなければ引かない。 */
const limitY = computed(() => {
  const max = chartData.value?.maxSpeed ?? 0
  if (!props.limit || max <= props.limit.kmh) return null
  return CHART_PADDING + (CHART_HEIGHT - CHART_PADDING * 2) * (1 - props.limit.kmh / max)
})

const emit = defineEmits<{ close: [] }>()

const mapEl = ref<HTMLDivElement | null>(null)
const loadError = ref<string | null>(null)

let map: google.maps.Map | null = null
let markerLib: google.maps.MarkerLibrary | null = null
let polylines: google.maps.Polyline[] = []
let markers: google.maps.marker.AdvancedMarkerElement[] = []

async function ensureMap(): Promise<google.maps.Map | null> {
  if (map) return map
  try {
    // GOOGLEMAP_KEY_SECRET は Cloudflare Secrets Store binding なので server route
    // 経由で解決した文字列を取得する (vid-check / net780 と同じ endpoint を共用)。
    // 同一オリジンなので cookie (`logi_auth_token`) は自動で載るが、cookie の無い
    // 経路でも通るよう `Authorization: Bearer` も明示する — 鍵を返す口が
    // `requireAuth` を通すようになった (Refs #988)。
    const mapKeyToken = currentAccessToken()
    const { key } = await $fetch('/api/vid-check/map-key', {
      headers: mapKeyToken ? { authorization: `Bearer ${mapKeyToken}` } : {},
    })
    if (!key) {
      loadError.value = 'Google Maps API key が未設定です (GOOGLEMAP_KEY_SECRET)'
      return null
    }
    const loader = new Loader({ apiKey: key, version: 'weekly' })
    const { Map } = await loader.importLibrary('maps')
    markerLib = await loader.importLibrary('marker')
    if (!mapEl.value) return null
    map = new Map(mapEl.value, {
      center: { lat: 35.0, lng: 135.0 },
      zoom: 5,
      // AdvancedMarkerElement は有効な mapId を要求する (DEMO_MAP_ID で登録不要)。
      mapId: 'DEMO_MAP_ID',
    })
    return map
  }
  catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
    return null
  }
}

function clearOverlays() {
  for (const line of polylines) line.setMap(null)
  polylines = []
  for (const m of markers) m.map = null
  markers = []
}

/** 文字入りのピン。文字が無ければ undefined (= Google の既定のピン)。 */
function pinLabel(text: string | undefined, background: string): HTMLElement | undefined {
  if (!text) return undefined
  const el = document.createElement('div')
  el.textContent = text
  el.style.cssText = `background:${background};color:#fff;font-size:13px;font-weight:700;padding:3px 8px;border-radius:6px;border:2px solid #fff;box-shadow:0 1px 4px rgb(0 0 0 / .5)`
  return el
}

async function redraw() {
  const m = await ensureMap()
  if (!m || !markerLib) return
  clearOverlays()

  const segs = props.segments
  if (segs.length === 0) return

  const bounds = new google.maps.LatLngBounds()
  for (const seg of segs) {
    const path = [
      { lat: seg.from.lat, lng: seg.from.lon },
      { lat: seg.to.lat, lng: seg.to.lon },
    ]
    polylines.push(new google.maps.Polyline({
      path,
      strokeColor: seg.color,
      strokeOpacity: 0.9,
      strokeWeight: 4,
      map: m,
    }))
    bounds.extend(path[0]!)
    bounds.extend(path[1]!)
  }

  const first = segs[0]!.from
  const last = segs[segs.length - 1]!.to
  markers.push(new markerLib.AdvancedMarkerElement({
    position: { lat: first.lat, lng: first.lon },
    map: m,
    title: props.markerLabels?.[0] ?? '開始',
    content: pinLabel(props.markerLabels?.[0], '#111827'),
  }))
  markers.push(new markerLib.AdvancedMarkerElement({
    position: { lat: last.lat, lng: last.lon },
    map: m,
    title: props.markerLabels?.[1] ?? '終了',
    content: pinLabel(props.markerLabels?.[1], '#6b7280'),
  }))

  m.fitBounds(bounds)
  const listener = google.maps.event.addListenerOnce(m, 'bounds_changed', () => {
    if (m && (m.getZoom() ?? 0) > 17) m.setZoom(17)
  })
  void listener
}

watch(() => props.segments, redraw, { deep: true })

watch(() => props.status, (s) => {
  if (s === 'ready') redraw()
})

onMounted(() => {
  if (props.status === 'ready') redraw()
})

onBeforeUnmount(clearOverlays)

type OverlayKind = 'loading' | 'not-found' | 'error' | 'map-error' | 'empty' | null

const overlayKind = computed<OverlayKind>(() => {
  if (props.status === 'idle' || props.status === 'loading') return 'loading'
  if (props.status === 'not-found') return 'not-found'
  if (props.status === 'error') return 'error'
  if (loadError.value) return 'map-error'
  if (props.segments.length === 0) return 'empty'
  return null
})
</script>

<template>
  <div
    class="bg-white dark:bg-gray-900 overflow-hidden"
    :class="limit ? 'w-full h-full flex flex-col' : 'fixed bottom-4 right-4 z-40 w-[420px] max-w-[calc(100vw-2rem)] rounded-lg shadow-lg border border-gray-200 dark:border-gray-800'"
  >
    <div class="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-800">
      <slot name="header">
        <span class="text-xs font-medium text-gray-600 dark:text-gray-300">
          <template v-if="range">{{ formatNet780Ts(range.fromTs) }} 〜 {{ formatNet780Ts(range.toTs) }}</template>
        </span>
      </slot>
      <button class="text-gray-400 hover:text-gray-600" @click="emit('close')">
        <UIcon name="i-lucide-x" class="size-4" />
      </button>
    </div>
    <slot />

    <div class="relative w-full bg-gray-100 dark:bg-gray-800" :class="limit ? 'flex-1 min-h-0' : 'h-64'">
      <div ref="mapEl" class="w-full h-full" />
      <div
        v-if="overlayKind"
        class="absolute inset-0 flex items-center justify-center text-sm px-4 text-center bg-white/90 dark:bg-gray-900/90"
      >
        <div class="space-y-2 text-gray-500">
          <p v-if="overlayKind === 'loading'" class="flex items-center gap-2 justify-center">
            <UIcon name="i-lucide-loader-circle" class="animate-spin size-4" />
            NET780 データを取得中...
          </p>
          <template v-else-if="overlayKind === 'not-found'">
            <p>この運行の NET780 生データはまだダウンロード・アーカイブされていません。</p>
            <NuxtLink v-if="net780SearchLink" :to="net780SearchLink" class="text-blue-600 dark:text-blue-400 hover:underline">
              NET780 一括ダウンロードで検索する →
            </NuxtLink>
          </template>
          <p v-else-if="overlayKind === 'error'" class="text-red-600 dark:text-red-400">
            {{ errorMessage ?? 'NET780 データの取得に失敗しました' }}
          </p>
          <p v-else-if="overlayKind === 'map-error'" class="text-red-600 dark:text-red-400">
            {{ loadError }}
          </p>
          <p v-else-if="overlayKind === 'empty'">
            選択範囲に GPS 点がありません (通信断・圏外の可能性があります)
          </p>
        </div>
      </div>
    </div>

    <div v-if="status === 'ready'" class="px-3 py-2 border-t border-gray-100 dark:border-gray-800">
      <p class="text-[10px] text-gray-500 mb-1">速度 (.spd、0.5秒粒度)</p>
      <template v-if="chartData">
        <div class="relative">
          <svg
            :viewBox="`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`"
            class="w-full h-24"
            preserveAspectRatio="none"
          >
            <polyline
              v-for="(seg, i) in chartData.segments"
              :key="i"
              :points="seg"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              vector-effect="non-scaling-stroke"
              class="text-blue-500"
            />
            <g v-if="limit && limitY !== null">
              <clipPath id="speed-over-limit"><rect x="0" y="0" :width="CHART_WIDTH" :height="limitY" /></clipPath>
              <polyline
                v-for="(seg, i) in chartData.segments"
                :key="i"
                :points="seg"
                fill="none"
                :stroke="limit.over"
                stroke-width="3"
                vector-effect="non-scaling-stroke"
                clip-path="url(#speed-over-limit)"
              />
              <line x1="0" :x2="CHART_WIDTH" :y1="limitY" :y2="limitY" :stroke="limit.over" stroke-dasharray="4 3" vector-effect="non-scaling-stroke" />
            </g>
          </svg>
          <span
            v-if="limit && limitY !== null"
            class="absolute left-0 text-[11px] font-bold"
            :style="{ top: `${limitY / CHART_HEIGHT * 100}%`, color: limit.over }"
          >{{ limit.kmh }} km/h</span>
        </div>
        <p class="text-[10px] text-gray-500 mt-1">
          最高速度 {{ chartData.maxSpeed.toFixed(1) }} km/h ・ 表示点数 {{ chartData.pointCount }}
        </p>
      </template>
      <p v-else class="text-xs text-gray-400 h-24 flex items-center justify-center">
        速度データがありません
      </p>
    </div>

    <div
      v-if="status === 'ready' && segments.length > 0"
      class="flex items-center gap-3 px-3 py-1.5 text-gray-500 border-t border-gray-100 dark:border-gray-800"
      :class="limit ? 'text-xs' : 'text-[10px]'"
    >
      <template v-if="limit">
        <span class="flex items-center gap-1">
          <span class="inline-block w-4 h-1.5 rounded" :style="{ background: limit.over }" />{{ limit.kmh }}km/h 超
        </span>
        <span class="flex items-center gap-1">
          <span class="inline-block w-4 h-1.5 rounded" :style="{ background: limit.under }" />{{ limit.kmh }}km/h 以下
        </span>
      </template>
      <template v-else>
        <span class="flex items-center gap-1">
          <span class="inline-block w-3 h-1.5 rounded" style="background: hsl(120, 85%, 45%)" />低速
        </span>
        <span class="flex items-center gap-1">
          <span class="inline-block w-3 h-1.5 rounded" style="background: hsl(60, 85%, 45%)" />中速
        </span>
        <span class="flex items-center gap-1">
          <span class="inline-block w-3 h-1.5 rounded" style="background: hsl(0, 85%, 45%)" />高速
        </span>
      </template>
    </div>
  </div>
</template>
