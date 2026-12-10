<script setup lang="ts">
// 車両点検: デジタコの通信が 2 か月以上なく、かつ車検が切れている車両の一覧 (relay `/restraint-api/vehicle-health`)。
// 毎週月曜 7:00 JST に同じ一覧を取り込み失敗メールと同じ宛先へ送っている。この画面は見るのと今すぐ送るだけ。
// theearth にはログインしない (viewer 経路。return-watch.vue と同じ会社の選び方)。
import { currentAccessToken, getViewerComps } from '~/utils/api'
import { b64urlUtf8 } from '~/composables/useTheearthSession'
import { dtakoCompDisplay, pickViewerComp, viewerCompOptions } from '~/utils/dtako-comps'
import { describeCaughtError } from '@ohishi-exp/dtako-kit'

interface VehicleHealthRow { vehicle_cd: number, vehicle_name: string, last_data_at: string, expires_on: string }
interface VehicleHealthUnjudged { vehicle_cd: number, vehicle_name: string, last_data_at: string, reason: 'no_inspection' | 'expiry_unknown' }
interface VehicleHealthView {
  as_of: string
  stale_before: string
  vehicles: number
  inspections: number
  stale: number
  rows: VehicleHealthRow[]
  unjudged: VehicleHealthUnjudged[]
}

const UNJUDGED_TEXT: Record<VehicleHealthUnjudged['reason'], string> = {
  no_inspection: '車検証と照合できない',
  expiry_unknown: '車検の期限が読めない',
}

const VIEWER_COMP_STORAGE_KEY = 'return-watch-viewer-comp'
const RESTRAINT_VIEWER_COMP_STORAGE_KEY = 'restraint-viewer-comp'
const viewerComp = ref('')
const viewerComps = ref<string[] | null>(null)
const { lastAccount } = useRestraintSession()

const view = ref<VehicleHealthView | null>(null)
const loading = ref(false)
const sending = ref(false)
const pageError = ref('')
const notifyResult = ref('')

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
    view.value = await $fetch<VehicleHealthView>('/restraint-api/vehicle-health', { headers: authHeaders() })
    pageError.value = ''
  }
  catch (e) {
    pageError.value = describeCaughtError(e, '「再読み込み」を押してやり直してください')
  }
  finally {
    loading.value = false
  }
}

/** 毎週月曜 7:00 と同じ 1 通を今すぐ送る (宛先は relay の設定で固定。届いたかまでは分からない)。 */
async function notifyNow() {
  sending.value = true
  notifyResult.value = ''
  try {
    view.value = await $fetch<VehicleHealthView>('/restraint-api/vehicle-health/notify', { method: 'POST', headers: authHeaders() })
    notifyResult.value = `${view.value.rows.length} 台の一覧で送信しました (宛先は取り込み失敗メールと同じ)`
    pageError.value = ''
  }
  catch (e) {
    pageError.value = describeCaughtError(e, 'もう一度「今すぐメールで送る」を押してください')
  }
  finally {
    sending.value = false
  }
}

function changeComp(comp: string) {
  viewerComp.value = comp
  localStorage.setItem(VIEWER_COMP_STORAGE_KEY, comp)
  view.value = null
  notifyResult.value = ''
  load()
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
        車両点検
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
      <UButton size="sm" variant="outline" icon="i-lucide-refresh-cw" :loading="loading" :disabled="!viewerComp || sending" @click="load">
        再読み込み
      </UButton>
      <UButton size="sm" variant="outline" icon="i-lucide-send" :loading="sending" :disabled="!viewerComp || loading" @click="notifyNow">
        今すぐメールで送る
      </UButton>
      <span v-if="notifyResult" class="text-sm text-green-600">{{ notifyResult }}</span>
    </div>

    <p class="text-sm text-gray-500">
      デジタコの通信が 2 か月以上なく (車輌現在地の最終データ時刻)、かつ車検が切れている (carins の車検証の有効期限) 車両の一覧です。
      毎週月曜 7:00 に同じ一覧を取り込み失敗メールと同じ宛先へ送っています。
      車両名と車検証の登録番号で結んでいるので、結べなかった車両は下の「判定できなかった車両」に出ます。
    </p>

    <UAlert v-if="pageError" color="error" variant="subtle" :description="pageError" />

    <template v-if="view">
      <p class="text-sm text-gray-500">
        {{ view.as_of }} 時点 / 最終データが {{ view.stale_before }} より前を「通信なし」とみなす /
        見た車両 {{ view.vehicles }} 台・車検証 {{ view.inspections }} 件・通信 2 か月以上なし {{ view.stale }} 台
      </p>
      <UAlert
        v-if="view.vehicles === 0"
        color="warning"
        variant="subtle"
        description="この会社は車輌現在地を取り込んでいないため、通信の有無を判定できません。"
      />

      <section class="space-y-2">
        <h2 class="font-semibold">
          通信 2 か月以上なし かつ 車検切れ ({{ view.rows.length }} 台)
        </h2>
        <p v-if="view.rows.length === 0" class="text-sm text-gray-500">
          該当なし
        </p>
        <table v-else class="w-full text-sm border dark:border-gray-700">
          <thead class="bg-gray-50 dark:bg-gray-800">
            <tr>
              <th class="p-2 text-left">
                車両
              </th>
              <th class="p-2 text-right">
                車輌CD
              </th>
              <th class="p-2 text-left">
                最終データ
              </th>
              <th class="p-2 text-left">
                車検期限
              </th>
            </tr>
          </thead>
          <tbody class="divide-y dark:divide-gray-700">
            <tr v-for="r in view.rows" :key="r.vehicle_cd">
              <td class="p-2">
                {{ r.vehicle_name }}
              </td>
              <td class="p-2 text-right">
                {{ r.vehicle_cd }}
              </td>
              <td class="p-2">
                {{ r.last_data_at }}
              </td>
              <td class="p-2 text-red-600">
                {{ r.expires_on }}
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="view.unjudged.length > 0" class="space-y-2">
        <h2 class="font-semibold">
          通信 2 か月以上なしだが車検を判定できなかった車両 ({{ view.unjudged.length }} 台)
        </h2>
        <ul class="divide-y rounded border text-sm dark:border-gray-700">
          <li v-for="u in view.unjudged" :key="u.vehicle_cd" class="flex flex-wrap gap-3 p-2">
            <span>{{ u.vehicle_name }}</span>
            <span class="text-gray-500">車輌CD {{ u.vehicle_cd }}</span>
            <span class="text-gray-500">最終データ {{ u.last_data_at }}</span>
            <span class="text-amber-600">{{ UNJUDGED_TEXT[u.reason] }}</span>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>
