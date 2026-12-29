<script setup lang="ts">
/** 「専用」「高速」を押してから切るまでの経路と速度を、運行詳細と同じ地図パネルで出す (`/way-buttons` 用)。
 *  元は R2 の NET780 の生データ。自動で取ったものは 7 日で消えるので、古い操作はパネルが「保存されていない」と出す。 */
import { parseEventDatetimeToTs } from '~/utils/event-data-table'
import { buildSpeedColoredSegments, filterPointsByRange, filterValidGpsPoints } from '~/utils/net780'

const props = defineProps<{
  operationNo: string
  /** 日本時間 `YYYY-MM-DD HH:MM:SS` */
  start: string
  end: string
}>()
const emit = defineEmits<{ close: [] }>()

const net780 = useNet780OperationData(() => props.operationNo)
watch(() => props.operationNo, () => net780.ensureLoaded(), { immediate: true })

const range = computed(() => {
  const ts = (at: string) => parseEventDatetimeToTs(at.replaceAll('-', '/'))!
  // 切った時の GPS は 1 秒遅れて付くことがある
  return { fromTs: ts(props.start), toTs: ts(props.end) + 1 }
})
const segments = computed(() => {
  const r = net780.result.value
  if (!r) return []
  return buildSpeedColoredSegments(filterPointsByRange(filterValidGpsPoints(r.gps, r.events), range.value.fromTs, range.value.toTs), r.speed)
})
const speedPoints = computed(() => (net780.result.value?.speed ?? []).filter((p) => {
  const t = p.record_start_ts + p.offset_secs
  return t >= range.value.fromTs && t <= range.value.toTs
}))
</script>

<template>
  <EventSpeedMapPanel
    :status="net780.status.value"
    :error-message="net780.error.value"
    :segments="segments"
    :speed-points="speedPoints"
    :range="range"
    @close="emit('close')"
  />
</template>
