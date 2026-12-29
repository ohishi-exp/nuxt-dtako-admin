<script setup lang="ts">
/** 「専用」「高速」を押してから切るまでの経路と速度を、運行詳細と同じ地図パネルをモーダルにして出す (`/way-buttons` 用)。
 *  元は R2 の NET780 の生データ。自動で取ったものは 7 日で消えるので、古い操作はパネルが「保存されていない」と出す。 */
import { REMEMBERED_COLOR } from '~/utils/way-button-map'
import { parseEventDatetimeToTs } from '~/utils/event-data-table'
import { buildSpeedColoredSegments, filterPointsByRange, filterValidGpsPoints } from '~/utils/net780'

const props = defineProps<{
  operationNo: string
  /** 日本時間 `YYYY-MM-DD HH:MM:SS` */
  start: string
  end: string
  /** 次に見る運行。今の運行を出し終えたら先に読んでおく */
  nextOperationNo?: string
  /** 「要記憶」の道 */
  roads?: google.maps.LatLngLiteral[][]
}>()
const emit = defineEmits<{ close: [] }>()

/** 一般道の速度警告の線。relay の判定 (`GENERAL_ROAD_WARN_KMH`) と同じ値。 */
const LIMIT_KMH = 65
const OVER_COLOR = '#dc2626'
const UNDER_COLOR = '#2563eb'

const roadLayer = computed(() => ({ color: REMEMBERED_COLOR, label: '要記憶の道', paths: props.roads ?? [] }))

const net780 = useNet780OperationData(() => props.operationNo)
watch(() => props.operationNo, () => net780.ensureLoaded(), { immediate: true })
const next = useNet780OperationData(() => props.nextOperationNo ?? '')
watch([net780.status, () => props.nextOperationNo], ([status]) => {
  if (status !== 'idle' && status !== 'loading') next.ensureLoaded()
})

const range = computed(() => {
  const ts = (at: string) => parseEventDatetimeToTs(at.replaceAll('-', '/'))!
  // 切った時の GPS は 1 秒遅れて付くことがある
  return { fromTs: ts(props.start), toTs: ts(props.end) + 1 }
})
const segments = computed(() => {
  const r = net780.result.value
  if (!r) return []
  const colored = buildSpeedColoredSegments(filterPointsByRange(filterValidGpsPoints(r.gps, r.events), range.value.fromTs, range.value.toTs), speedPoints.value)
  // 線の上に 65km/h 超が 1 点でもあれば赤 (平均だと短い超過が消える)
  const over = speedPoints.value.filter(p => p.speed_kmh > LIMIT_KMH).map(p => p.record_start_ts + p.offset_secs)
  return colored.map(s => s.speedKmh === null ? s : { ...s, color: over.some(t => t >= s.from.ts && t <= s.to.ts) ? OVER_COLOR : UNDER_COLOR })
})
const speedPoints = computed(() => (net780.result.value?.speed ?? []).filter((p) => {
  const t = p.record_start_ts + p.offset_secs
  return t >= range.value.fromTs && t <= range.value.toTs
}))
</script>

<template>
  <UModal
    :open="true"
    title="経路"
    description="押してから切るまでに走った線と速度"
    fullscreen
    @update:open="(v: boolean) => { if (!v) emit('close') }"
  >
    <template #content>
      <EventSpeedMapPanel
        :limit="{ kmh: LIMIT_KMH, over: OVER_COLOR, under: UNDER_COLOR }"
        :roads="roadLayer"
        :marker-labels="['押した', '切った']"
        :status="net780.status.value"
        :error-message="net780.error.value"
        :segments="segments"
        :speed-points="speedPoints"
        :range="range"
        @close="emit('close')"
      >
        <template #header>
          <slot name="header" />
        </template>
        <slot />
      </EventSpeedMapPanel>
    </template>
  </UModal>
</template>
