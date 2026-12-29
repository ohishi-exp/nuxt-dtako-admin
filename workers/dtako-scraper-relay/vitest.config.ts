import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// DO worker は親 (nuxt-dtako-admin) の vitest config に吸われないようローカル
// config を持つ (nuxt-items/workers/items-sync と同型)。auth-decision.ts は
// pure (cloudflare 非依存) なので素の node 環境でテストできる。
export default defineConfig({
  // `cloudflare:email` (取り込み失敗メールの EmailMessage、Refs #1206) は Workers
  // ランタイムでしか解決できない。DO を読み込む全テストで vi.mock するより、引数を
  // 持つだけの stub に 1 か所で差し替える (`cloudflare:workers` は各テストが vi.mock)。
  resolve: {
    alias: {
      'cloudflare:email': fileURLToPath(new URL('./test/stubs/cloudflare-email.ts', import.meta.url)),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // 認可判定・theearth-np HTTP クライアント・alc-internal-proxy アップロードの
      // pure ロジックだけ 100% gate。dtako-scraper-relay-do.ts / index.ts は
      // cloudflare:workers / DurableObject / WebSocket runtime 依存で node vitest
      // からは計測不可 (要 @cloudflare/vitest-pool-workers) のため対象外。
      //
      // ★ これは allowlist。src/ に pure ロジックのファイルを足したら、ここにも
      // 足すこと。足し忘れても CI は緑のまま通る (母数に載らないので「カバレッジが
      // 動かない」だけに見える。実害 #957 / 気づきにくさの実例 #954)。
      include: [
        'src/auth-decision.ts',
        'src/return-watch.ts',
        'src/net780-analysis.ts',
        'src/net780-watch.ts',
        'src/net780-review.ts',
        'src/net780-edits.ts',
        'src/net780-remember.ts',
        'src/net780-limits.ts',
        'src/net780-roads.ts',
        'src/depot-distance.ts',
        'src/return-eta.ts',
        'src/jp-holiday.ts',
        'src/gsi-geocode.ts',
        'src/theearth-client.ts',
        'src/alc-internal-upload.ts',
        'src/theearth-venus-client.ts',
        'src/etc-meisai-client.ts',
        'src/etc-card-register.ts',
        'src/license-expiry-mail.ts',
        'src/etc-card-register-run.ts',
        'src/zip-entry.ts',
        'src/cron.ts',
        'src/ichiban-makecsv.ts',
        'src/theearth-report-client.ts',
        'src/theearth-restraint-client.ts',
        'src/theearth-net780-client.ts',
        'src/theearth-driver-master-client.ts',
        'src/theearth-vehicle-master-client.ts',
        'src/ichiban-retire-dates.ts',
        'src/restraint-wage.ts',
        'src/restraint-viewer-auth.ts',
        'src/restraint-queue.ts',
        'src/upstream-memo.ts',
        'src/theearth-session.ts',
        'src/promise-queue.ts',
        'src/alc-tenant-rpc.ts',
        'src/vehicle-health-report.ts',
        'src/scrape-dispatch.ts',
        'src/scrape-history-record.ts',
        'src/scrape-queue.ts',
        'src/employee-master.ts',
        'src/work-schedule.ts',
        'src/timecard-summary.ts',
        'src/min-wage-import.ts',
        'src/branch-prefecture.ts',
        'src/restraint-d1.ts',
        'src/restraint-push.ts',
        'src/restraint-wage-source.ts',
        'src/timecard-compare.ts',
        'src/phase-timing.ts',
        'src/upstream-cache.ts',
        'src/http-etag.ts',
        'src/kintai-relay.ts',
        'src/operation-zip.ts',
        'src/dtako-reimport.ts',
        'src/dtako-alc-upload.ts',
        'src/theearth-recalculate.ts',
        'src/kintai-diff.ts',
        'src/gcp-day-summaries.ts',
        'src/dtako-day-events-lookup.ts',
        'src/dtako-day-operations-list.ts',
        'src/onprem-month-operations.ts',
        'src/theearth-login-session.ts',
        'src/scrape-error-artifact.ts',
        'src/scrape-error-reader.ts',
        'src/cron-batch.ts',
        'src/net780-archive.ts',
        'src/lineworks-notify.ts',
        'src/netprint-client.ts',
        'src/daily-report-preview.ts',
        'src/print-docs.ts',
        'src/alc-upload-recent.ts',
        'src/netprint-cron.ts',
        'src/kosoku-daily.ts',
        'src/scrape-alert.ts',
        'src/driver0-alert.ts',
        'src/scrape-alert-email.ts',
        'src/driver-master-run.ts',
        'src/dvr-ingest.ts',
        'src/vehicle-state-ingest.ts',
        'src/vehicle-log-backfill.ts',
        'src/litigation-case.ts',
        'src/litigation-check.ts',
        'src/litigation-output.ts',
        'src/net780-spd.ts',
        'src/rest-start-sync.ts',
        'src/min-wage-annual-report.ts',
      ],
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100,
      },
    },
  },
})
