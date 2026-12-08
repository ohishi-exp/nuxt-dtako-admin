<script setup lang="ts">
import { useAuth } from '@ippoan/auth-client'
import { getDrivers, getYTimeRows, currentAccessToken } from '~/utils/api'
import { describeResponseFailure, isAlcDriverNotFound, ResponseFailure } from '~/utils/api-error'
import {
  LITIGATION_NOT_FOUND_MESSAGE,
  litigationEmptyMessage,
  litigationOutputSourceLines,
  litigationResultFromHeaders,
  yTimeSourceFromPreview,
  type LitigationOutputSourceLine,
  type YTimeSourceInfo,
} from '~/utils/litigation-output'
import type { Driver, YTimeRowsPreview } from '~/types'
import { describeCaughtError } from '@ohishi-exp/dtako-kit'

const drivers = ref<Driver[]>([])
const selectedDriverCd = ref('')
const dateFrom = ref('')
const dateTo = ref('')
const templateKey = ref('templates/kyoto-soft/base.xlsx')
const loading = ref(false)
const error = ref('')
const lastWarnings = ref<string[]>([])

// localStorage 永続化 — フォーム入力値を reload/HMR 後も保持
const STORAGE_KEY = 'y-time-export-form-vars-v1'
interface PersistedVars {
  driverCd?: string
  dateFrom?: string
  dateTo?: string
  templateKey?: string
}
function loadPersistedVars(): PersistedVars | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as PersistedVars) : null
  } catch {
    return null
  }
}
function savePersistedVars() {
  if (typeof localStorage === 'undefined') return
  try {
    const v: PersistedVars = {
      driverCd: selectedDriverCd.value,
      dateFrom: dateFrom.value,
      dateTo: dateTo.value,
      templateKey: templateKey.value,
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(v))
  } catch {
    // quota / private mode 等で失敗しても無視
  }
}
// 任意の input 変更で書き戻し
watch([selectedDriverCd, dateFrom, dateTo, templateKey], savePersistedVars)

// 計算結果プレビュー。行は Excel (ダウンロード) と同じ元から server が作る (`POST /api/y-time-rows`)。
const previewing = ref(false)
const previewData = ref<YTimeRowsPreview | null>(null)
/** プレビューを取ったときの入力。応答 (勤怠の元) は乗務員の名前も期間も持たないので、見出しと暦日の展開は
 * これで出す — 取った後に入力欄を変えても、表の見出しが別の人・別の期間を指さないように押した時点で控える */
const previewInput = ref<{ driverCd: string, from: string, to: string } | null>(null)

/**
 * 行の元の表示 (どの元で作ったか・行を作れなかった勤務・畳み直しの案内・勤務の記録の無い月)。
 * プレビューとダウンロードのどちらの結果かを `label` (見出し) で言う。行を組むのは訴訟準備の出力タブと同じ関数
 * (`litigationOutputSourceLines`)。行が 0 件のときは、何の 0 件かも同じ関数 (`litigationEmptyMessage`) で言う。
 */
const sourceNotice = ref<{ label: string, empty: string, lines: LitigationOutputSourceLine[] } | null>(null)
function showSource(label: string, info: YTimeSourceInfo, rows: number | null) {
  // 元を返さなかった応答は、元を言わない (運行の元に見せない)
  sourceNotice.value = info.source
    ? { label, empty: rows === 0 ? litigationEmptyMessage(info) : '', lines: litigationOutputSourceLines({ ...info, status: 'ok' }) }
    : null
}

/** 見出しに出す乗務員。名前は画面の一覧から引く (一覧に無ければ CD だけ) */
const previewDriverLabel = computed(() => {
  const cd = previewInput.value?.driverCd ?? ''
  const name = drivers.value.find(d => d.driver_cd === cd)?.driver_name
  return name ? `${cd} : ${name}` : cd
})

// テンプレ R2 存在確認
type TemplateStatus =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'exists'; size: number; uploaded: string }
  | { state: 'missing' }
  | { state: 'error'; message: string }
const templateStatus = ref<TemplateStatus>({ state: 'idle' })

// テンプレ upload 用 (dev 補助)
const templateFile = ref<File | null>(null)
const templateFileInput = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const uploadStatus = ref('')

const { token } = useAuth()

/** 分数を `H:MM` または `HH:MM` 形式に整形 (24h 越えも `30:00` 等そのまま 2 桁以上で表示) */
function fmtMinutes(m: number | null | undefined): string {
  if (m == null) return ''
  const sign = m < 0 ? '-' : ''
  const abs = Math.abs(m)
  const h = Math.floor(abs / 60)
  const mm = abs % 60
  return `${sign}${h.toString().padStart(2, '0')}:${mm.toString().padStart(2, '0')}`
}

/** 0 を空文字に置換した分→時刻表示 */
function fmtMinOrBlank(m: number): string {
  return m > 0 ? fmtMinutes(m) : ''
}

/** YTimeRow の rest 7 cell の合計 */
function totalRestMinutes(r: import('~/types').YTimeRow): number {
  return (
    r.rest_prev_5_22
    + r.rest_prev_22_0
    + r.rest_today_0_5
    + r.rest_today_5_22
    + r.rest_today_22_0
    + r.rest_next_0_5
    + r.rest_next_5_22
  )
}

/** yyyy-mm-dd を Date に */
function ymdToDate(s: string): Date | null {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

/** Date を yyyy-mm-dd に */
function dateToYmd(d: Date): string {
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Date を 曜 (日月火...) に */
function dateToWeekday(d: Date): string {
  return ['日', '月', '火', '水', '木', '金', '土'][d.getDay()] ?? ''
}

/**
 * preview rows を 期間内の全暦日に展開。勤務がない日は row=null で空行表示。
 * 戻り値の date 順は from → to。
 */
const previewRowsWithGaps = computed<Array<{ date: string; weekday: string; row: import('~/types').YTimeRow | null }>>(() => {
  if (!previewData.value || !previewInput.value) return []
  const map = new Map<string, import('~/types').YTimeRow>()
  for (const r of previewData.value.rows) map.set(r.date, r)

  const start = ymdToDate(previewInput.value.from)
  const end = ymdToDate(previewInput.value.to)
  if (!start || !end) return []

  const out: Array<{ date: string; weekday: string; row: import('~/types').YTimeRow | null }> = []
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const ymd = dateToYmd(d)
    out.push({
      date: ymd,
      weekday: dateToWeekday(d),
      row: map.get(ymd) ?? null,
    })
  }
  return out
})

function onTemplateFileChange(e: Event) {
  const input = e.target as HTMLInputElement
  templateFile.value = input.files && input.files[0] ? input.files[0] : null
}

// 非 2xx の `Response` から人が読める 1 文を作る `describeApiFailure` は、この画面の
// ローカル関数だった (Refs #890)。**`app/utils/api-error.ts` の `describeResponseFailure`
// と本文の読み方が同型**で、`hasStringReason` の写しまで持っていたので #1008 で撤去した。
//
// **出力は変わる** — `describeResponseFailure` は理由の後ろに「次に何をすればいいか」を
// 足す。理由は共通・やり直し方は画面ごとなので、`retry` にはこの画面に実在するボタンの
// 表記 (`R2 確認` / `R2 に保存` / `ダウンロード`) を**原文ママ**で渡す。
//
// **`計算プレビュー` は `Response` を持たない** — `getYTimeRows()` (`api.ts`) が status と本文つきの
// 失敗を投げるので、兄弟の `describeCaughtError` で同じ形の 1 文にする。

/** 失敗の 1 文。「乗務員CD が alc に未登録」(404 かつ本文の印) だけは、やり直しの案内でなくそう言う
 * (訴訟準備の出力タブと同じ判定・同じ文) */
function failureText(status: number | null, body: unknown, described: string): string {
  return isAlcDriverNotFound(status, body) ? LITIGATION_NOT_FOUND_MESSAGE : described
}

/** R2 上のテンプレ存在確認 */
async function checkTemplate() {
  const key = templateKey.value.trim()
  if (!key) {
    templateStatus.value = { state: 'idle' }
    return
  }
  templateStatus.value = { state: 'checking' }
  try {
    // 同一オリジンなので cookie (`logi_auth_token`) は自動で載るが、cookie の無い
    // 経路でも通るよう `Authorization: Bearer` も明示する — 読み口も
    // `requireAuth` を通すようになった (Refs #988)。上書きの口 (PUT) と同じ扱い。
    const token = currentAccessToken()
    const res = await fetch(`/api/y-time-template?key=${encodeURIComponent(key)}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })
    if (!res.ok) {
      templateStatus.value = {
        state: 'error',
        message: await describeResponseFailure(res, '「R2 確認」を押してください'),
      }
      return
    }
    const json = (await res.json()) as
      | { exists: false; key: string }
      | { exists: true; key: string; size: number; uploaded: string; etag: string }
    if (!json.exists) {
      templateStatus.value = { state: 'missing' }
    } else {
      templateStatus.value = {
        state: 'exists',
        size: json.size,
        uploaded: json.uploaded,
      }
    }
  } catch (e: unknown) {
    templateStatus.value = {
      state: 'error',
      message: e instanceof Error ? e.message : 'チェックに失敗しました',
    }
  }
}

/** templateKey を変更したら状態を idle に戻す (再チェック促す) */
watch(templateKey, () => {
  templateStatus.value = { state: 'idle' }
})

async function uploadTemplate() {
  if (!templateFile.value) {
    uploadStatus.value = 'ファイルを選択してください'
    return
  }
  uploading.value = true
  uploadStatus.value = ''
  try {
    const buf = await templateFile.value.arrayBuffer()
    // 同一オリジンなので cookie (`logi_auth_token`) は自動で載るが、cookie の無い
    // 経路でも通るよう `Authorization: Bearer` も明示する — 上書きの口が
    // `requireAuth` を通すようになった (Refs #988)。`postNet780Archive` と同じ扱い。
    const token = currentAccessToken()
    const headers: Record<string, string> = {
      'content-type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }
    if (token) headers.authorization = `Bearer ${token}`
    const res = await fetch(`/api/y-time-template?key=${encodeURIComponent(templateKey.value)}`, {
      method: 'PUT',
      headers,
      body: buf,
    })
    // 本文が空だと `res.statusText` に落ち、本番 (HTTP/3) は `502: ` と
    // **コロンの後ろが空**になっていた (Refs #890)。`R2 確認` と同じ形に揃える。
    if (!res.ok) throw new Error(await describeResponseFailure(res, '「R2 に保存」を押してください'))
    const json = await res.json() as { key: string; size: number }
    uploadStatus.value = `✓ R2 に保存: ${json.key} (${(json.size / 1024).toFixed(1)} KB)`
  } catch (e: unknown) {
    uploadStatus.value = e instanceof Error ? `✗ ${e.message}` : '✗ アップロードに失敗'
  } finally {
    uploading.value = false
  }
}

onMounted(async () => {
  // 1. localStorage からフォーム値を復元
  const persisted = loadPersistedVars()
  if (persisted) {
    if (persisted.driverCd) selectedDriverCd.value = persisted.driverCd
    if (persisted.dateFrom) dateFrom.value = persisted.dateFrom
    if (persisted.dateTo) dateTo.value = persisted.dateTo
    if (persisted.templateKey) templateKey.value = persisted.templateKey
  }

  // 2. file input がブラウザによって状態保持されている場合に ref へ同期
  // (HMR / リロード後に @change が発火しないケースの救済)
  const el = templateFileInput.value
  if (el?.files && el.files.length > 0) {
    templateFile.value = el.files[0] ?? null
  }

  // 3. ドライバー一覧取得
  try {
    drivers.value = await getDrivers()
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : 'ドライバー一覧の取得に失敗しました'
  }
})

async function previewYTime() {
  if (!selectedDriverCd.value || !dateFrom.value || !dateTo.value) {
    error.value = 'ドライバー / 期間 を入力してください'
    return
  }
  previewing.value = true
  error.value = ''
  previewData.value = null
  sourceNotice.value = null
  lastWarnings.value = []
  const input = { driverCd: selectedDriverCd.value, from: dateFrom.value, to: dateTo.value }
  try {
    const data = await getYTimeRows(input.driverCd, input.from, input.to)
    previewInput.value = input
    previewData.value = data
    lastWarnings.value = data.warnings
    showSource('プレビューの行の元', yTimeSourceFromPreview(data), data.rows.length)
  } catch (e: unknown) {
    const failed = e instanceof ResponseFailure ? e : null
    error.value = `プレビュー取得失敗: ${failureText(failed?.statusCode ?? null, failed?.data, describeCaughtError(e, '「計算プレビュー」を押してください'))}`
  } finally {
    previewing.value = false
  }
}

async function downloadXlsx() {
  if (!selectedDriverCd.value || !dateFrom.value || !dateTo.value) {
    error.value = 'ドライバー / 期間 を入力してください'
    return
  }

  loading.value = true
  error.value = ''
  sourceNotice.value = null
  lastWarnings.value = []

  try {
    // #434 step 2: X-Tenant-ID は手で載せない (server route が introspect で
    // 検証済み tenant を注入)。Authorization は introspect 対象として渡す。
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    if (token.value) headers['authorization'] = `Bearer ${token.value}`

    const res = await fetch('/api/y-time-export', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        driver_cd: selectedDriverCd.value,
        from: dateFrom.value,
        to: dateTo.value,
        template_key: templateKey.value,
      }),
    })

    // 同上。`xlsx 生成失敗 (502): ` と括弧の後ろが空になるのを止める (Refs #890)。
    // **どの操作が落ちたか**は残したいので、ラベルは前置きのまま保つ。
    if (!res.ok) {
      // 404 の出どころ (上流 = 乗務員CD 未登録 / R2 = テンプレ不在) は本文の data で分かる
      const body = await res.clone().json().catch(() => null)
      throw new Error(`xlsx 生成失敗: ${failureText(res.status, body, await describeResponseFailure(res, '「ダウンロード」を押してください'))}`)
    }

    // 行の元 (プレビューと同じ util が作るので、同じ人・同じ期間なら同じ元になる)。
    // 応答ヘッダの読み方は訴訟準備の出力タブと同じ関数
    const result = litigationResultFromHeaders(
      { driverCd: selectedDriverCd.value, from: dateFrom.value, to: dateTo.value },
      res.headers,
    )
    showSource('ダウンロードした Excel の行の元', result, result.rows)

    const warnings = res.headers.get('x-y-time-warnings')
    if (warnings) {
      lastWarnings.value = decodeURIComponent(warnings).split(' / ')
    }
    const missing = res.headers.get('x-y-time-missing-dates')
    if (missing) {
      lastWarnings.value.push(`テンプレに日付が無い: ${missing}`)
    }

    await downloadBlobResponse(res, `y_time_${selectedDriverCd.value}_${dateFrom.value}_${dateTo.value}.xlsx`)
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : 'ダウンロードに失敗しました'
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="space-y-4">
    <h2 class="text-2xl font-bold">Y時間 エクスポート</h2>

    <p class="text-sm text-gray-600 dark:text-gray-400">
      京都ソフト案件 等の証拠書類用 Excel テンプレ (Y時間 シート) に、勤怠の勤務の記録
      (賃金の計算と同じ元) から作った日別 始業/終業/休憩 を自動追記してダウンロードします。
      勤怠の記録が無い会社・勤怠の設定が無い環境では、運行 (デジタコ) から作ります。
      どちらで作ったかは、プレビューとダウンロードの結果に出ます (訴訟準備の出力と同じ行です)。
      テンプレは Cloudflare R2 (<code>dtako-uploads</code>) に配置されたものを参照します。
    </p>

    <div class="bg-white dark:bg-gray-900 p-4 rounded-lg shadow space-y-3">
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-1">ドライバー</label>
          <select
            v-model="selectedDriverCd"
            class="w-full border rounded px-3 py-2 bg-white dark:bg-gray-800"
          >
            <option value="">— 選択 —</option>
            <option v-for="d in drivers" :key="d.id" :value="d.driver_cd">
              {{ d.driver_cd }} : {{ d.driver_name }}
            </option>
          </select>
        </div>
        <div>
          <label class="block text-sm font-medium mb-1">テンプレ Key (R2)</label>
          <div class="flex gap-2">
            <input
              v-model="templateKey"
              type="text"
              class="flex-1 border rounded px-3 py-2 bg-white dark:bg-gray-800 font-mono text-sm"
              placeholder="templates/kyoto-soft/base.xlsx"
            >
            <button
              type="button"
              class="px-2 py-1 text-xs bg-gray-200 dark:bg-gray-700 rounded hover:bg-gray-300 dark:hover:bg-gray-600 disabled:opacity-50"
              :disabled="templateStatus.state === 'checking' || !templateKey"
              @click="checkTemplate"
            >
              R2 確認
            </button>
          </div>
          <div class="mt-1 text-xs">
            <span v-if="templateStatus.state === 'idle'" class="text-gray-500 dark:text-gray-400">
              未確認 — 「R2 確認」をクリック
            </span>
            <span v-else-if="templateStatus.state === 'checking'" class="text-gray-500 dark:text-gray-400">
              確認中...
            </span>
            <span v-else-if="templateStatus.state === 'exists'" class="text-green-700 dark:text-green-400">
              ✓ あり ({{ (templateStatus.size / 1024).toFixed(1) }} KB,
              {{ new Date(templateStatus.uploaded).toLocaleString('ja-JP') }})
            </span>
            <span v-else-if="templateStatus.state === 'missing'" class="text-red-700 dark:text-red-400">
              ✗ なし — 下の「テンプレ xlsx を R2 に保存」から先に upload してください
            </span>
            <span v-else-if="templateStatus.state === 'error'" class="text-red-700 dark:text-red-400">
              ✗ 確認エラー: {{ templateStatus.message }}
            </span>
          </div>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-1">開始日</label>
          <input
            v-model="dateFrom"
            type="date"
            class="w-full border rounded px-3 py-2 bg-white dark:bg-gray-800"
          >
        </div>
        <div>
          <label class="block text-sm font-medium mb-1">終了日</label>
          <input
            v-model="dateTo"
            type="date"
            class="w-full border rounded px-3 py-2 bg-white dark:bg-gray-800"
          >
        </div>
      </div>
      <div class="flex justify-end gap-2">
        <button
          class="px-4 py-2 bg-gray-200 dark:bg-gray-700 text-gray-900 dark:text-gray-100 rounded hover:bg-gray-300 dark:hover:bg-gray-600 disabled:opacity-50"
          :disabled="previewing || !selectedDriverCd || !dateFrom || !dateTo"
          @click="previewYTime"
        >
          <span v-if="previewing">計算中...</span>
          <span v-else>計算プレビュー</span>
        </button>
        <button
          class="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
          :disabled="loading || !selectedDriverCd || !dateFrom || !dateTo"
          @click="downloadXlsx"
        >
          <span v-if="loading">生成中...</span>
          <span v-else>ダウンロード</span>
        </button>
      </div>
    </div>

    <!-- 行の元 (プレビュー / ダウンロードのどちらの結果かを言う) -->
    <div
      v-if="sourceNotice"
      class="bg-white dark:bg-gray-900 p-3 rounded-lg shadow text-sm space-y-1"
      data-testid="y-time-source"
    >
      <div class="font-semibold">{{ sourceNotice.label }}</div>
      <div v-if="sourceNotice.empty" class="text-amber-700 dark:text-amber-400">{{ sourceNotice.empty }}</div>
      <div
        v-for="line in sourceNotice.lines"
        :key="line.kind"
        :class="line.kind === 'source' ? 'text-gray-700 dark:text-gray-300' : line.kind === 'refold' ? 'text-red-700 dark:text-red-400 font-medium' : 'text-amber-700 dark:text-amber-400'"
        :data-line="line.kind"
      >
        {{ line.text }}
      </div>
    </div>

    <!-- 計算結果プレビュー -->
    <div
      v-if="previewData && previewInput"
      class="bg-white dark:bg-gray-900 p-4 rounded-lg shadow space-y-2 text-sm"
    >
      <div class="flex justify-between items-baseline">
        <h3 class="font-semibold">
          計算結果プレビュー
          <span class="text-gray-500 dark:text-gray-400 font-normal text-xs ml-2">
            {{ previewDriverLabel }} /
            {{ previewInput.from }} 〜 {{ previewInput.to }} /
            {{ previewData.rows.length }} 行 (勤務日)
            / {{ previewRowsWithGaps.length }} 暦日
          </span>
        </h3>
      </div>
      <div v-if="previewRowsWithGaps.length === 0" class="text-gray-500 dark:text-gray-400">
        期間が無効です。
      </div>
      <div v-else class="overflow-x-auto">
        <table class="min-w-full border-collapse text-xs">
          <thead class="bg-gray-100 dark:bg-gray-800">
            <tr>
              <th class="border px-2 py-1 text-left" rowspan="3">日付 (A)</th>
              <th class="border px-1 py-1 text-center" rowspan="3">曜 (B)</th>
              <th class="border px-2 py-1 text-left" rowspan="3">備考 (C)</th>
              <th class="border px-2 py-1 text-center" rowspan="3">前日 (F)</th>
              <th class="border px-2 py-1 text-right" rowspan="3">始業 (G)</th>
              <th class="border px-2 py-1 text-right" rowspan="3">終業 (H)</th>
              <th class="border px-2 py-1 text-center" colspan="7">休憩 (I-O)</th>
              <th class="border px-2 py-1 text-right" rowspan="3">休憩計</th>
            </tr>
            <tr>
              <th class="border px-2 py-1 text-center" colspan="2">前日</th>
              <th class="border px-2 py-1 text-center" colspan="3">当日</th>
              <th class="border px-2 py-1 text-center" colspan="2">翌日</th>
            </tr>
            <tr>
              <th class="border px-1 py-1 text-center font-normal text-[10px]">5-22</th>
              <th class="border px-1 py-1 text-center font-normal text-[10px]">22-0</th>
              <th class="border px-1 py-1 text-center font-normal text-[10px]">0-5</th>
              <th class="border px-1 py-1 text-center font-normal text-[10px]">5-22</th>
              <th class="border px-1 py-1 text-center font-normal text-[10px]">22-0</th>
              <th class="border px-1 py-1 text-center font-normal text-[10px]">0-5</th>
              <th class="border px-1 py-1 text-center font-normal text-[10px]">5-22</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="entry in previewRowsWithGaps"
              :key="entry.date"
              :class="[
                'hover:bg-gray-50 dark:hover:bg-gray-800/50',
                !entry.row && 'text-gray-400 dark:text-gray-600',
                entry.weekday === '日' && 'bg-red-50 dark:bg-red-900/20',
                entry.weekday === '土' && 'bg-blue-50 dark:bg-blue-900/20',
              ]"
            >
              <td class="border px-2 py-1 font-mono">{{ entry.date }}</td>
              <td class="border px-1 py-1 text-center">{{ entry.weekday }}</td>
              <td class="border px-2 py-1">{{ entry.row?.note ?? '' }}</td>
              <td class="border px-2 py-1 text-center">{{ entry.row?.previous_day_start ? '1' : '' }}</td>
              <td class="border px-2 py-1 text-right font-mono">{{ entry.row ? fmtMinutes(entry.row.start_minutes_of_day) : '' }}</td>
              <td class="border px-2 py-1 text-right font-mono">{{ entry.row ? fmtMinutes(entry.row.end_minutes_from_bucket_date) : '' }}</td>
              <td class="border px-1 py-1 text-right font-mono text-[11px]">{{ entry.row ? fmtMinOrBlank(entry.row.rest_prev_5_22) : '' }}</td>
              <td class="border px-1 py-1 text-right font-mono text-[11px]">{{ entry.row ? fmtMinOrBlank(entry.row.rest_prev_22_0) : '' }}</td>
              <td class="border px-1 py-1 text-right font-mono text-[11px]">{{ entry.row ? fmtMinOrBlank(entry.row.rest_today_0_5) : '' }}</td>
              <td class="border px-1 py-1 text-right font-mono text-[11px]">{{ entry.row ? fmtMinOrBlank(entry.row.rest_today_5_22) : '' }}</td>
              <td class="border px-1 py-1 text-right font-mono text-[11px]">{{ entry.row ? fmtMinOrBlank(entry.row.rest_today_22_0) : '' }}</td>
              <td class="border px-1 py-1 text-right font-mono text-[11px]">{{ entry.row ? fmtMinOrBlank(entry.row.rest_next_0_5) : '' }}</td>
              <td class="border px-1 py-1 text-right font-mono text-[11px]">{{ entry.row ? fmtMinOrBlank(entry.row.rest_next_5_22) : '' }}</td>
              <td class="border px-2 py-1 text-right font-mono">{{ entry.row ? fmtMinutes(totalRestMinutes(entry.row)) : '' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="error" class="bg-red-50 border border-red-200 text-red-800 p-3 rounded text-sm">
      {{ error }}
    </div>

    <div v-if="lastWarnings.length > 0" class="bg-yellow-50 border border-yellow-200 text-yellow-900 p-3 rounded text-sm space-y-1">
      <div class="font-semibold">⚠ 警告:</div>
      <ul class="list-disc list-inside">
        <li v-for="(w, i) in lastWarnings" :key="i">{{ w }}</li>
      </ul>
    </div>

    <!-- dev 補助: テンプレ xlsx を R2 にアップロード -->
    <details class="bg-white dark:bg-gray-900 p-4 rounded-lg shadow text-sm">
      <summary class="cursor-pointer font-medium">テンプレ xlsx を R2 に保存 (dev 補助)</summary>
      <div class="mt-3 space-y-2">
        <p class="text-gray-600 dark:text-gray-400">
          上記「テンプレ Key (R2)」の場所に xlsx ファイルを書き込みます。本番テンプレと
          被らない key (例: <code>templates/kyoto-soft/dev-test.xlsx</code>) を使うこと推奨。
        </p>
        <input
          ref="templateFileInput"
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          class="block w-full text-sm"
          @change="onTemplateFileChange"
        >
        <button
          class="px-3 py-1.5 bg-gray-700 text-white rounded text-sm hover:bg-gray-800 disabled:opacity-50"
          :disabled="uploading || !templateFile"
          @click="uploadTemplate"
        >
          <span v-if="uploading">アップロード中...</span>
          <span v-else>R2 に保存</span>
        </button>
        <div v-if="uploadStatus" class="text-xs">{{ uploadStatus }}</div>
      </div>
    </details>
  </div>
</template>
