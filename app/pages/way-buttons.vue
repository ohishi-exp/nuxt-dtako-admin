<script setup lang="ts">
import { currentAccessToken, getDrivers } from '~/utils/api'
import { ONPREM_DTAKO_COMP_ID } from '~/utils/dtako-comps'
import { b64urlUtf8 } from '~/composables/useTheearthSession'
import { describeCaughtError } from '@ohishi-exp/dtako-kit'

/**
 * 「専用」「高速」ボタンを、自動車専用道の上に居ないのに押して 65km/h を超えた操作の一覧。
 * 判定は relay が 6 時間ごとに NET780 の生データから済ませている (`net780-analysis.ts`)。この画面は読むだけ。
 * 会社は社内 dtako の会社に固定 (他の会社は relay が 403)。
 */

interface WayUse {
  button: string
  start: string
  end: string
  verdict: 'candidate' | 'record' | 'partial' | 'ok' | 'unknown'
  start_kmh: number | null
  max_kmh: number
  off_route_over_secs: number
  lat: number | null
  lon: number | null
}
interface WayOperation {
  operation_no: string
  driver_cds: string[]
  started_at: string
  /** null = まだ解析していない (error があれば失敗、無ければ順番待ち) */
  ways: WayUse[] | null
  error: string | null
}
type ReviewStatus = 'confirmed' | 'false_positive'
/** 人が付けた印。無ければ未確認 */
interface WayReview {
  operation_no: string
  button: string
  start: string
  status: ReviewStatus
  note: string
  reviewed_by: string | null
  reviewed_at: string
}
interface WaysResponse { month: string, highway_year: number, operations: WayOperation[], reviews: WayReview[] }

const now = new Date()
const month = ref(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`)
const loading = ref(false)
const loadError = ref<string | null>(null)
const data = ref<WaysResponse | null>(null)
/** 「今すぐ調べる」の日。空 = 定期実行と同じ範囲 */
const runDate = ref('')
const running = ref(false)
const runMessage = ref<{ ok: boolean, text: string } | null>(null)
const driverNames = ref(new Map<string, string>())

const candidates = computed(() => (data.value?.operations ?? []).flatMap(op =>
  (op.ways ?? []).filter(w => w.verdict === 'candidate').map(way => ({
    op,
    way,
    review: data.value!.reviews.find(r => r.operation_no === op.operation_no && r.button === way.button && r.start === way.start) ?? null,
  })),
))
type Candidate = (typeof candidates.value)[number]

const TABS = [
  { key: 'open', label: '未確認' },
  { key: 'confirmed', label: '確認済み' },
  { key: 'false_positive', label: '誤検知' },
] as const
const tab = ref<(typeof TABS)[number]['key']>('open')
const inTab = (key: string) => candidates.value.filter(c => (c.review?.status ?? 'open') === key)
const shown = computed(() => inTab(tab.value))

const savingKey = ref<string | null>(null)
const saveError = ref<string | null>(null)
const keyOf = ({ op, way }: Candidate) => `${op.operation_no}-${way.button}-${way.start}`

/** 印を付ける・直す・外す (null)。メモはどの印でも残せるが、外すと消える。 */
async function saveReview(c: Candidate, status: ReviewStatus | null, note: string) {
  savingKey.value = keyOf(c)
  saveError.value = null
  const target = { operation_no: c.op.operation_no, button: c.way.button, start: c.way.start }
  try {
    const { review } = await $fetch<{ review: WayReview | null }>('/restraint-api/net780-ways/review', {
      method: 'PUT', headers: viewerHeaders(), body: { ...target, status, note },
    })
    const rest = data.value!.reviews.filter(r => r !== c.review)
    data.value!.reviews = review ? [...rest, review] : rest
  }
  catch (e) {
    saveError.value = describeCaughtError(e, 'もう一度押してください')
  }
  finally {
    savingKey.value = null
  }
}

function editNote(c: Candidate) {
  const note = window.prompt('メモ (500 文字まで)', c.review!.note)
  if (note !== null) saveReview(c, c.review!.status, note)
}
/** 経路を開いている操作 */
const track = ref<{ operationNo: string, start: string, end: string } | null>(null)
const analyzed = computed(() => data.value?.operations.filter(o => o.ways).length ?? 0)
const waiting = computed(() => data.value?.operations.filter(o => !o.ways && !o.error).length ?? 0)
const failed = computed(() => data.value?.operations.filter(o => !o.ways && o.error) ?? [])

function driverLabel(cds: string[]): string {
  return cds.map(cd => driverNames.value.get(cd) ?? cd).join('・')
}

function duration(secs: number): string {
  const s = Math.round(secs)
  return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${s % 60}秒`
}

function viewerHeaders(): Record<string, string> {
  return {
    'X-Theearth-Comp-Id': ONPREM_DTAKO_COMP_ID,
    'X-Theearth-User-B64': b64urlUtf8('viewer'),
    'Authorization': `Bearer ${currentAccessToken() ?? ''}`,
  }
}

/** 始めるだけ。1 運行に十数秒かかるので終わりは待たず、結果は「表示」で読む。 */
async function run() {
  running.value = true
  runMessage.value = null
  try {
    await $fetch('/restraint-api/net780-ways/run', { method: 'POST', headers: viewerHeaders(), body: { date: runDate.value || undefined } })
    runMessage.value = { ok: true, text: '調べ始めました。終わった運行から一覧に入ります。少し待ってから「表示」を押してください' }
  }
  catch (e) {
    runMessage.value = { ok: false, text: describeCaughtError(e, 'もう一度押してください') }
  }
  finally {
    running.value = false
  }
}

async function load() {
  loading.value = true
  loadError.value = null
  data.value = null
  track.value = null
  try {
    data.value = await $fetch<WaysResponse>('/restraint-api/net780-ways', {
      query: { month: month.value },
      headers: viewerHeaders(),
    })
  }
  catch (e) {
    loadError.value = describeCaughtError(e, 'もう一度「表示」を押してください')
  }
  finally {
    loading.value = false
  }
}

onMounted(() => {
  load()
  // 名前が引けなくても一覧は出す (乗務員CD のまま表示)
  getDrivers().then((ds) => { driverNames.value = new Map(ds.map(d => [d.driver_cd, d.driver_name])) }).catch(() => {})
})
</script>

<template>
  <div class="p-6">
    <h1 class="text-xl font-bold mb-1">
      専用・高速ボタンの確認
    </h1>
    <p class="text-sm text-gray-500 dark:text-gray-400 mb-4">
      「専用」「高速」を押してから切るまで一度も自動車専用道に乗らず、65km/h (一般道の警告の設定値) を 5 秒以上超えた操作の一覧です。
      手前で押した・降りた後に切り忘れた操作は出ません。
      終わった運行を 6 時間ごとに調べて足しています。
    </p>

    <div class="flex items-end gap-3 mb-4">
      <div>
        <label class="block text-xs text-gray-500 dark:text-gray-400 mb-1">出庫した月</label>
        <UInput v-model="month" type="month" :disabled="loading" />
      </div>
      <UButton icon="i-lucide-search" :loading="loading" @click="load">
        表示
      </UButton>
    </div>

    <div class="flex flex-wrap items-end gap-3 mb-4">
      <div>
        <label class="block text-xs text-gray-500 dark:text-gray-400 mb-1">調べる日 (帰庫した日。空なら最近の未調査ぶん)</label>
        <UInput v-model="runDate" type="date" :disabled="running" />
      </div>
      <UButton icon="i-lucide-play" variant="outline" :loading="running" data-test="run" @click="run">
        今すぐ調べる
      </UButton>
      <span class="text-xs text-gray-500 pb-2">theearth にログインするので、使用中の人が切断されることがあります</span>
    </div>
    <p v-if="runMessage" class="text-sm mb-4" :class="runMessage.ok ? 'text-gray-600 dark:text-gray-300' : 'text-red-600 dark:text-red-400'" data-test="run-message">
      {{ runMessage.text }}
    </p>

    <p v-if="loadError" class="text-sm text-red-600 dark:text-red-400" data-test="error">
      {{ loadError }}
    </p>

    <template v-if="data">
      <p class="text-sm mb-3" data-test="summary">
        調べた運行 {{ analyzed }} 件 ・ 確認候補 {{ candidates.length }} 回
        <span v-if="waiting">・ これから調べる運行 {{ waiting }} 件</span>
        <span v-if="failed.length" class="text-amber-600 dark:text-amber-400">・ 生データを取れていない運行 {{ failed.length }} 件</span>
      </p>

      <div class="flex flex-wrap items-center gap-2 mb-3">
        <UButton
          v-for="t in TABS"
          :key="t.key"
          size="xs"
          :variant="tab === t.key ? 'solid' : 'outline'"
          :data-test="`tab-${t.key}`"
          @click="tab = t.key"
        >
          {{ t.label }} ({{ inTab(t.key).length }})
        </UButton>
      </div>
      <p v-if="saveError" class="text-sm text-red-600 dark:text-red-400 mb-3" data-test="save-error">
        {{ saveError }}
      </p>

      <div v-if="shown.length" class="overflow-x-auto">
        <table class="w-full text-sm whitespace-nowrap">
          <thead class="text-left text-gray-500">
            <tr>
              <th class="pr-4">押した時刻</th>
              <th class="pr-4">乗務員</th>
              <th class="pr-4">ボタン</th>
              <th class="pr-4">押した時</th>
              <th class="pr-4">最高</th>
              <th class="pr-4">65km/h 超</th>
              <th class="pr-4">場所</th>
              <th class="pr-4">運行</th>
              <th>確認</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="{ op, way, review } in shown" :key="`${op.operation_no}-${way.button}-${way.start}`" class="border-t border-gray-200 dark:border-gray-800">
              <td class="pr-4 py-1">{{ way.start }}</td>
              <td class="pr-4">{{ driverLabel(op.driver_cds) }}</td>
              <td class="pr-4">{{ way.button }}</td>
              <td class="pr-4">{{ way.start_kmh === null ? '-' : `${Math.round(way.start_kmh)} km/h` }}</td>
              <td class="pr-4">{{ Math.round(way.max_kmh) }} km/h</td>
              <td class="pr-4">{{ duration(way.off_route_over_secs) }}</td>
              <td class="pr-4 space-x-3">
                <button
                  type="button"
                  class="text-blue-600 dark:text-blue-400 hover:underline"
                  data-test="track"
                  @click="track = { operationNo: op.operation_no, start: way.start, end: way.end }"
                >
                  経路
                </button>
                <a
                  :href="`https://www.google.com/maps?q=${way.lat},${way.lon}`"
                  target="_blank"
                  rel="noopener"
                  class="text-blue-600 dark:text-blue-400 hover:underline"
                >押した地点</a>
              </td>
              <td class="pr-4">
                <NuxtLink :to="`/operations/${op.operation_no}`" class="text-blue-600 dark:text-blue-400 hover:underline">
                  詳細
                </NuxtLink>
              </td>
              <td class="py-1">
                <div class="flex items-center gap-1">
                  <UButton
                    v-if="review?.status !== 'confirmed'"
                    size="xs"
                    variant="outline"
                    :disabled="savingKey !== null"
                    data-test="confirm"
                    @click="saveReview({ op, way, review }, 'confirmed', review?.note ?? '')"
                  >
                    確認済み
                  </UButton>
                  <UButton
                    v-if="review?.status !== 'false_positive'"
                    size="xs"
                    variant="outline"
                    color="neutral"
                    :disabled="savingKey !== null"
                    data-test="false-positive"
                    @click="saveReview({ op, way, review }, 'false_positive', review?.note ?? '')"
                  >
                    誤検知
                  </UButton>
                  <template v-if="review">
                    <UButton size="xs" variant="ghost" color="neutral" :disabled="savingKey !== null" data-test="reopen" @click="saveReview({ op, way, review }, null, '')">
                      未確認に戻す
                    </UButton>
                    <UButton size="xs" variant="ghost" color="neutral" :disabled="savingKey !== null" data-test="note" @click="editNote({ op, way, review })">
                      メモ
                    </UButton>
                  </template>
                </div>
                <p v-if="review" class="text-xs text-gray-500 whitespace-normal" data-test="review">
                  {{ review.note }}
                  ({{ review.reviewed_by ?? '不明' }} {{ new Date(review.reviewed_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) }})
                </p>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="text-sm text-gray-500">
        この区分の候補はありません。
      </p>

      <details v-if="failed.length" class="mt-4 text-sm">
        <summary class="cursor-pointer text-gray-600 dark:text-gray-300">生データを取れていない運行</summary>
        <ul class="mt-2 space-y-1">
          <li v-for="op in failed" :key="op.operation_no">
            {{ op.started_at }} {{ driverLabel(op.driver_cds) }}: {{ op.error }}
          </li>
        </ul>
      </details>

      <p class="mt-6 text-xs text-gray-500">
        標識で制限速度が 60km/h より高い一般道や、{{ data.highway_year + 1 }} 年以降に開通した専用道も候補に出ます。場所を地図で確かめてください。
        出典: 国土数値情報 (高速道路時系列データ {{ data.highway_year }} 年) (国土交通省)、© OpenStreetMap contributors (ODbL) を加工して作成
      </p>
    </template>

    <WayButtonTrack
      v-if="track"
      :operation-no="track.operationNo"
      :start="track.start"
      :end="track.end"
      @close="track = null"
    />
  </div>
</template>
