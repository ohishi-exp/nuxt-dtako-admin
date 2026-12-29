<script setup lang="ts">
import { AuthToolbar } from '@ippoan/auth-client'
import { resolveCodeVersion } from '~/utils/code-version'

const route = useRoute()
// いま動いている画面の版 (タグのビルドだけ `v0.0.N`。staging / preview / ローカルは `unknown`)。
// 本番に切り替わったか (flip) を画面で確かめられるよう、サイドバーの一番下に出す。
const appVersion = resolveCodeVersion(useRuntimeConfig().public.codeVersion)

const navigation = [
  { label: 'アップロード', icon: 'i-lucide-upload', to: '/upload' },
  { label: '運行一覧', icon: 'i-lucide-truck', to: '/operations' },
  { label: '日別稼働', icon: 'i-lucide-clock', to: '/daily-hours' },
  { label: '拘束時間管理表', icon: 'i-lucide-shield-check', to: '/restraint-report' },
  { label: 'Y時間 エクスポート', icon: 'i-lucide-file-spreadsheet', to: '/y-time-export' },
  { label: '車輛設定', icon: 'i-lucide-cog', to: '/vehicle-settings' },
  { label: 'CSV比較', icon: 'i-lucide-git-compare', to: '/restraint-compare' },
  { label: 'イベント分類', icon: 'i-lucide-settings', to: '/event-classifications' },
  { label: 'スクレイプ', icon: 'i-lucide-download', to: '/scraper' },
  { label: '映像確認', icon: 'i-lucide-video', to: '/vid-check' },
  { label: 'datr 一括検索', icon: 'i-lucide-file-search', to: '/datr-search' },
  { label: 'NET780 ビューア', icon: 'i-lucide-file-archive', to: '/net780' },
  { label: 'NET780 履歴', icon: 'i-lucide-history', to: '/net780/history' },
  // 外部利用者向け standalone ページ (theearth credential ログイン、Refs #90)。
  // 管理者が URL を案内する時の入口としてサイドバーにも出しておく。
  { label: 'DVR 動画', icon: 'i-lucide-cctv', to: '/dvr-viewer' },
  { label: '位置情報・動態履歴', icon: 'i-lucide-map-pin', to: '/dvr-map' },
  { label: '帰着予定', icon: 'i-lucide-house', to: '/return-watch' },
  { label: '車両点検', icon: 'i-lucide-clipboard-check', to: '/vehicle-health' },
  { label: '免許証期限', icon: 'i-lucide-id-card', to: '/license-expiry' },
  { label: '休憩ポイント', icon: 'i-lucide-map', to: '/rest-map' },
  { label: '専用・高速ボタン確認', icon: 'i-lucide-gauge', to: '/way-buttons' },
  { label: '日報編集', icon: 'i-lucide-file-edit', to: '/daily-report-edit' },
  { label: '拘束CSV取得', icon: 'i-lucide-timer', to: '/restraint-fetch' },
  { label: '拘束×賃金', icon: 'i-lucide-japanese-yen', to: '/restraint-wage' },
  { label: '保存済み検証一覧', icon: 'i-lucide-clipboard-list', to: '/profit/monthly' },
  { label: '類似運行検索・比較', icon: 'i-lucide-search', to: '/profit/compare' },
  { label: '運行手当', icon: 'i-lucide-coins', to: '/profit/allowance' },
  { label: '粗利', icon: 'i-lucide-trending-up', to: '/profit/margin' },
  { label: '一番星ヘルスチェック', icon: 'i-lucide-heart-pulse', to: '/ichiban-health' },
  { label: '一番星×デジタコ突合', icon: 'i-lucide-scale', to: '/ichiban-check' },
  { label: '給与DB取得', icon: 'i-lucide-database', to: '/kyuyo-fetch' },
  { label: 'リモートアプリ', icon: 'i-lucide-monitor', to: '/remote-app' },
  { label: '給油', icon: 'i-lucide-fuel', to: '/fuel/intank' },
  { label: 'ETC カード登録', icon: 'i-lucide-credit-card', to: '/etc-cards' },
  // 訴訟用の準備ページ (Refs #1133)。role で出し分けない (ユーザー指示)。
  { label: '訴訟準備', icon: 'i-lucide-scale', to: '/litigation' },
]
</script>

<template>
  <div class="flex min-h-screen">
    <!-- Sidebar -->
    <aside class="w-60 border-r border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 flex flex-col sticky top-0 h-screen">
      <div class="p-4 border-b border-gray-200 dark:border-gray-800">
        <h1 class="text-lg font-bold">デジタコ管理</h1>
      </div>

      <!-- メニューが画面高を超えたらここだけスクロールする (Refs #681)。
           **`min-h-0` が要る** — flex の子は `min-height: auto` が既定で、`flex-1` だけ
           では内容より縮まない。縮まないと nav が `h-screen` を突き抜け、下の
           AuthToolbar (Apps / Settings / Logout) が画面外へ押し出される。
           `overflow-y-auto` だけを足しても同じ理由で効かない。 -->
      <nav class="flex-1 min-h-0 overflow-y-auto p-2">
        <NuxtLink
          v-for="item in navigation"
          :key="item.to"
          :to="item.to"
          class="flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors"
          :class="route.path.startsWith(item.to)
            ? 'bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-medium'
            : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800'"
        >
          <UIcon :name="item.icon" class="size-5" />
          {{ item.label }}
        </NuxtLink>
      </nav>

      <!-- Auth toolbar (Apps / Settings / Logout / user info) -->
      <div class="p-2 border-t border-gray-200 dark:border-gray-800">
        <AuthToolbar
          class="flex flex-col items-stretch text-left [&>*]:w-full [&>*]:justify-start [&>*]:text-left [&>*]:px-3 [&>*]:py-1.5 [&>*]:text-sm [&>*]:rounded-md [&>button]:hover:bg-gray-100 [&>button]:dark:hover:bg-gray-700"
          :show-copy-url="false"
          :show-qr="false"
          show-org-slug
        />
        <p class="px-3 pt-1 text-xs text-gray-400 dark:text-gray-500" data-testid="app-version">
          ver {{ appVersion }}
        </p>
      </div>
    </aside>

    <!-- Main content -->
    <main class="flex-1 p-6 bg-gray-50 dark:bg-gray-950 overflow-auto">
      <slot />
    </main>
  </div>
</template>
