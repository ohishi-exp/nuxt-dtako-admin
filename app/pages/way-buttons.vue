<script setup lang="ts">
import { currentAccessToken, getDrivers } from '~/utils/api'
import { ONPREM_DTAKO_COMP_ID } from '~/utils/dtako-comps'
import { b64urlUtf8 } from '~/composables/useTheearthSession'
import { describeCaughtError } from '@ohishi-exp/dtako-kit'
import { trackPaths, type TrackPoint } from '~/utils/way-button-map'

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
  /** 制限速度と、人が印を付けた道からの判定 (relay `net780-remember.ts`)。無い = まだ引いていない */
  judge?: 'out' | 'ok' | 'unknown'
  /** 人の印を使わず、道路データだけで判定した結果 */
  data_judge?: 'out' | 'ok' | 'unknown'
  /** 超えた所のうち、制限速度の書いていない道 (60km/h とみなす。例外は `/way-button-roads` で決める) */
  unspecified_roads?: string[]
}
interface WayOperation {
  operation_no: string
  driver_cds: string[]
  started_at: string
  /** null = まだ解析していない (error があれば失敗、無ければ順番待ち) */
  ways: WayUse[] | null
  error: string | null
}
type ReviewStatus = 'confirmed' | 'false_positive' | 'remember' | 'ignore'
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
/** 「要記憶」を付けた操作の線 (全部の月) */
interface RememberedRoad { operation_no: string, button: string, start: string, note: string, driver_cds: string[], points: TrackPoint[] }
interface WaysResponse { month: string, highway_year: number, operations: WayOperation[], reviews: WayReview[], remembered?: RememberedRoad[] }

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
  { key: 'remember', label: '要記憶' },
  { key: 'remembered', label: '記憶済み' },
  { key: 'ignore', label: '無視' },
] as const
const tab = ref<(typeof TABS)[number]['key']>('open')
/** 北海道 (青森の下北半島は除く。relay の `net780-review.ts` の `inHokkaido` と同じ)。一般道でも 65km/h を超えて流れるので、印が無くても「無視」に入れる。 */
const inHokkaido = ({ lat, lon }: WayUse) => lat !== null && lon !== null && (lat > 41.56 || (lat > 41.35 && lon < 140.8))
/** 乗務員CD が全員「0」= 誰の運行か分からない (relay の `net780-review.ts` の `noDriver` と同じ)。印が無くても「無視」に入れる。 */
const noDriver = (op: WayOperation) => op.driver_cds.every(cd => cd === '0')
/** 今の区分。人が付けた印が先 */
const statusOf = ({ op, way, review }: Candidate): (typeof TABS)[number]['key'] => (review?.status === 'remember' && way.data_judge === 'out' ? 'remembered' : review?.status) ?? (noDriver(op) || inHokkaido(way) ? 'ignore' : way.judge === 'out' ? 'confirmed' : way.judge === 'ok' ? 'false_positive' : 'open')
/** 印が無いのに未確認でない理由 */
function autoReason({ op, way, review }: Candidate): string {
  if (review) return ''
  if (noDriver(op)) return '乗務員CD が 0 のため自動'
  if (inHokkaido(way)) return '北海道のため自動'
  if (way.judge === 'out') return '制限 65km/h 以下の道で超えたため自動'
  if (way.judge === 'ok') return '押してよい道だけで超えたため自動'
  return way.judge === 'unknown' ? '近くに主な道が見つからない所で超えています (新しい専用道かもしれません)' : ''
}
/** 確認済み・要記憶・記憶済み。どちらも「検知は正しい」の印 */
const outs = computed(() => candidates.value.filter(c => ['confirmed', 'remember', 'remembered'].includes(statusOf(c))))
/** 乗務員ごとのアウトの回数 (多い順) */
const outsByDriver = computed(() => {
  const count = new Map<string, number>()
  for (const { op } of outs.value) {
    const name = driverLabel(op.driver_cds)
    count.set(name, (count.get(name) ?? 0) + 1)
  }
  return [...count].sort((a, b) => b[1] - a[1])
})
/** 「誤検知」の印が付いた、制限速度の書いていない道。押してよい道か確かめて決める */
const roadsToDecide = ({ way, review }: Pick<Candidate, 'way' | 'review'>) => review?.status === 'false_positive' ? way.unspecified_roads ?? [] : []
/** 印と道路データの食い違い */
function dataNote({ way, review }: Pick<Candidate, 'way' | 'review'>): string {
  if (review?.status === 'false_positive' && way.data_judge === 'out' && !way.unspecified_roads?.length) return '道路データの制限速度ではアウト (印を優先)'
  if (review?.status === 'remember' && way.data_judge === 'ok') return '道路データの制限速度では押してよい道 (印を優先)'
  return ''
}
const undecided = computed(() => new Set(candidates.value.flatMap(roadsToDecide)).size)
const inTab = (key: string) => candidates.value.filter(c => statusOf(c) === key)
const shown = computed(() => inTab(tab.value))

const savingKey = ref<string | null>(null)
const saveError = ref<string | null>(null)
const keyOf = ({ op, way }: Candidate) => `${op.operation_no}-${way.button}-${way.start}`

/** 印を付ける・直す・外す (null)。メモはどの印でも残せるが、外すと消える。保存できたら true。 */
async function saveReview(c: Candidate, status: ReviewStatus | null, note: string): Promise<boolean> {
  savingKey.value = keyOf(c)
  saveError.value = null
  const target = { operation_no: c.op.operation_no, button: c.way.button, start: c.way.start }
  try {
    const { review } = await $fetch<{ review: WayReview | null }>('/restraint-api/net780-ways/review', {
      method: 'PUT', headers: viewerHeaders(), body: { ...target, status, note },
    })
    const rest = data.value!.reviews.filter(r => r !== c.review)
    if ([status, c.review?.status].some(s => s === 'remember' || s === 'false_positive')) roadsChanged = true
    data.value!.reviews = review ? [...rest, review] : rest
    return true
  }
  catch (e) {
    saveError.value = describeCaughtError(e, 'もう一度押してください')
    return false
  }
  finally {
    savingKey.value = null
  }
}

/** 「要記憶」「誤検知」を付け外しすると、ほかの候補の自動の区分も変わる。操作の邪魔をしないよう、モーダルを閉じてから読み直す。 */
let roadsChanged = false
async function refreshAuto() {
  if (!roadsChanged || at.value >= 0 || savingKey.value !== null || !data.value) return
  roadsChanged = false
  const before = data.value.reviews
  const res = await fetchWays(data.value.month).catch(() => null)
  // 読んでいる間に印を付けた・別の月に変えたら、古い結果で上書きしない
  if (res && data.value?.reviews === before) data.value = res
  else roadsChanged = true
}

async function editNote(c: Candidate): Promise<boolean> {
  const note = window.prompt('メモ (500 文字まで)', c.review!.note)
  return note !== null && saveReview(c, c.review!.status, note)
}

/** 印を付けるキー。押したら次の候補へ進み、最後の候補なら閉じる。 */
const MARK_KEYS: Record<ReviewStatus, string> = { confirmed: 'A', false_positive: 'S', remember: 'D', ignore: 'F' }
interface Action {
  key: string
  label: string
  test: string
  /** この操作が付ける印。メモと「未確認に戻す」には無い */
  status?: ReviewStatus
  usable: (r: WayReview | null) => boolean
  run: (c: Candidate) => Promise<boolean>
}
/** 一覧の行のボタンと、経路のモーダルのボタン・キーで同じものを使う。 */
const ACTIONS: Action[] = [
  ...TABS.flatMap(({ key: status, label }): Action[] => status === 'open' || status === 'remembered'
    ? []
    : [{ key: MARK_KEYS[status], label, test: status, status, usable: r => r?.status !== status, run: c => saveReview(c, status, c.review?.note ?? '') }]),
  { key: 'G', label: 'メモ', test: 'note', usable: r => r !== null, run: editNote },
  { key: 'H', label: '未確認に戻す', test: 'reopen', usable: r => r !== null, run: c => saveReview(c, null, '') },
]

/** 経路のモーダルで順に見る候補。開いた時の並びで固定する (印を付けた候補が一覧から消えても ↑ で戻れるように)。 */
const queue = ref<string[]>([])
const at = ref(-1)
watch([at, savingKey], refreshAuto)
const opened = computed(() => candidates.value.find(c => keyOf(c) === queue.value[at.value]) ?? null)

/** 並びの先で最初に出てくる、今と別の運行 */
const nextOperationNo = computed(() => queue.value.slice(at.value + 1).map(k => k.slice(0, k.indexOf('-'))).find(no => no !== opened.value?.op.operation_no))

function openTrack(c: Candidate) {
  queue.value = shown.value.map(keyOf)
  at.value = queue.value.indexOf(keyOf(c))
  saveError.value = null
}
function move(step: number) {
  at.value = Math.min(Math.max(at.value + step, 0), queue.value.length - 1)
  saveError.value = null
}
async function act(c: Candidate, action: Action) {
  if (savingKey.value !== null || !action.usable(c.review)) return
  const from = at.value
  // 保存を待つ間に ↑↓ で動いていたら、そこから更に進めない
  if (!await action.run(c) || !action.status || from < 0 || at.value !== from) return
  // 最後の候補なら、見終わったので閉じる
  if (from === queue.value.length - 1) at.value = -1
  else move(1)
}

/** モーダルを開いている間だけ効く。`code` で見るのは、日本語入力がオンでも効かせるため。 */
function onKeydown(e: KeyboardEvent) {
  if (!opened.value || e.ctrlKey || e.metaKey || e.altKey) return
  const step = e.code === 'ArrowUp' ? -1 : e.code === 'ArrowDown' ? 1 : 0
  const action = ACTIONS.find(a => e.code === `Key${a.key}`)
  if (!step && !action) return
  // 地図にフォーカスがあると ↑↓ で地図が動くので、先に取って止める
  e.preventDefault()
  e.stopPropagation()
  if (e.repeat) return
  if (action) act(opened.value, action)
  else move(step)
}
onMounted(() => window.addEventListener('keydown', onKeydown, true))
onUnmounted(() => window.removeEventListener('keydown', onKeydown, true))

type Span = [name: string, start: string, end: string]
/** 車載器の元の記録と、社内のデジタコの今の行との差 (relay `net780-edits.ts`) */
interface WayEdit { kind: 'changed' | 'added' | 'removed' | 'moving', origin: Span | null, now: Span | null, moving_secs?: number }
/** 比べ終わった運行。文字列 = 比べられなかった理由。社内の DB が重いので、同じ運行は 1 回しか読まない */
const edits = ref(new Map<string, WayEdit[] | string>())
/** ↑↓ で通り過ぎた運行は読まない */
const EDITS_DELAY_MS = 1000
let editsTimer: ReturnType<typeof setTimeout> | undefined
watch(() => opened.value?.op.operation_no, (no) => {
  clearTimeout(editsTimer)
  if (no && !Array.isArray(edits.value.get(no))) editsTimer = setTimeout(loadEdits, EDITS_DELAY_MS, no)
})
onUnmounted(() => clearTimeout(editsTimer))
async function loadEdits(operationNo: string) {
  try {
    const res = await $fetch<{ edits: WayEdit[] }>('/restraint-api/net780-ways/edits', { query: { operation_no: operationNo }, headers: viewerHeaders() })
    edits.value.set(operationNo, res.edits)
  }
  catch (e) {
    edits.value.set(operationNo, describeCaughtError(e, '開き直すともう一度比べます'))
  }
}
const openedEdits = computed(() => opened.value && edits.value.get(opened.value.op.operation_no))
function editText({ kind, origin, now, moving_secs: secs }: WayEdit): string {
  const text = ([name, start, end]: Span) => `「${name}」${start.slice(5)} 〜 ${end.slice(5)}`
  if (kind === 'changed') return `${text(origin!)} → ${text(now!)}`
  if (kind === 'removed') return `${text(origin!)} が消えている`
  if (kind === 'added') return `${text(now!)} は車載器の記録に無い`
  return `${text(now!)} の間に ${duration(secs!)} 動いている`
}

const showRoads = ref(false)
const remembered = computed(() => (data.value?.remembered ?? []).map(r => ({
  key: `${r.operation_no}-${r.button}-${r.start}`,
  lat: r.points[0]![1],
  lng: r.points[0]![2],
  text: `要記憶: ${r.start} ${driverLabel(r.driver_cds)}「${r.button}」 ${r.note}`,
  paths: trackPaths(r.points),
})))
const detected = computed(() => candidates.value.filter(c => !c.review && statusOf(c) === 'confirmed').map(({ op, way }) => ({
  lat: way.lat!, lng: way.lon!, text: `自動検知: ${way.start} ${driverLabel(op.driver_cds)}「${way.button}」 最高 ${Math.round(way.max_kmh)} km/h`,
})))
/** 経路の下に敷く道。見ている操作そのものの線は除く (自分が覚えた道に重なるのは当たり前なので) */
const openedRoads = computed(() => remembered.value.filter(r => r.key !== queue.value[at.value]).flatMap(r => r.paths))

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

const fetchWays = (m: string) => $fetch<WaysResponse>('/restraint-api/net780-ways', { query: { month: m }, headers: viewerHeaders() })

async function load() {
  loading.value = true
  loadError.value = null
  data.value = null
  at.value = -1
  try {
    data.value = await fetchWays(month.value)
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
      手前で押した・降りた後に切り忘れた操作は出ません。終わった運行を 6 時間ごとに調べて足しています。
      制限 65km/h 以下の道と、制限速度の指定が無い一般道 (法定 60km/h) で超えたら自動で「確認済み」(アウト)、制限 70km/h 以上の道だけなら自動で「誤検知」に入ります。
      間違ってアウトになったら「誤検知」を付けてください。同じ所を走った操作も外れます。北海道と、乗務員CD が 0 の運行は「無視」です。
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
        ・ <span class="font-bold text-red-600 dark:text-red-400" data-test="outs">アウト {{ outs.length }} 回</span>
        <span v-if="waiting">・ これから調べる運行 {{ waiting }} 件</span>
        <span v-if="failed.length" class="text-amber-600 dark:text-amber-400">・ 生データを取れていない運行 {{ failed.length }} 件</span>
      </p>

      <details v-if="outsByDriver.length" class="mb-3 text-sm" data-test="outs-by-driver">
        <summary class="cursor-pointer">乗務員ごとのアウト (確認済み + 要記憶 + 記憶済み)</summary>
        <ul class="mt-2 flex flex-wrap gap-x-6 gap-y-1">
          <li v-for="[name, count] in outsByDriver" :key="name">{{ name }} <b>{{ count }} 回</b></li>
        </ul>
      </details>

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
        <UButton size="xs" variant="ghost" icon="i-lucide-route" to="/way-button-roads" data-test="verify-roads">
          道の検証{{ undecided ? ` (${undecided})` : '' }}
        </UButton>
        <UButton v-if="remembered.length" size="xs" variant="ghost" icon="i-lucide-map" data-test="roads" @click="showRoads = true">
          記憶済みの道を地図で見る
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
                  @click="openTrack({ op, way, review })"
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
                    v-for="a in ACTIONS.filter(a => a.usable(review))"
                    :key="a.key"
                    size="xs"
                    :variant="a.status ? 'outline' : 'ghost'"
                    :color="a.status === 'confirmed' ? 'primary' : 'neutral'"
                    :disabled="savingKey !== null"
                    :data-test="a.test"
                    @click="act({ op, way, review }, a)"
                  >
                    {{ a.label }}
                  </UButton>
                </div>
                <p v-if="review" class="text-xs text-gray-500 whitespace-normal" data-test="review">
                  {{ review.note }}
                  ({{ review.reviewed_by ?? '不明' }} {{ new Date(review.reviewed_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) }})
                  {{ dataNote({ way, review }) }}
                  <span v-if="roadsToDecide({ way, review }).length" data-test="roads-to-decide">
                    道の検証:
                    <NuxtLink v-for="r in roadsToDecide({ way, review })" :key="r" :to="`/way-button-roads?road=${encodeURIComponent(r)}`" class="text-blue-600 dark:text-blue-400 hover:underline mr-2">{{ r }}</NuxtLink>
                  </span>
                </p>
                <p v-else-if="autoReason({ op, way, review })" class="text-xs text-gray-500" data-test="auto">
                  {{ autoReason({ op, way, review }) }}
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
        {{ data.highway_year + 1 }} 年以降に開通した専用道は候補に出ることがあります。場所を地図で確かめてください。
        出典: 国土数値情報 (高速道路時系列データ {{ data.highway_year }} 年) (国土交通省)、© OpenStreetMap contributors (ODbL)、「交通規制情報」(公益財団法人日本道路交通情報センター) を加工して作成
      </p>
    </template>

    <WayButtonRoadsMap v-if="showRoads" :remembered="remembered" :detected="detected" @close="showRoads = false" />
    <WayButtonTrack
      v-if="opened"
      :operation-no="opened.op.operation_no"
      :start="opened.way.start"
      :end="opened.way.end"
      :next-operation-no="nextOperationNo"
      :roads="openedRoads"
      @close="at = -1"
    >
      <template #header>
        <div class="text-sm flex flex-wrap items-center gap-x-4 gap-y-1" data-test="opened">
          <span class="text-gray-500">{{ at + 1 }} / {{ queue.length }}</span>
          <span class="font-bold">{{ driverLabel(opened.op.driver_cds) }}</span>
          <span>{{ opened.way.start }} 〜 {{ opened.way.end.slice(11) }}</span>
          <span>「{{ opened.way.button }}」</span>
          <span>最高 {{ Math.round(opened.way.max_kmh) }} km/h</span>
          <span class="font-bold text-red-600 dark:text-red-400">65km/h 超 {{ duration(opened.way.off_route_over_secs) }}</span>
        </div>
      </template>
      <div class="px-3 py-2 flex flex-wrap items-center gap-2">
        <UButton size="sm" variant="outline" color="neutral" :disabled="at === 0" @click="move(-1)">
          ↑ 前
        </UButton>
        <UButton size="sm" variant="outline" color="neutral" :disabled="at === queue.length - 1" @click="move(1)">
          ↓ 次
        </UButton>
        <UButton
          v-for="a in ACTIONS"
          :key="a.key"
          size="sm"
          :variant="a.status && a.status === opened.review?.status ? 'solid' : a.status ? 'outline' : 'ghost'"
          :color="a.status ? 'primary' : 'neutral'"
          :disabled="savingKey !== null || !a.usable(opened.review)"
          @click="act(opened, a)"
        >
          <kbd class="font-bold">{{ a.key }}</kbd> {{ a.label }}
        </UButton>
        <span class="text-sm" data-test="opened-review">{{ TABS.find(t => t.key === statusOf(opened!))!.label }}{{ autoReason(opened) && ` (${autoReason(opened)})` }} {{ opened.review?.note }}</span>
        <span v-if="saveError" class="text-sm text-red-600 dark:text-red-400" data-test="opened-error">{{ saveError }}</span>
      </div>
      <div class="px-3 pb-2 text-sm" data-test="edits">
        <span v-if="!openedEdits" class="text-gray-500">後からの編集: 確認中…</span>
        <span v-else-if="typeof openedEdits === 'string'" class="text-gray-500">後からの編集: 比べられませんでした ({{ openedEdits }})</span>
        <span v-else-if="!openedEdits.length" class="text-gray-500">後からの編集: 見つかりません (この運行のボタンと休憩・休息)</span>
        <template v-else>
          <span class="font-bold text-amber-600 dark:text-amber-400">後からの編集らしい所: {{ openedEdits.length }} 件 (この運行全体)</span>
          <ul class="max-h-28 overflow-y-auto">
            <li v-for="(e, i) in openedEdits" :key="i">
              {{ editText(e) }}
            </li>
          </ul>
        </template>
      </div>
    </WayButtonTrack>
  </div>
</template>
