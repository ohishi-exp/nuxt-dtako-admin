<script setup lang="ts">
/** 「要記憶」の道の全部と、同じ道で自動で見つけた操作を 1 枚の地図に出す (`/way-buttons` 用)。 */
import { REMEMBERED_COLOR } from '~/utils/way-button-map'

interface Spot { lat: number, lng: number, text: string }
const props = defineProps<{
  /** 「要記憶」を付けた操作の線と、押した場所 */
  remembered: (Spot & { paths: google.maps.LatLngLiteral[][] })[]
  /** 同じ道のため自動で「確認済み」になった操作の、押した場所 */
  detected: Spot[]
}>()
const emit = defineEmits<{ close: [] }>()

const DETECTED_COLOR = '#dc2626'
const mapEl = ref<HTMLDivElement | null>(null)
const { ensureMap, loadError } = useGoogleMap(mapEl)
const selected = ref<string | null>(null)

/** モーダルの中身が出てから描く */
watch(mapEl, async (el) => {
  const ready = el && await ensureMap()
  if (!ready) return
  const { map, markerLib } = ready
  const bounds = new google.maps.LatLngBounds()
  const pin = ({ lat, lng, text }: Spot, color: string) => {
    const content = document.createElement('div')
    content.style.cssText = `width:16px;height:16px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 1px 4px rgb(0 0 0 / .5)`
    const marker = new markerLib.AdvancedMarkerElement({ map, position: { lat, lng }, title: text, content, gmpClickable: true })
    marker.addListener('click', () => { selected.value = text })
    bounds.extend({ lat, lng })
  }
  for (const r of props.remembered) {
    for (const path of r.paths) {
      const line = new google.maps.Polyline({ map, path, strokeColor: REMEMBERED_COLOR, strokeOpacity: 0.6, strokeWeight: 8 })
      line.addListener('click', () => { selected.value = r.text })
      path.forEach(p => bounds.extend(p))
    }
    pin(r, REMEMBERED_COLOR)
  }
  for (const d of props.detected) pin(d, DETECTED_COLOR)
  if (!bounds.isEmpty()) map.fitBounds(bounds)
}, { flush: 'post' })
</script>

<template>
  <UModal
    :open="true"
    title="記憶済みの道"
    description="要記憶を付けた道と、同じ道で自動で見つけた操作"
    fullscreen
    @update:open="(v: boolean) => { if (!v) emit('close') }"
  >
    <template #content>
      <div class="w-full h-full flex flex-col">
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-sm">
          <span class="flex items-center gap-1">
            <span class="inline-block w-4 h-2 rounded" :style="{ background: REMEMBERED_COLOR }" />要記憶の道 {{ remembered.length }}
          </span>
          <span class="flex items-center gap-1">
            <span class="inline-block size-3 rounded-full" :style="{ background: DETECTED_COLOR }" />同じ道で自動検知 {{ detected.length }}
          </span>
          <span class="font-bold" data-test="selected">{{ selected ?? '線か丸を押すと内容が出ます' }}</span>
          <UButton class="ml-auto" size="sm" variant="outline" color="neutral" data-test="close-roads" @click="emit('close')">
            閉じる
          </UButton>
        </div>
        <p v-if="loadError" class="px-3 pb-2 text-sm text-red-600 dark:text-red-400">
          地図を出せませんでした: {{ loadError }}
        </p>
        <div ref="mapEl" class="w-full flex-1 min-h-0" />
      </div>
    </template>
  </UModal>
</template>
