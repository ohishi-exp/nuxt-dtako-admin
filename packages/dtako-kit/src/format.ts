/** 分を `H:MM` にする (`null` / `undefined` は `-`)。日別労働時間の合計列など。 */
export function formatMinutes(val: number | null): string {
  if (val == null) return '-'
  const h = Math.floor(val / 60)
  const m = val % 60
  return `${h}:${String(m).padStart(2, '0')}`
}

/**
 * ISO 時刻を JST の `HH:MM` にする (始業・終業の表示)。
 *
 * 元は `daily-hours/index.vue` の `formatTime`。nuxt-dtako-admin では
 * `app/utils/event-data-table.ts` の `formatTime` と Nuxt の自動 import で
 * 名前がぶつかるため、lib では `formatJstClock` と呼ぶ。
 */
export function formatJstClock(isoString: string): string {
  const d = new Date(isoString)
  return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' })
}
