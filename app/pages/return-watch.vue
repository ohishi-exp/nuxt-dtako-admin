<script setup lang="ts">
// 監視対象車両の営業所への帰着予定 (relay `/restraint-api/return-watch`)。
// ETA は relay の 10 分 tick が出し直しており、この画面は登録・解除と一覧の表示だけ。
// theearth にはログインしない (viewer 経路。litigation.vue と同じ会社の選び方)。
import { currentAccessToken, getViewerComps } from '~/utils/api'
import { b64urlUtf8 } from '~/composables/useTheearthSession'
import { dtakoCompDisplay, pickViewerComp, viewerCompOptions } from '~/utils/dtako-comps'
import { defaultKeep, filterVehicles, groupWatchesByDepot, guessDepotKey, osmEmbedUrl, tripBadge, vehicleLatLng, type ReturnWatchEntry, type ReturnWatchTrips, type ReturnWatchVehicle, type ReturnWatchView } from '~/utils/return-watch'
import { describeCaughtError } from '@ohishi-exp/dtako-kit'

const VIEWER_COMP_STORAGE_KEY = 'return-watch-viewer-comp'
const RESTRAINT_VIEWER_COMP_STORAGE_KEY = 'restraint-viewer-comp'
const viewerComp = ref('')
const viewerComps = ref<string[] | null>(null)
const { lastAccount } = useRestraintSession()

const view = ref<ReturnWatchView | null>(null)
const loading = ref(false)
const pageError = ref('')
const query = ref('')
const depotFor = ref<Record<string, string>>({})
// 登録時の「ずっと監視」。触っていない車両は帰着先から初期値を決める (北九州・大阪は入り)
const keepFor = ref<Record<string, boolean>>({})
const busy = ref<string | null>(null)

function authHeaders(): Record<string, string> {
  const token = currentAccessToken()
  return {
    'X-Theearth-Comp-Id': viewerComp.value,
    'X-Theearth-User-B64': b64urlUtf8('viewer'),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

async function load() {
  if (!viewerComp.value) return
  loading.value = true
  try {
    view.value = await $fetch<ReturnWatchView>('/restraint-api/return-watch', { headers: authHeaders() })
    pageError.value = ''
  }
  catch (e) {
    pageError.value = describeCaughtError(e, '「再読み込み」を押してやり直してください')
  }
  finally {
    loading.value = false
  }
}

const watching = computed(() => new Set((view.value?.watches ?? []).filter(w => w.status === 'active').map(w => w.vehicle_cd)))
const candidates = computed(() => filterVehicles(view.value?.vehicles ?? [], query.value, watching.value))
const depotOptions = computed(() => (view.value?.depots ?? []).map(d => ({ label: d.name, value: d.key })))
const activeWatches = computed(() => (view.value?.watches ?? []).filter(w => w.status === 'active'))
const activeGroups = computed(() => groupWatchesByDepot(activeWatches.value, view.value?.depots ?? []))
const endedWatches = computed(() => (view.value?.watches ?? []).filter(w => w.status !== 'active'))

function depotOf(v: ReturnWatchVehicle): string {
  return depotFor.value[v.vehicleCd] ?? guessDepotKey(v.vehicleName)
}

function keepOf(v: ReturnWatchVehicle): boolean {
  return keepFor.value[v.vehicleCd] ?? defaultKeep(depotOf(v))
}

async function register(v: ReturnWatchVehicle) {
  const depotKey = depotOf(v)
  if (!depotKey) {
    pageError.value = `${v.vehicleName ?? v.vehicleCd} の帰着先の営業所を選んでください`
    return
  }
  busy.value = v.vehicleCd
  try {
    await $fetch('/restraint-api/return-watch', {
      method: 'POST',
      headers: authHeaders(),
      body: { vehicle_cd: v.vehicleCd, depot_key: depotKey, keep: keepOf(v) },
    })
    await load()
  }
  catch (e) {
    pageError.value = describeCaughtError(e, 'もう一度「監視する」を押してください')
  }
  finally {
    busy.value = null
  }
}

async function cancel(id: number) {
  busy.value = `w${id}`
  try {
    await $fetch(`/restraint-api/return-watch?id=${id}`, { method: 'DELETE', headers: authHeaders() })
    await load()
  }
  catch (e) {
    pageError.value = describeCaughtError(e, 'もう一度「解除」を押してください')
  }
  finally {
    busy.value = null
  }
}

const notifyResult = ref('')

/** 毎朝 8:00 と同じ一覧を今すぐ LINE WORKS へ 1 通送る (宛先は relay の設定で固定)。 */
async function notifyNow() {
  busy.value = 'notify'
  notifyResult.value = ''
  try {
    const res = await $fetch<{ sent: boolean, watches: number }>('/restraint-api/return-watch/notify', { method: 'POST', headers: authHeaders() })
    notifyResult.value = res.sent ? `${res.watches} 台の一覧を送りました` : '監視中の車両が無いので送っていません'
    pageError.value = ''
  }
  catch (e) {
    pageError.value = describeCaughtError(e, 'もう一度「今すぐ LINE WORKS に送る」を押してください')
  }
  finally {
    busy.value = null
  }
}

/** その 1 台を今日だけ 1 時間ごとに送る / 止める (日付が変われば relay 側で自然に止まる)。 */
async function toggleHourly(w: ReturnWatchEntry) {
  const on = !w.hourly_today
  busy.value = `h${w.id}`
  try {
    await $fetch(`/restraint-api/return-watch?id=${w.id}&hourly=${on ? 'on' : 'off'}`, { method: 'PUT', headers: authHeaders() })
    const who = w.vehicle_name ?? w.vehicle_cd
    notifyResult.value = on ? `${who} を今日いっぱい 1 時間ごとに送ります (次の 10 分更新から)` : `${who} の 1 時間ごとを止めました`
    pageError.value = ''
    await load()
  }
  catch (e) {
    pageError.value = describeCaughtError(e, `もう一度「${on ? '1 時間ごと' : '1 時間ごとを止める'}」を押してください`)
  }
  finally {
    busy.value = null
  }
}

/** ずっと監視にする / 帰着で終わる監視に戻す。 */
async function toggleKeep(w: ReturnWatchEntry) {
  const on = !w.keep
  busy.value = `k${w.id}`
  try {
    await $fetch(`/restraint-api/return-watch?id=${w.id}&keep=${on ? 'on' : 'off'}`, { method: 'PUT', headers: authHeaders() })
    const who = w.vehicle_name ?? w.vehicle_cd
    notifyResult.value = on ? `${who} をずっと監視にしました (帰着しても解除するまで続けます)` : `${who} は次の帰着で監視を終えます`
    pageError.value = ''
    await load()
  }
  catch (e) {
    pageError.value = describeCaughtError(e, `もう一度「${on ? 'ずっと監視' : 'ずっと監視をやめる'}」を押してください`)
  }
  finally {
    busy.value = null
  }
}

// 現在地のモーダル (車輌動態の写し。10 分おきに更新)
const locationOf = ref<ReturnWatchEntry | null>(null)
const locationOpen = computed({
  get: () => locationOf.value !== null,
  set: (open: boolean) => { if (!open) locationOf.value = null },
})
const locationVehicle = computed(() => view.value?.vehicles.find(v => v.vehicleCd === locationOf.value?.vehicle_cd) ?? null)
const locationPoint = computed(() => vehicleLatLng(locationVehicle.value))
// 地図は OpenStreetMap の埋め込み (埋め込み用に公開されている口。Google マップの埋め込みは
// API キーが要り、キー無しの口は X-Frame-Options: SAMEORIGIN で枠に出ない)
const mapEmbedUrl = computed(() => locationPoint.value ? osmEmbedUrl(locationPoint.value) : '')
const mapLinkUrl = computed(() => locationPoint.value ? `https://www.google.com/maps?q=${locationPoint.value.lat},${locationPoint.value.lng}` : '')

// 一番星のモーダル (推定と同じ口・同じ枝番で relay が引き直す)
const tripsOf = ref<ReturnWatchEntry | null>(null)
const trips = ref<ReturnWatchTrips | null>(null)
const tripsError = ref('')
const tripsOpen = computed({
  get: () => tripsOf.value !== null,
  set: (open: boolean) => { if (!open) tripsOf.value = null },
})

async function openTrips(w: ReturnWatchEntry) {
  tripsOf.value = w
  trips.value = null
  tripsError.value = ''
  try {
    trips.value = await $fetch<ReturnWatchTrips>(`/restraint-api/return-watch/trips?id=${w.id}`, { headers: authHeaders() })
  }
  catch (e) {
    tripsError.value = describeCaughtError(e, 'モーダルを閉じて「一番星」をもう一度押してください')
  }
}

function md(date: string | null): string {
  return date ? `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}` : '-'
}

function changeComp(comp: string) {
  viewerComp.value = comp
  localStorage.setItem(VIEWER_COMP_STORAGE_KEY, comp)
  view.value = null
  load()
}

function fmtTime(iso: string | null): string {
  if (!iso) return '-'
  return new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

onMounted(async () => {
  try {
    viewerComps.value = await getViewerComps()
    viewerComp.value = pickViewerComp(
      viewerComps.value,
      localStorage.getItem(VIEWER_COMP_STORAGE_KEY),
      localStorage.getItem(RESTRAINT_VIEWER_COMP_STORAGE_KEY),
      lastAccount().compId,
    )
  }
  catch (e) {
    pageError.value = describeCaughtError(e, '画面を再読み込みしてください')
  }
  if (viewerComp.value) load()
})
</script>

<template>
  <div class="p-4 space-y-6 max-w-5xl">
    <div class="flex flex-wrap items-center gap-3">
      <h1 class="text-xl font-bold">
        帰着予定
      </h1>
      <USelect
        v-if="viewerCompOptions(viewerComps).length > 1 || !viewerComp"
        :model-value="viewerComp"
        :items="viewerCompOptions(viewerComps)"
        placeholder="会社を選ぶ"
        class="w-56"
        @update:model-value="(v: string) => changeComp(v)"
      />
      <span v-else class="text-sm text-gray-500">{{ dtakoCompDisplay(viewerComp) }}</span>
      <UButton size="sm" variant="outline" icon="i-lucide-refresh-cw" :loading="loading" :disabled="!viewerComp" @click="load">
        再読み込み
      </UButton>
    </div>

    <p class="text-sm text-gray-500">
      一番星の最後の卸 (納入年月日と卸地) と車両の現在位置から、営業所までの直線距離で帰着をおおよそ推定します。
      推定は 10 分おきに更新され、毎朝 8:00 に一覧、営業所に戻って運行終了したときに 1 通、LINE WORKS へ送ります。
      車両ごとの「今日だけ 1 時間ごと」を入れると、その 1 台の帰着予定を次の 10 分更新で 1 通、その後はその日のあいだ毎時 0〜10 分ごろに送ります。
      一番星の「帰庫」の行は配車の予定日として並べて表示します。
      「ずっと監視」の車両は帰着しても監視を終えず、営業所を離れたら次の運行の帰着予定を出します (解除するまで続きます。北九州・大阪は登録時の初期値が入り)。
    </p>

    <UAlert v-if="pageError" color="error" variant="subtle" :description="pageError" />

    <section v-if="view" class="space-y-2">
      <div class="flex flex-wrap items-center gap-3">
        <h2 class="font-semibold">
          監視中 ({{ activeWatches.length }} 台)
        </h2>
        <UButton size="xs" variant="outline" icon="i-lucide-send" :loading="busy === 'notify'" :disabled="busy !== null || activeWatches.length === 0" @click="notifyNow">
          今すぐ LINE WORKS に送る
        </UButton>
        <span v-if="notifyResult" class="text-sm text-green-600">{{ notifyResult }}</span>
      </div>
      <p v-if="activeWatches.length === 0" class="text-sm text-gray-500">
        監視中の車両はありません。下の一覧から登録してください。
      </p>
      <div v-for="g in activeGroups" :key="g.key" class="space-y-1">
        <h3 class="text-sm font-semibold text-gray-600 dark:text-gray-300">
          {{ g.name }} ({{ g.watches.length }} 台)
        </h3>
        <ul class="divide-y rounded border dark:border-gray-700">
          <li v-for="w in g.watches" :key="w.id" class="flex items-start justify-between gap-3 p-2 text-sm">
            <div>
              <div>{{ w.line_body ?? w.line }}</div>
              <div class="text-xs text-gray-500">
                更新 {{ fmtTime(w.eta_updated_at) }}{{ w.eta_updated_at ? '' : ' (次の 10 分更新で出ます)' }}
              </div>
            </div>
            <div class="flex shrink-0 gap-2">
              <UButton size="xs" variant="outline" icon="i-lucide-map-pin" @click="locationOf = w">
                現在地
              </UButton>
              <UButton size="xs" variant="outline" icon="i-lucide-list" @click="openTrips(w)">
                一番星
              </UButton>
              <UButton
                size="xs"
                :variant="w.hourly_today ? 'solid' : 'outline'"
                icon="i-lucide-alarm-clock"
                :loading="busy === `h${w.id}`"
                :disabled="busy !== null"
                @click="toggleHourly(w)"
              >
                {{ w.hourly_today ? '1 時間ごとを止める' : '今日だけ 1 時間ごと' }}
              </UButton>
              <UButton
                size="xs"
                :variant="w.keep ? 'solid' : 'outline'"
                icon="i-lucide-repeat"
                :loading="busy === `k${w.id}`"
                :disabled="busy !== null"
                @click="toggleKeep(w)"
              >
                {{ w.keep ? 'ずっと監視中' : 'ずっと監視' }}
              </UButton>
              <UButton size="xs" color="neutral" variant="outline" :loading="busy === `w${w.id}`" @click="cancel(w.id)">
                解除
              </UButton>
            </div>
          </li>
        </ul>
      </div>
      <details v-if="endedWatches.length > 0" class="text-sm">
        <summary class="cursor-pointer text-gray-500">
          直近 3 日に終わったもの ({{ endedWatches.length }})
        </summary>
        <ul class="mt-1 space-y-1">
          <li v-for="w in endedWatches" :key="w.id">
            {{ w.status === 'ended' ? '帰着' : '解除' }} {{ fmtTime(w.ended_at) }} — {{ w.vehicle_name ?? w.vehicle_cd }} {{ w.driver_name ?? '' }}
          </li>
        </ul>
      </details>
    </section>

    <section v-if="view" class="space-y-2">
      <h2 class="font-semibold">
        車両を登録する
      </h2>
      <p class="text-xs text-gray-500">
        車両と乗務員は theearth の車輌動態 (10 分おき、最新 {{ fmtTime(view.vehicles_updated_at) }}) から。帰着先はナンバーから初期値を入れていますが、ナンバーは登録地なので実際の帰着先に直してください。
      </p>
      <UInput v-model="query" placeholder="乗務員CD・氏名・ナンバーで絞る" icon="i-lucide-search" class="w-72" />
      <p v-if="view.vehicles.length === 0" class="text-sm text-gray-500">
        車輌動態の写しがまだありません (次の 10 分更新で出ます)。
      </p>
      <table v-else class="w-full text-sm">
        <thead class="text-left text-gray-500">
          <tr>
            <th class="py-1">
              乗務員
            </th>
            <th>車両</th>
            <th>状態</th>
            <th>帰着先</th>
            <th>ずっと</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="v in candidates" :key="v.vehicleCd" class="border-t dark:border-gray-700">
            <td class="py-1">
              ({{ v.driverCode }}) {{ v.driverName }}
            </td>
            <td>{{ v.vehicleName ?? v.vehicleCd }}</td>
            <td>{{ v.allState ?? '-' }} <span class="text-xs text-gray-500">{{ v.address ?? '' }}</span></td>
            <td>
              <USelect
                :model-value="depotOf(v)"
                :items="depotOptions"
                placeholder="選ぶ"
                class="w-40"
                @update:model-value="(k: string) => (depotFor[v.vehicleCd] = k)"
              />
            </td>
            <td>
              <UCheckbox
                :model-value="keepOf(v)"
                aria-label="ずっと監視"
                @update:model-value="(k: boolean | 'indeterminate') => (keepFor[v.vehicleCd] = k === true)"
              />
            </td>
            <td>
              <UButton size="xs" :loading="busy === v.vehicleCd" :disabled="busy !== null" @click="register(v)">
                監視する
              </UButton>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
    <UModal v-model:open="locationOpen" :title="`現在地 — ${locationOf?.vehicle_name ?? locationOf?.vehicle_cd ?? ''}`">
      <template #body>
        <div class="space-y-3 text-sm">
          <p v-if="!locationVehicle" class="text-gray-500">
            この車両は最新の車輌動態にありません。
          </p>
          <template v-else>
            <dl class="grid grid-cols-[6rem_1fr] gap-y-1">
              <dt class="text-gray-500">乗務員</dt>
              <dd>{{ locationVehicle.driverName ?? '-' }}</dd>
              <dt class="text-gray-500">状態</dt>
              <dd>{{ locationVehicle.allState ?? '-' }}</dd>
              <dt class="text-gray-500">住所</dt>
              <dd>{{ locationVehicle.address ?? '-' }}</dd>
              <dt class="text-gray-500">位置の時刻</dt>
              <dd>{{ locationVehicle.dataDatetime ?? '-' }} <span class="text-xs text-gray-500">(車輌動態の写し {{ fmtTime(view?.vehicles_updated_at ?? null) }})</span></dd>
            </dl>
            <p v-if="!locationPoint" class="text-gray-500">
              位置 (緯度経度) が取れていないため地図は出せません。
            </p>
            <template v-else>
              <iframe :src="mapEmbedUrl" class="h-80 w-full rounded border-0" loading="lazy" referrerpolicy="no-referrer" title="現在地の地図" />
              <a :href="mapLinkUrl" target="_blank" rel="noopener" class="text-blue-500 hover:underline">Google マップで開く</a>
            </template>
          </template>
        </div>
      </template>
    </UModal>
    <UModal v-model:open="tripsOpen" :title="`一番星 — ${tripsOf?.vehicle_name ?? tripsOf?.vehicle_cd ?? ''} ${tripsOf?.driver_name ?? ''}`" :ui="{ content: 'sm:max-w-4xl' }">
      <template #body>
        <div class="space-y-2 text-sm">
          <UAlert v-if="tripsError" color="error" variant="subtle" :description="tripsError" />
          <p v-else-if="!trips" class="text-gray-500">
            読み込み中…
          </p>
          <template v-else>
            <p class="text-xs text-gray-500">
              推定に使っている運転日報明細 (今日の 3 日前〜21 日後、積日順)。「最後の卸」から営業所へ戻る時刻を、「積んでいる荷」から途中で営業所に寄るかを推定しています。
              <span v-if="trips.excluded > 0">同じ車輌C の別の車の行 {{ trips.excluded }} 件は外しています。</span>
              <span v-if="trips.note">{{ trips.note }}</span>
            </p>
            <p v-if="trips.rows.length === 0" class="text-gray-500">
              行がありません。
            </p>
            <table v-else class="w-full text-xs">
              <thead class="text-left text-gray-500">
                <tr>
                  <th class="py-1">
                    積日
                  </th>
                  <th>納入日</th>
                  <th>発 → 着</th>
                  <th>得意先</th>
                  <th>品名</th>
                  <th>数量</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                <tr v-for="(t, i) in trips.rows" :key="i" class="border-t dark:border-gray-700" :class="t.kind === 'transport' ? '' : 'text-gray-500'">
                  <td class="py-1">
                    {{ md(t.sale_date) }}
                  </td>
                  <td>{{ md(t.delivery_date) }}</td>
                  <td>{{ t.kind === 'transport' ? `${t.origin || '-'} → ${t.dest || '-'}` : '' }}</td>
                  <td>{{ t.customer_name }}</td>
                  <td>{{ t.item_name }}</td>
                  <td>{{ t.quantity }}</td>
                  <td>
                    <UBadge v-if="tripBadge(t)" size="sm" :color="t.role ? 'primary' : 'neutral'" variant="subtle">
                      {{ tripBadge(t) }}
                    </UBadge>
                  </td>
                </tr>
              </tbody>
            </table>
          </template>
        </div>
      </template>
    </UModal>
  </div>
</template>
