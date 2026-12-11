<script setup lang="ts">
// 免許証期限: 免許証の有効期限が切れている / 1 か月以内に切れる在籍乗務員の一覧 (relay `/restraint-api/license-expiry`)。
// 一覧は乗務員マスタ同期 (JST 7/12/15/17/19 時) が theearth から読んだもの。毎朝 7:00 に同じ一覧を
// 取り込み失敗メールと同じ宛先へ送っている (該当者 0 名でも送る)。この画面は見るのと今すぐ送るだけ。
// 見るだけなら theearth にはログインしない。会社の選び方は vehicle-health.vue と同じ。
import { currentAccessToken, getViewerComps } from '~/utils/api'
import { b64urlUtf8 } from '~/composables/useTheearthSession'
import { dtakoCompDisplay, pickViewerComp, viewerCompOptions } from '~/utils/dtako-comps'
import { describeCaughtError } from '@ohishi-exp/dtako-kit'

interface LicenseExpiryEntry { code: string, name: string, expiry: string, daysLeft: number }
interface LicenseExpirySnapshot {
  as_of: string
  today: string
  limit: string
  expired: LicenseExpiryEntry[]
  soon: LicenseExpiryEntry[]
  unregistered: number
}
interface LicenseExpiryView {
  ok: boolean
  mail_attempted: boolean
  license_expiry: LicenseExpirySnapshot | null
  error?: string
}

const VIEWER_COMP_STORAGE_KEY = 'return-watch-viewer-comp'
const RESTRAINT_VIEWER_COMP_STORAGE_KEY = 'restraint-viewer-comp'
const viewerComp = ref('')
const viewerComps = ref<string[] | null>(null)
const { lastAccount } = useRestraintSession()

const snapshot = ref<LicenseExpirySnapshot | null>(null)
const loaded = ref(false)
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

function slash(date: string): string {
  return date.replace(/-/g, '/')
}

function leftText(e: LicenseExpiryEntry): string {
  if (e.daysLeft < 0) return `${-e.daysLeft} 日超過`
  if (e.daysLeft === 0) return '本日まで'
  return `あと ${e.daysLeft} 日`
}

function asOfText(iso: string): string {
  return new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })
}

async function load() {
  if (!viewerComp.value) return
  loading.value = true
  try {
    const view = await $fetch<LicenseExpiryView>('/restraint-api/license-expiry', { headers: authHeaders() })
    snapshot.value = view.license_expiry
    loaded.value = true
    pageError.value = ''
  }
  catch (e) {
    pageError.value = describeCaughtError(e, '「再読み込み」を押してやり直してください')
  }
  finally {
    loading.value = false
  }
}

/** 乗務員マスタを読み直して、毎朝 7:00 と同じ 1 通を今すぐ送る (宛先は relay の設定で固定。届いたかまでは分からない)。 */
async function notifyNow() {
  sending.value = true
  notifyResult.value = ''
  try {
    const view = await $fetch<LicenseExpiryView>('/restraint-api/license-expiry/notify', { method: 'POST', headers: authHeaders() })
    snapshot.value = view.license_expiry
    loaded.value = true
    const s = view.license_expiry
    notifyResult.value = s
      ? `期限切れ ${s.expired.length} 名・1 か月以内 ${s.soon.length} 名の一覧で送信しました (宛先は取り込み失敗メールと同じ)`
      : '送信しました (宛先は取り込み失敗メールと同じ)'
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
  snapshot.value = null
  loaded.value = false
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
        免許証期限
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
      免許証の有効期限が切れている、または 1 か月以内に切れる在籍乗務員の一覧です (退職者は出しません)。
      一覧は乗務員マスタの同期 (7/12/15/17/19 時) が theearth から読んだもので、
      毎朝 7:00 に同じ一覧を取り込み失敗メールと同じ宛先へ送っています (該当者がいない日も送ります)。
      「今すぐメールで送る」は theearth の乗務員マスタを読み直してから送るので、数十秒かかります。
    </p>

    <UAlert v-if="pageError" color="error" variant="subtle" :description="pageError" />

    <UAlert
      v-if="loaded && !snapshot"
      color="warning"
      variant="subtle"
      description="まだ乗務員マスタの同期が一覧を残していません。次の同期を待つか、「今すぐメールで送る」で読み直してください。"
    />

    <template v-if="snapshot">
      <p class="text-sm text-gray-500">
        {{ asOfText(snapshot.as_of) }} の同期時点 / {{ slash(snapshot.today) }} から {{ slash(snapshot.limit) }} までに期限が来る人を表示
        <template v-if="snapshot.unregistered > 0">
          / 有効期限が未登録の在籍乗務員 {{ snapshot.unregistered }} 名
        </template>
      </p>

      <section v-for="group in [{ title: '期限切れ', rows: snapshot.expired, cls: 'text-red-600' }, { title: '1 か月以内に期限', rows: snapshot.soon, cls: 'text-amber-600' }]" :key="group.title" class="space-y-2">
        <h2 class="font-semibold">
          {{ group.title }} ({{ group.rows.length }} 名)
        </h2>
        <p v-if="group.rows.length === 0" class="text-sm text-gray-500">
          該当なし
        </p>
        <table v-else class="w-full text-sm border dark:border-gray-700">
          <thead class="bg-gray-50 dark:bg-gray-800">
            <tr>
              <th class="p-2 text-left">
                乗務員CD
              </th>
              <th class="p-2 text-left">
                氏名
              </th>
              <th class="p-2 text-left">
                有効期限
              </th>
              <th class="p-2 text-left">
                残り
              </th>
            </tr>
          </thead>
          <tbody class="divide-y dark:divide-gray-700">
            <tr v-for="r in group.rows" :key="r.code">
              <td class="p-2">
                {{ r.code }}
              </td>
              <td class="p-2">
                {{ r.name }}
              </td>
              <td class="p-2" :class="group.cls">
                {{ slash(r.expiry) }}
              </td>
              <td class="p-2" :class="group.cls">
                {{ leftText(r) }}
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
  </div>
</template>
