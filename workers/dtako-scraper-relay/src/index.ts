// nuxt-dtako-admin-scraper-relay — DtakoScraperRelayDO 専用 worker。
// app (nuxt-dtako-admin) から **service binding** 経由で /ws/scraper と
// /scraper-zip/* が転送されてくる。default fetch が DO instance に routing する
// (DO binding はこの worker 内部、migration もこの worker が持つ)。app 側は DO
// binding / migration を持たず no-traffic release を維持する (Refs error
// 10211/10061、nuxt-items/items-sync と同型)。
export { DtakoScraperRelayDO } from "./dtako-scraper-relay-do";
import { scrapeAlertEmailDeps } from "./dtako-scraper-relay-do";
import {
  ALERT_REASON_CRON_THREW,
  buildDtakoCronAlertBody,
  buildScrapeAlertSubject,
  buildIchibanMakecsvEmail,
  dtakoCronAlertReason,
  sendScrapeAlertEmail,
} from "./scrape-alert-email";
import { extractBearerToken, resolveTheearthRouting } from "./theearth-session";
import {
  buildDeps,
  checkKyuyoAccess,
  judgeKintaiGate,
  judgeYTimeShiftsRequest,
  kintaiCompSet,
  kintaiRelayFailStatus,
  kintaiWorkerScope,
  type KintaiRelayDeps,
  type KyuyoAuthorizer,
  readKintaiWriteToken,
  relayKintaiDaySummaries,
  relayKintaiRecalc,
  relayKintaiShiftOverlaps,
  relayKintaiAlcEvents,
  relayKintaiWindow,
  relayKintaiYTimeShifts,
  tenantForCompId,
} from "./kintai-relay";
import {
  asWritableConfigKv,
  DTAKO_CRON,
  ICHIBAN_MAKECSV_CRON,
  dispatchNetprintTargets,
  NETPRINT_TARGETS_KV_KEY,
  dispatchCompIdTargets,
  dispatchVehicleHealth,
  dispatchEtcAccounts,
  parseDtakoAccounts,
  parseEtcAccounts,
  parseDvrTargets,
  parseVehicleStateTargets,
  type CompIdTarget,
  type CronRunResult,
  resolveDtakoAccountsRaw,
  resolveDvrTargetsRaw,
  resolveNetprintTargetsRaw,
  resolveSecretBinding,
  resolveVehicleStateTargetsRaw,
  runScheduledCron,
  yesterdayJst,
} from "./cron";
import {
  parseNetprintTargets,
  planNetprintRun,
  validateNetprintTargetsPayload,
} from "./netprint-cron";
import {
  countSplitFailed,
  DEFAULT_HISTORY_LIMIT,
  dispatchScrapeDates,
  fetchScrapeHistory,
  fetchUnsplit,
  isValidDate,
  MAX_SCRAPE_DATES,
  planScrapeDispatch,
} from "./scrape-dispatch";
import {
  requireAlcTenantForwarder,
  type AlcTenantDataForwarder,
} from "./alc-tenant-rpc";
import { VIEWER_COMPS_PATH, viewerCompIdsForTenant } from "./restraint-viewer-auth";
import { parseReadDate } from "./alc-upload-recent";
import { parseVehicleNo } from "./vehicle-log-backfill";
import { respondAnnualReport } from "./min-wage-annual-report";
import { renderPdf } from "./pdf-render";
import {
  CARD_REGISTER_NO_CORPORATE_MESSAGE,
  CARD_REGISTER_OFF_MESSAGE,
  CARD_REGISTER_UNCONFIRMED_MESSAGE,
  resolveCardRegisterMode,
  fetchEtcAccountRecord,
  maskUserId,
  pickFromStates,
  readEtcAccountStates,
} from "./etc-card-register";
import { findRescanTarget, type CardRegisterDb } from "./etc-card-register-run";
import {
  driverMasterOverallStatus,
  runDriverMasterForComps,
} from "./driver-master-run";

export interface RelayWorkerEnv {
  RELAY: DurableObjectNamespace;
  SCRAPER_MODE?: string;
  DTAKO_ACCOUNTS?: unknown;
  /** relay の設定 KV (`dtako-relay-config`)。`dtako_accounts` が DTAKO_ACCOUNTS の正、
   * `netprint_targets` が NETPRINT_TARGETS の正 — dashboard の plain 変数は deploy で
   * 消える (Refs #367)。 */
  DTAKO_CONFIG_KV?: unknown;
  ETC_ACCOUNTS?: unknown;
  /** `"off"` なら ETC カード追加登録の手動口を 503 にする (staging / preview、Refs #1287)。
   * 解釈は `resolveCardRegisterMode`。 */
  ETC_CARD_REGISTER_MODE?: string;
  /** auth-worker への service binding (勤怠では使わない)。 */
  AUTH_WORKER?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  /** 勤怠 Worker (`ichibanboshi-kintai`) への Service Binding。本番 (top-level) にだけある。
   * 勤怠の読み書きはここだけへ送る (`buildDeps`、Refs ohishi-exp/rust-ichibanboshi#322)。 */
  KINTAI?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  /** auth-worker の RPC entrypoint (`InternalEntrypoint`)。**名前付きメソッドは
   * service binding からしか呼べない**ので、履歴の読み書きに credential が要らない
   * (Refs #950 / ippoan/auth-worker#483)。 */
  AUTH_WORKER_RPC?: AlcTenantDataForwarder;
  /** consumer worker proof (`X-Alc-Proxy-Secret`)。未設定なら打刻の中継は 503。 */
  INTERNAL_SHARED_SECRET?: unknown;
  /** 勤怠 Worker の書き込みの口の token (`X-Kintai-Write-Token`)。 */
  KINTAI_WRITE_TOKEN?: unknown;
  /** 打刻を運ぶ対象の会社。tenant は KV の `dtako_accounts` から引く。 */
  KINTAI_COMP_ID?: string;
  /** 勤怠の対象会社の集合 (カンマ区切り。`KINTAI_COMP_ID` は常に含む扱い)。`/kintai-relay/recalc`・
   * `day-summaries`・`shift-overlaps` の `comp_id` はこの集合の中からだけ選べる (`pickKintaiCompId`)。 */
  KINTAI_COMP_IDS?: string;
  /** auth-worker の origin。introspect の絶対 URL 組み立てにのみ使う。 */
  NUXT_PUBLIC_AUTH_WORKER_URL?: string;
  /** 運転日報 netprint cron の対象 (JSON 配列
   * `[{branch_cd, channel_id | recipient_id}, ...]`、Refs #874)。
   * **KV (`DTAKO_CONFIG_KV`) の `netprint_targets` が正で、この plain 変数は
   * fallback** — dashboard の plain 変数は deploy で消えるため (`dtako_accounts`
   * と同じ理由、Refs #367)。宛先はトークルーム (`channel_id`) か個人
   * (`recipient_id`) のどちらか一方 (#874-10)。KV も変数も未設定なら cron skip。 */
  NETPRINT_TARGETS?: unknown;
  /** DVR (ドラレコ映像) 取り込み cron の対象会社 (JSON 配列 `[{comp_id}, ...]`、
   * Refs #1094)。**KV (`DTAKO_CONFIG_KV`) の `dvr_targets` が正で、この plain 変数は
   * fallback** (`netprint_targets` と同じ理由)。KV も変数も未設定なら cron skip —
   * **`DTAKO_ACCOUNTS` 全件に倒さない**。 */
  DVR_TARGETS?: unknown;
  /** 車輌動態 (`dtako_logs`) 取り込み cron の対象会社 (JSON 配列 `[{comp_id}, ...]`、
   * Refs #1098)。**KV (`DTAKO_CONFIG_KV`) の `vehicle_state_targets` が正で、この
   * plain 変数は fallback** (`dvr_targets` と同じ理由)。KV も変数も未設定なら
   * cron skip — **`DTAKO_ACCOUNTS` 全件に倒さない**。 */
  VEHICLE_STATE_TARGETS?: unknown;
  /** auth-worker の `KyuyoAuthEntrypoint` (給与閲覧の認可)。MCP 用の年間レポートの口は `authorizeMcp` で聞く。 */
  AUTH_KYUYO?: KyuyoAuthorizer;
  /** 給与大臣 Worker (最低賃金 年間レポートの賞与・月例)。本番にだけある。 */
  ICHIBAN_KYUYO?: { fetch(request: Request): Promise<Response> };
  /** 一番星 Worker (乗務員マスタ同期が 社員ﾏｽﾀ.退職年月日 を取る。`GET /api/leave/employees`)。本番にだけある。 */
  ICHIBAN_DB?: { fetch(request: Request): Promise<Response> };
  /** Browser Rendering (年間レポートの HTML → PDF)。 */
  BROWSER?: Fetcher;
  /** 社員マスタ・会社対応表 (年間レポートの突合キー)。 */
  DTAKO_DB?: D1Database;
  /** 取り込み失敗のメール (Refs #1206)。日次 cron が job を積めなかったときに使う
   * (DO に入っていないので DO 側の通知は通らない)。本番にだけある。 */
  ALERT_EMAIL?: SendEmail;
}

/**
 * 日次 cron (`DTAKO_CRON`) が取り込みを**積めなかった**ことをメールで知らせる
 * (Refs #1206)。DO の外なので会社は特定できず、LINE WORKS も送らない。throw しない。
 */
async function alertDtakoCron(env: RelayWorkerEnv, now: Date, reason: string): Promise<void> {
  const date = yesterdayJst(now);
  await sendScrapeAlertEmail(
    scrapeAlertEmailDeps(env),
    buildScrapeAlertSubject(date, date),
    buildDtakoCronAlertBody(date, reason),
    { scheduled: DTAKO_CRON },
  );
}

/** 一番星突合の CSV 書き出し cron の結果メール (成功でも失敗でも送る)。throw しない。 */
async function mailIchibanMakecsv(env: RelayWorkerEnv, results: CronRunResult[], now: Date, threw = false): Promise<void> {
  const { subject, body } = buildIchibanMakecsvEmail(results, now, threw);
  await sendScrapeAlertEmail(scrapeAlertEmailDeps(env), subject, body, { scheduled: ICHIBAN_MAKECSV_CRON });
}

export default {
  async fetch(request: Request, env: RelayWorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    // 会社を選ぶ前の口なので theearth routing ヘッダが無い。状態を持たない読み取りなので
    // 固定キーの DO で受ける (認可の判定は DO の resolveViewerAccess が行う)。
    if (url.pathname === VIEWER_COMPS_PATH) {
      return env.RELAY.get(env.RELAY.idFromName("viewer-comps")).fetch(request);
    }

    if (
      url.pathname.startsWith("/dvr-api/")
      || url.pathname.startsWith("/daily-report-api/")
      || url.pathname.startsWith("/restraint-api/")
      || url.pathname.startsWith("/net780-api/")
    ) {
      // DVR viewer (Refs #90)・日報編集 (Refs #169)・拘束時間管理表 CSV 取得
      // (Refs #241)・NET780 検索/一括ダウンロード (Refs #302) の theearth API。theearth
      // アカウント単位 (`theearth-{comp}:{userB64}`) で DO を引くことで、同一
      // アカウントのセッションを両ページ共有の 1 instance に集約する (theearth は
      // 同一アカウント複数セッションを許さないため、経路ごとに分けるとログインの
      // たびに他方が kick される、Refs #233)。password はヘッダに載らない (login
      // の JSON body のみ) — routing に使うのは comp_id とユーザー名だけ。
      const routing = resolveTheearthRouting(request.headers);
      if (!routing) {
        return new Response(
          "Bad Request: missing/invalid X-Theearth-Comp-Id / X-Theearth-User-B64",
          { status: 400 },
        );
      }
      const id = env.RELAY.idFromName(routing.doKey);
      return env.RELAY.get(id).fetch(request);
    }

    if (url.pathname === "/kintai-relay/run" && request.method === "POST") {
      // 打刻をオンプレ → GCP へ 1 ページぶん運ぶ (Refs ohishi-exp/rust-ichibanboshi#205 の 04b)。
      // DO に載せない — 状態を持たず、直列化も要らない (オンプレ側がページで区切る)。
      return handleKintaiRelay(request, env);
    }

    if (url.pathname === "/kintai-relay/recalc" && request.method === "POST") {
      // 全量再計算を GCP 側で 1 ページぶん進める (Refs ohishi-exp/rust-ichibanboshi#205 の 10)。
      // 打刻を運ぶ経路ではない — deploy / TOML 変更で stale になった乗務員を畳み直すだけ
      return handleKintaiRecalc(request, env);
    }

    if (url.pathname === "/kintai-relay/scrape" && request.method === "POST") {
      // 読取日を名指しで取り直す (Refs ohishi-exp/rust-ichibanboshi#205 の 42)。
      // **本番にデータを書く経路** — 受理しか返さない (結果は下の history で見る)
      return handleScrapeDispatch(request, env);
    }

    if (url.pathname === "/kintai-relay/scrape-history" && request.method === "GET") {
      // 取り直しの結果 (Refs #205 の 42)。**GET だけ。** 配布とは別の口にして、
      // 「起動した」を「終わった」と読み違えられないようにする
      return handleScrapeHistory(request, env);
    }

    if (url.pathname === "/kintai-relay/scrape-progress" && request.method === "GET") {
      // `/cron/dtako` (無人実行) の進捗 — 「まだ走っている/終わった/落ちた」を
      // 区別する (Refs #205-43)。scrape-history (alc 側、ブラウザ経路しか書かない)
      // とは別で、こちらは DO の scrapeQueue が持つ状態を直接見る。read-only
      return handleScrapeProgress(request, env);
    }

    if (url.pathname === "/kintai-relay/day-summaries" && request.method === "GET") {
      // 畳んだ結果を読む (Refs ohishi-exp/rust-ichibanboshi#205 の 23)。
      // **GET だけ。** 受け側に書き込みの口が無いので、こちらにも作らない
      return handleKintaiDaySummaries(request, env);
    }

    if (url.pathname === "/kintai-relay/alc-events" && request.method === "GET") {
      // fold が読む 1 人ぶんの alc の行と勤務 (診断、ohishi-exp/rust-ichibanboshi#400)。読むだけ
      return handleKintaiAlcEvents(request, env);
    }

    if (url.pathname === "/kintai-relay/shift-overlaps" && request.method === "GET") {
      // 同じ乗務員の勤務の時間帯の重なり (kintai.shifts の自己結合、Refs #1123)。
      // day-summaries と同じ関門・同じ読むだけの口 (GET だけ)
      return handleKintaiShiftOverlaps(request, env);
    }

    if (url.pathname === "/kintai-relay/y-time-shifts" && request.method === "POST") {
      // Y時間 の Excel の入力にする勤務 (始業・終業・実働でない区間) を、勤怠から読んで束ねる
      // (Refs #1133)。読むだけ。関門は day-summaries と同じ
      return handleKintaiYTimeShifts(request, env);
    }

    if (url.pathname === "/kintai-relay/min-wage-annual-report" && request.method === "GET") {
      // 最低賃金 年間レポートの PDF を kyuyo-mcp へ (#p414)。画面の `/restraint-api/min-wage-annual-report`
      // と同じ組み立て (`respondAnnualReport`)。secret に加えて呼び手の binding_jwt を auth-worker に聞く
      return handleMinWageAnnualReportMcp(request, env);
    }

    if (url.pathname === "/kintai-relay/operation-zip" && request.method === "POST") {
      // 運行 1 件ぶんの csvdata.zip を自前ログインで取る (Refs
      // ohishi-exp/rust-ichibanboshi#274, #205 の 59)。**同期。** 取り込みはしない
      // read-only な操作なので、scrape dispatch (202 非同期) とは別の型にする
      return handleOperationZip(request, env);
    }

    if (url.pathname === "/kintai-relay/etc-confirm" && request.method === "POST") {
      // ETC カード追加登録の確認段の再実行 (Refs #1287)。読取日の zip を取り直して確認段だけを流す
      // (alc への取り込みはしない)。D1 の run_date を書く書き込みの口 — 書き込み権限の関門は
      // kyuyo-mcp 側 (`mcp.write`)。ここは他の /kintai-relay/* と同じ secret 検証と comp_id の解決だけ
      return handleEtcConfirm(request, env);
    }

    // 「専用・高速ボタンの確認」の一覧・編集の差・印 (kyuyo-mcp の get_way_buttons / get_way_button_edits /
    // set_way_button_mark / get_way_button_roads_to_merge /
    // approve_way_button_roads)。印は D1 を書くので、書き込み権限の関門は kyuyo-mcp 側 (`mcp.write`)
    const ways = /^\/kintai-relay\/net780-ways(\/edits|\/review|\/to-merge|\/approve)?$/.exec(url.pathname);
    if (ways && request.method === "POST") {
      return forwardReadOnlyToRelayDo(request, env, `/cron/net780-ways${ways[1] ?? ""}`);
    }

    if (url.pathname === "/kintai-relay/scrape-errors" && request.method === "POST") {
      // スクレイプ失敗の原本 (`{DTAKO_SCRAPE_R2_PREFIX}-errors/`) の一覧 (Refs #1052)。
      // **読むだけ** — `/kintai-relay/operation-zip` と同じ read-only 診断の型
      // (認証・comp_id フォールバック・body 素通しまで同じ)。put / delete は無い
      return handleScrapeErrors(request, env);
    }

    if (url.pathname === "/kintai-relay/scrape-error-object" && request.method === "POST") {
      // 同上の 1 件取得 (Refs #1052)。一覧と口を分けるのは、`key` の有無で挙動が
      // 変わる 1 本の口にすると「一覧のつもりで全文を取る」が作れるため。**読むだけ**
      return handleScrapeErrorObject(request, env);
    }

    if (url.pathname === "/kintai-relay/dtako-reimport" && request.method === "POST") {
      // ① zip 取得 (自前ログイン) → ② 勤怠 Worker の autoload push を 1 tool で完結させる
      // (Refs ohishi-exp/rust-ichibanboshi#280, #205 の 67)。**同期。** 取り込みまで
      // 行う書き込み経路なので `/kintai-relay/operation-zip` (read-only) とは別の口
      return handleDtakoReimport(request, env);
    }

    if (url.pathname === "/kintai-relay/dtako-alc-upload" && request.method === "POST") {
      // ① zip 取得 (自前ログイン) → ② alc `/api/upload` 投入を運行1件で完結させる
      // (Refs #633-7)。**同期。** `/kintai-relay/dtako-reimport` (勤怠 Worker の autoload
      // 向け) と対になる書き込み経路 — 投入先が alc なので unko_no は不要
      return handleDtakoAlcUpload(request, env);
    }

    if (url.pathname === "/kintai-relay/dtako-alc-upload-driver" && request.method === "POST") {
      // 乗務員 1 名 × 期間を 1 つの zip で alc へ取り込み直す。**同期。**
      // `/kintai-relay/dtako-alc-upload` (運行 1 件) の期間版で、theearth 側の
      // 乗務員絞込を使うので他の乗務員の運行を巻き込まない
      return handleDtakoAlcUploadDriver(request, env);
    }

    if (url.pathname === "/kintai-relay/net780-archive" && request.method === "POST") {
      // 運行NO の一覧ぶんの NET780 生データを自前ログインで 検索→ダウンロード→
      // R2/D1 アーカイブする (Refs #760 の 26)。**同期。** 書き込みは自前の
      // アーカイブだけ (theearth は読むだけ) なので `/kintai-relay/operation-zip`
      // と同じ型 — 粗利タブの一括取得ボタン (#760-27) が叩く
      return handleNet780Archive(request, env);
    }

    if (url.pathname === "/kintai-relay/restraint-sync" && request.method === "POST") {
      // 拘束サマリの写し (R2 kintai/ prefix) を無人で押し直す (Refs #606-6)。
      // 画面の「取り込み」ボタン (POST /restraint-api/kintai/fetch) と同じ処理を
      // DO 内部 (/cron/restraint-sync) へ転送するだけ — auth-worker JWT / theearth
      // セッション前提の /restraint-api/* とは別の、機械呼び出し用の名前空間
      return handleRestraintSync(request, env);
    }

    if (url.pathname === "/kintai-relay/restraint-resummarize" && request.method === "POST") {
      // theearth の拘束サマリを R2 の生 CSV から作り直す (theearth には触らない) 口を
      // 機械から叩く (Refs ohishi-exp/rust-ichibanboshi#322)。画面の
      // POST /restraint-api/archive/resummarize と同じ処理を DO 内部
      // (/cron/restraint-resummarize) へ転送するだけ — restraint-sync と同じ型
      return handleRestraintResummarize(request, env);
    }

    if (url.pathname === "/kintai-relay/theearth-restraint-run" && request.method === "POST") {
      // theearth の拘束時間管理表を DTAKO_ACCOUNTS の資格情報で 1 か月ぶん取り込む
      // (画面「拘束CSV取得」の無人版)。DO 内部 (/cron/theearth-restraint) へ転送するだけ
      return handleTheearthRestraintRun(request, env);
    }

    if (url.pathname === "/kintai-relay/rest-start-sync" && request.method === "POST") {
      // 休息の開始の補正 (管理表と 1 分ずれた勤務だけ NET780 の速度データを読む)。DO の /cron/rest-start-sync へ転送する
      return handleKintaiRestStartSync(request, env);
    }
    if (url.pathname === "/kintai-relay/theearth-restraint-calc" && request.method === "POST") {
      // 上の取り込みの前に theearth (F-ERS2012) で拘束時間を集計し直す。DO 内部
      // (/cron/theearth-restraint-calc) へ転送するだけ
      return handleTheearthRestraintCalc(request, env);
    }

    if (url.pathname === "/kintai-relay/driver-master-run" && request.method === "POST") {
      // theearth 乗務員マスタ → alc employees の同期を、cron (JST 7/12/15/17/19 時)
      // を待たずに 1 回走らせる (Refs ippoan/alc-app-s3#125)。cron 経路と同じ DO
      // route (/cron/driver-master) へ転送する — 実機確認が「cron でだけ通る道」に
      // ならないようにするため (netprint-run と同じ流儀)
      return handleDriverMasterRun(request, env);
    }

    if (url.pathname === "/kintai-relay/dtako-alc-upload-recent" && request.method === "POST") {
      // 読取日 1 日ぶんの運行を今すぐ alc へ取り込む (点呼簿の「運行を取り込む」、Refs ippoan/alc-app#1214)。
      // テナントの各 comp の DO (/cron/dtako/alc-upload-recent) に積んで即 202
      return handleDtakoAlcUploadRecent(request, env);
    }
    if (url.pathname === "/kintai-relay/dtako-alc-upload-recent-status" && request.method === "GET") {
      // 上の口の直近 1 回の結末を comp ごとに読む (読むだけ)
      return handleDtakoAlcUploadRecentStatus(request, env);
    }
    if (url.pathname === "/kintai-relay/vehicle-log-backfill" && request.method === "POST") {
      // 1 台の 1 日分の動態を履歴から取り直し dtako_logs に無い時刻だけ足す (点呼簿、Refs ippoan/alc-app#1214)。
      // テナントの各 comp の DO (/cron/vehicle-log-backfill) に積んで即 202
      return handleVehicleLogBackfill(request, env);
    }
    if (url.pathname === "/kintai-relay/vehicle-log-backfill-status" && request.method === "GET") {
      // 上の口の直近 1 回の結末を comp ごとに読む (読むだけ)
      return handleVehicleLogBackfillStatus(request, env);
    }

    if (url.pathname === "/kintai-relay/driver-master-status" && request.method === "POST") {
      // 乗務員マスタ同期の**直近 1 回の結末**を comp ごとに読む (Refs
      // ippoan/alc-app-s3#125)。cron が成功したかを後から確かめる唯一の口
      return handleDriverMasterStatus(request, env);
    }

    if (url.pathname === "/kintai-relay/dvr-status" && request.method === "POST") {
      // DVR 取り込み cron (10 分おき) の**直近 1 回の結末**を comp ごとに読む
      // (Refs #1094)。無音故障 (last_success_at が進まない) に気づくための口
      return handleDvrStatus(request, env);
    }

    if (url.pathname === "/kintai-relay/vehicle-state-run" && request.method === "POST") {
      // 車輌動態 (dtako_logs) の取得を、cron (10 分おき) を待たずに 1 回走らせる
      // (Refs #1098)。cron 経路と**同じ DO route (/cron/vehicle-state) へ同じ関数で**
      // 転送する — 実機確認が「cron でだけ通る道」にならないようにするため
      // (driver-master-run / netprint-run と同じ流儀)
      return handleVehicleStateRun(request, env);
    }

    if (url.pathname === "/kintai-relay/license-expiry" && request.method === "POST") {
      // 免許証の有効期限 (期限切れ・1 か月以内) の一覧。既定は直近の同期の一覧を返すだけ、`send: true` で
      // 乗務員マスタ同期を 1 回走らせて毎朝 7 時と同じ 1 通を今すぐ送る (MCP の run_license_expiry_mail)
      return handleLicenseExpiry(request, env);
    }

    if (url.pathname === "/kintai-relay/vehicle-health-report" && request.method === "POST") {
      // 週 1 の車両点検メール (通信 2 か月以上なし かつ 車検切れ) を今すぐ組む。既定は一覧を
      // 返すだけ、`send: true` で今すぐメールも送る (MCP の run_vehicle_health_report)。
      // cron と同じ dispatchVehicleHealth → DO /cron/vehicle-health を通る
      return handleVehicleHealthReport(request, env);
    }

    if (url.pathname === "/kintai-relay/vehicle-state-status" && request.method === "POST") {
      // 車輌動態 (dtako_logs) 取り込み cron (10 分おき) の**直近 1 回の結末**を comp ごと
      // に読む (Refs #1098)。dvr-status と同じく無音故障 (last_success_at が進まない)
      // に気づくための口 — **この cron はまさにその故障で起票された**ので、対になる
      // 読み口を欠かさない
      return handleVehicleStateStatus(request, env);
    }

    if (url.pathname === "/kintai-relay/print-docs-status" && request.method === "POST") {
      // 読取済み運行の印刷用 PDF (日報・ETC 明細) を alc へ送る 10 分 tick の**直近 1 回の結末**
      // (拾った運行数・送れた数・失敗) を comp ごとに読む (Refs ippoan/alc-app#1191)。
      return handlePrintDocsStatus(request, env);
    }

    if (url.pathname === "/kintai-relay/netprint-targets" && request.method === "GET") {
      // 日報 netprint の通知先設定 (KV `netprint_targets`) を読む (Refs #874 の 12)。
      // 画面 (`/scraper` の「日報netprint」タブ) が編集するための口
      return handleNetprintTargetsGet(request, env);
    }

    if (url.pathname === "/kintai-relay/netprint-targets" && request.method === "PUT") {
      // 同上の保存。**全体置き換え** — 差分更新にすると「消したはずの営業所が
      // 残る」が作れるため
      return handleNetprintTargetsPut(request, env);
    }

    if (url.pathname === "/kintai-relay/netprint-run" && request.method === "POST") {
      // 運転日報 netprint 登録 + LINE WORKS 通知を、cron (JST 6:30) を待たずに
      // 1 回走らせる (Refs #874)。cron 経路と同じ DO route (/cron/netprint) へ
      // 転送する — 実機確認が「cron でだけ通る道」にならないようにするため
      return handleNetprintRun(request, env);
    }

    if (url.pathname === "/kintai-relay/etc-run" && request.method === "POST") {
      // ETC 明細 CSV の取得を、cron (JST 6,7,8,9 時) を待たずに 1 回走らせる
      // (Refs #1111)。cron 経路と**同じ関数 (`dispatchEtcAccounts`) で同じ DO route
      // (`/cron/etc`) へ**転送する — 実機確認が「cron でだけ通る道」にならないように
      // するため (vehicle-state-run / driver-master-run / netprint-run と同じ流儀)。
      // 呼ぶのは `workers/etc-csv-web` の `POST /run` から service binding 越し
      return handleEtcRun(request, env);
    }

    if (url.pathname === "/etc-card/register" && request.method === "POST") {
      // ETC カード追加登録の「今すぐ登録」(Refs #1287)。front の画面から service binding 越し
      return handleEtcCardRegister(request, env);
    }

    if (url.pathname === "/etc-card/accounts" && request.method === "GET") {
      // ETC アカウントの記録 (種別・ログイン後パス・機能コード・最後の取得) と登録の担当 (Refs #1287)。
      // front の画面と kyuyo-mcp の get_etc_accounts から service binding 越し
      return handleEtcCardAccounts(request, env);
    }

    if (url.pathname === "/etc-card/rescan" && request.method === "POST") {
      // ETC カードの「走行日を探し直す」(Refs #1287)。front の画面から service binding 越し
      return handleEtcCardRescan(request, env);
    }

    if (url.pathname === "/ws/scraper") {
      // SCRAPER_MODE=http (Refs ohishi-exp/dtako-scraper#22) は comp_id 単位で
      // DO を分けることで同一企業への並列リクエストを自然に直列化する。comp_id が
      // 無い呼び出し (全企業一括トリガー) は従来どおり session 単位で振り分け、
      // vpc-relay 経路 (VPS の dtako-scraper が複数企業を直列処理する) に委ねる。
      // kind=etc (管理タブの ETC 手動実行、Refs #134) は user_id 単位で cron と
      // 同じ DO キー (`etc-{user_id}`) に振り分ける。kind=etc-all (ETC_ACCOUNTS
      // 全件一括実行、user_id 手入力の廃止) は固定キーのディスパッチャ DO に
      // 振り分け、アカウント一覧の解決・fan-out はその DO 自身が行う。
      const kind = url.searchParams.get("kind");
      const key =
        kind === "etc"
          ? (() => {
              const userId = url.searchParams.get("user_id");
              return userId ? `etc-${userId}` : null;
            })()
          : kind === "etc-all"
            ? "etc-admin-all"
            : (() => {
                const compId = url.searchParams.get("comp_id");
                const session = url.searchParams.get("session");
                return compId ? `scraper-comp-${compId}` : session ? `scraper-session-${session}` : null;
              })();
      if (!key) {
        return new Response("Bad Request: missing comp_id/user_id or session", { status: 400 });
      }
      const id = env.RELAY.idFromName(key);
      return env.RELAY.get(id).fetch(request);
    }

    if (url.pathname.startsWith("/scraper-zip/")) {
      // /scraper-zip/{compId}/{requestId} — SCRAPER_MODE=http が生成した1回限りの
      // zip ダウンロード URL。zip を保持している DO (= 同じ comp_id) に転送する。
      const compId = url.pathname.split("/").filter(Boolean)[1];
      if (!compId) return new Response("Bad Request: missing comp_id", { status: 400 });
      const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
      return env.RELAY.get(id).fetch(request);
    }

    return new Response("nuxt-dtako-admin-scraper-relay: durable object worker", {
      status: 404,
    });
  },

  /**
   * Cron Triggers (wrangler.toml `[triggers]`) — VPS / GCE cron の Worker 移行
   * (Refs ohishi-exp/dtako-scraper#22 / ohishi-exp/browser-render-rust#14)。
   *
   * - dtako 日次 (`0 16 * * *` UTC = 01:00 JST): DTAKO_ACCOUNTS の各社について
   *   comp_id 単位 DO の `/cron/dtako` を叩く (SCRAPER_MODE=http の時のみ)。
   * - ETC (`0 21,22,23,0 * * *` UTC = JST 6,7,8,9 時): ETC_ACCOUNTS の各
   *   アカウントについて `etc-{user_id}` DO の `/cron/etc` を叩く。
   *
   * DO 側は job を受理して即 202 を返す (実処理は DO 内で直列化して走り、
   * 結果は DO の console log = Workers Observability に出る)。
   */
  async scheduled(
    controller: ScheduledController,
    env: RelayWorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const now = new Date();
        try {
          const results = await runScheduledCron(
            controller.cron,
            {
              scraperMode: env.SCRAPER_MODE,
              dtakoAccountsRaw: await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS),
              etcAccountsRaw: await resolveSecretBinding(env.ETC_ACCOUNTS),
              // KV 読み取りの例外は握らない (`resolveKvConfigRaw` の方針)。伝播させて
              // cron の実行ごと失敗させる — 宛先が確定できないまま古い plain 変数で
              // 日報を送るより、送らずに Observability に出す方を選ぶ。
              netprintTargetsRaw: await resolveNetprintTargetsRaw(
                env.DTAKO_CONFIG_KV,
                env.NETPRINT_TARGETS,
              ),
              kintaiCompId: env.KINTAI_COMP_ID,
              // DVR 取り込みの対象会社 (KV `dvr_targets` が正)。**未設定なら skip** —
              // DTAKO_ACCOUNTS 全件に倒さない (Refs #1094 の設計注意 7)。
              dvrTargetsRaw: await resolveDvrTargetsRaw(env.DTAKO_CONFIG_KV, env.DVR_TARGETS),
              // 車輌動態 (dtako_logs) 取り込みの対象会社 (KV `vehicle_state_targets` が正)。
              // **DVR とは独立に評価する** — 片方の設定漏れがもう片方を止めない (Refs #1098)。
              vehicleStateTargetsRaw: await resolveVehicleStateTargetsRaw(
                env.DTAKO_CONFIG_KV,
                env.VEHICLE_STATE_TARGETS,
              ),
            },
            async (doKey, path, body) => {
              const id = env.RELAY.idFromName(doKey);
              const res = await env.RELAY.get(id).fetch(`https://relay.internal${path}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
              });
              return { ok: res.ok, status: res.status, text: await res.text() };
            },
            now,
          );
          for (const r of results) {
            const line = JSON.stringify({ scheduled: controller.cron, ...r });
            if (r.ok) console.log(line);
            else console.error(line);
          }
          // 会社ぶんの dispatch が落ちた / DTAKO_ACCOUNTS が空で積まなかった (Refs #1206)。
          if (controller.cron === DTAKO_CRON) {
            const reason = dtakoCronAlertReason(results);
            if (reason) await alertDtakoCron(env, now, reason);
          }
          // 一番星突合の CSV 書き出しは成否に関わらず毎回 1 通。
          if (controller.cron === ICHIBAN_MAKECSV_CRON) await mailIchibanMakecsv(env, results, now);
        } catch (err) {
          if (controller.cron === ICHIBAN_MAKECSV_CRON) await mailIchibanMakecsv(env, [], now, true);
          // dispatch の前 (KV の読み取り等) で落ちた。**握らずに投げ直す** — 従来どおり
          // cron の実行ごと失敗として Observability に出す。日次取り込みの回だけ人へ届ける。
          if (controller.cron === DTAKO_CRON) await alertDtakoCron(env, now, ALERT_REASON_CRON_THREW);
          throw err;
        }
      })(),
    );
  },
};

/**
 * `/kintai-relay/run`・`/kintai-relay/recalc` の共通の関門 (Refs ohishi-exp/rust-ichibanboshi#322)。
 *
 * 宣言が欠けていれば **503 で fail-closed** — 「走ったが実は何も運んでいない」を
 * 作らない。窓も recalc も勤怠 Worker にしか送らない (`buildDeps`)。書き込みの token はここで 1 回だけ読む。
 *
 * 会社は呼び手が `depsFor` で決める。既定は `KINTAI_COMP_ID`。`comps` を立てると `KINTAI_COMP_IDS` の
 * 集合の会社にも開く (呼び手は [`pickKintaiCompId`] で集合の中から選んだ会社だけを渡す)。
 */
async function passKintaiWriteGate(
  request: Request,
  env: RelayWorkerEnv,
  logKey: string,
): Promise<{ compId: string; depsFor: (compId: string, comps?: boolean) => KintaiRelayDeps } | Response> {
  const compId = (env.KINTAI_COMP_ID ?? "").trim();
  const [proxySecret, writeToken] = await Promise.all([
    resolveSecretBinding(env.INTERNAL_SHARED_SECRET),
    readKintaiWriteToken(env, compId, (err) =>
      console.error(JSON.stringify({ [logKey]: "secret-error", error: err instanceof Error ? err.message : String(err) })),
    ),
  ]);
  if (!compId || !proxySecret || !env.KINTAI) {
    return kintaiGcpFail(503, "kintai-relay not configured");
  }

  // **呼び出し元の proof。** この口は app (worker/index.ts) が素通しするので外から
  // 到達しうる。書き込みを起動する機械経路なので、shared secret を
  // constant-time で検証する (`alc-internal-proxy` の consumer proof と同じ関門)。
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return kintaiGcpFail(401, "Unauthorized");

  // 書き先のテナントは会社から引いて `kintaiWorkerFor` が名乗る (呼び手に名乗らせない)
  const accounts = await loadDtakoAccounts(env);
  return {
    compId,
    depsFor: (target, comps = false) =>
      buildDeps({ kintai: env.KINTAI, compId: target, scope: kintaiWorkerScope(env, accounts, comps), writeToken }),
  };
}

/** `dtako_accounts` を parse して返す (未設定・JSON 不正は `null`)。会社のテナントの引き先。 */
async function loadDtakoAccounts(env: RelayWorkerEnv): Promise<unknown> {
  const raw = await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS);
  try {
    return JSON.parse(raw || "null");
  } catch {
    return null;
  }
}

/**
 * 機械用の口の `comp_id` (任意)。省略 (`undefined`・`null`・空文字) は `KINTAI_COMP_ID`。指定したときは
 * **`KINTAI_COMP_ID` / `KINTAI_COMP_IDS` の集合に入っている会社だけ** (入っていなければ `null` = 呼び手は 400)。
 * 呼び出し元が選べるのは集合の中の会社だけで、テナントは relay が会社から引く (名乗らせない)。
 */
function pickKintaiCompId(requested: unknown, env: Pick<RelayWorkerEnv, "KINTAI_COMP_ID" | "KINTAI_COMP_IDS">): string | null {
  if (requested === undefined || requested === null || requested === "") return (env.KINTAI_COMP_ID ?? "").trim();
  if (typeof requested !== "string") return null;
  const compId = requested.trim();
  return kintaiCompSet(env.KINTAI_COMP_ID, env.KINTAI_COMP_IDS).has(compId) ? compId : null;
}

/** [`pickKintaiCompId`] が `null` を返したときの 400 の文言。 */
const KINTAI_COMP_ID_NOT_ALLOWED = "comp_id は勤怠の対象会社 (KINTAI_COMP_ID / KINTAI_COMP_IDS) の中からだけ指定できます";

/**
 * `POST /kintai-relay/run` — 打刻を**窓ぶんまるごと** 1 回で運ぶ。
 *
 * body は `{month?, month_count?, apply?}`。`month` 省略で JST の当月、
 * `month_count` 省略で 2 か月 (当月 + 前月)。**呼び直しは要らない** —
 * 乗務員でも日でも刻まないので 1 回で運びきる。
 * **`apply` を付けない限り 1 行も書かない** (受け側に `dry_run` を立てて渡す)。
 *
 * 関門は [`passKintaiWriteGate`]。勤怠 Worker の binding・token が無ければ 503。
 */
async function handleKintaiRelay(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const gate = await passKintaiWriteGate(request, env, "kintai_relay");
  if (gate instanceof Response) return gate;

  let body: { month?: unknown; month_count?: unknown; apply?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return kintaiGcpFail(400, "body must be JSON");
  }

  try {
    const report = await relayKintaiWindow(gate.depsFor(gate.compId), {
      // month 省略 = JST の当月。窓は既定で当月 + 前月
      month: typeof body.month === "string" && body.month ? body.month : undefined,
      monthCount: typeof body.month_count === "number" ? body.month_count : undefined,
      apply: body.apply === true,
    });
    console.log(JSON.stringify({ kintai_relay: "ok", ...report }));
    return new Response(JSON.stringify(report), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ kintai_relay: "failed", message }));
    return kintaiGcpFail(kintaiRelayFailStatus(e), message);
  }
}

/**
 * `POST /kintai-relay/recalc` — 全量再計算を 1 ページぶん進める。
 *
 * body は `{month?, after_driver_cd?, max_drivers?, stale_only?, apply?, comp_id?}`。
 * `comp_id` は省略で `KINTAI_COMP_ID`、指定は勤怠の対象会社の集合の中からだけ ([`pickKintaiCompId`]、
 * 外なら 400)。fold は Supabase / alc だけを読み書きするので集合の会社でも回せる
 * (打刻を持たない会社は fold の入力が alc だけになる)。
 * `apply` を付けない限り GCP 側は `GET` (1 行も書かない preview) を叩く。
 * 応答 (`fold` / `stale` / `next_after_driver_cd`) はそのまま返す — 窓の中継と
 * 違い、続きの位置を呼び出し側が運ぶだけなのでこちらでは reshape しない。
 *
 * 関門は `/kintai-relay/run` と同じ ([`passKintaiWriteGate`])。
 */
async function handleKintaiRecalc(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const gate = await passKintaiWriteGate(request, env, "kintai_recalc");
  if (gate instanceof Response) return gate;

  let body: {
    month?: unknown;
    after_driver_cd?: unknown;
    max_drivers?: unknown;
    stale_only?: unknown;
    apply?: unknown;
    comp_id?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return kintaiGcpFail(400, "body must be JSON");
  }
  const compId = pickKintaiCompId(body.comp_id, env);
  if (compId === null) return kintaiGcpFail(400, KINTAI_COMP_ID_NOT_ALLOWED);

  try {
    const report = await relayKintaiRecalc(gate.depsFor(compId, true), {
      month: typeof body.month === "string" && body.month ? body.month : undefined,
      afterDriverCd: typeof body.after_driver_cd === "number" ? body.after_driver_cd : undefined,
      maxDrivers: typeof body.max_drivers === "number" ? body.max_drivers : undefined,
      staleOnly: body.stale_only === true,
      apply: body.apply === true,
    });
    console.log(JSON.stringify({ kintai_recalc: "ok", comp_id: compId }));
    return new Response(JSON.stringify(report), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ kintai_recalc: "failed", message }));
    return kintaiGcpFail(kintaiRelayFailStatus(e), message);
  }
}

/**
 * `GET /kintai-relay/day-summaries?month=YYYY-MM[&driver=CD][&comp_id=]` — 畳んだ結果を読む。
 *
 * **読むだけの口。** 受け側 (`src/routes/kintai_day_summaries.rs`) に `POST` は無く、
 * `recalc` の `apply` に当たるものも無い。ここを `POST` にしないのは、書ける口と
 * 見分けが付かなくなるため — この経路は method からして 1 行も書けない。
 *
 * 応答は**そのまま返す** (件数の要約も整形も挟まない)。用途はオンプレ基準 JSON との
 * 行単位の突合で、突合スクリプトがそのまま比較できることが目的。
 *
 * 認証・tenant 解決は `/kintai-relay/run` と同じ関門 (`X-Alc-Proxy-Secret` の
 * constant-time 検証 → KV `dtako_accounts` から会社のテナントを引く)。
 * `comp_id` (クエリ、任意) は省略で `KINTAI_COMP_ID`、指定は勤怠の対象会社の集合の中からだけ
 * ([`pickKintaiCompId`]、外なら 400)。テナントは `kintaiWorkerFor` が会社から引いて名乗る。
 */
async function handleKintaiDaySummaries(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  return handleKintaiGcpRead(request, env, "kintai_day_summaries", (deps, url) =>
    relayKintaiDaySummaries(deps, {
      month: url.searchParams.get("month") || undefined,
      driver: url.searchParams.get("driver") || undefined,
    }),
  );
}

/**
 * `GET /kintai-relay/alc-events?driver=CD&from=YYYY-MM-DD&to=YYYY-MM-DD[&comp_id=]` — 勤怠 Worker が fold で読む
 * 1 人ぶんの alc の行と、そこから組んだ勤務 (ohishi-exp/rust-ichibanboshi#400)。関門・応答・`comp_id` の扱いは
 * day-summaries と同じ (`handleKintaiGcpRead`)。
 */
async function handleKintaiAlcEvents(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return handleKintaiGcpRead(request, env, "kintai_alc_events", (deps, url) =>
    relayKintaiAlcEvents(deps, {
      driver: url.searchParams.get("driver") || undefined,
      from: url.searchParams.get("from") || undefined,
      to: url.searchParams.get("to") || undefined,
    }),
  );
}

/**
 * `GET /kintai-relay/shift-overlaps?month=YYYY-MM[&comp_id=]` — 同じ乗務員の勤務の時間帯が重なっている
 * 組 (GCP `kintai.shifts` の自己結合) を読む (Refs #1123)。最低賃金の検証 (条件3) の材料。
 * 関門・応答・`comp_id` の扱いは day-summaries と同じ (`handleKintaiGcpRead`)。
 */
async function handleKintaiShiftOverlaps(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  return handleKintaiGcpRead(request, env, "kintai_shift_overlaps", (deps, url) =>
    relayKintaiShiftOverlaps(deps, { month: url.searchParams.get("month") || undefined }),
  );
}

/**
 * `POST /kintai-relay/y-time-shifts` — body `{driver_cd, from, to, tenant_id}`。乗務員 1 人の
 * `from`〜`to` に掛かる勤務 (始業・終業・実働でない区間) を、勤怠の `shift-days` から読んで
 * `{tenant_id, shifts: [{start, end, non_working, note: null}], missing_months}` で返す
 * (Refs #1133)。呼び手は front worker の Y時間 の Excel の route で、`shifts` をそのまま
 * 上流の `POST /api/dtako/y-time-rows` へ渡す。**ここでは行を作らない・時間を計算しない。**
 *
 * 関門は day-summaries と同じ (`passKintaiGcpGate`)。503 の本文に `reason` を出すのは
 * この口だけ (呼び手が「勤怠の設定を置いていない環境」を見分けるため。secret を通した
 * 呼び手にしか届かない — `judgeKintaiGate`)。
 *
 * **★ body の `tenant_id` は認可ではない。** 違えば 403 `kintai_out_of_scope` を返すが、
 * それは上流を読まずに済ますための絞り込みで、認可は呼び手が応答の `tenant_id`
 * (relay が `KINTAI_COMP_ID` から引いた値) を認証済みの身元と突き合わせて行う
 * (`judgeYTimeShiftsRequest` の doc)。検証は 400、上流の失敗・形の合わない応答は 502
 * (読めた月だけで返さない)。
 */
async function handleKintaiYTimeShifts(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const logKey = "kintai_y_time_shifts";
  const gate = await passKintaiGcpGate(request, env, logKey);
  if (!gate.ok) return kintaiGcpFail(gate.status, gate.error, gate.reason);
  const verdict = judgeYTimeShiftsRequest(await request.text(), gate.tenantId);
  if (!verdict.ok) return kintaiGcpFail(verdict.status, verdict.error);
  return respondKintaiGcpRead(logKey, () =>
    relayKintaiYTimeShifts(gate.deps, verdict.input, gate.tenantId),
  );
}

/** GCP を読むだけの口の失敗の応答。`reason` は渡したときだけ本文に載る。 */
function kintaiGcpFail(status: number, error: string, reason?: string): Response {
  return new Response(JSON.stringify({ error, reason }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * 勤怠 Worker を**読むだけ**の口の共通の関門。
 * day-summaries / shift-overlaps / y-time-shifts が共有する — 関門を写すと片方だけ直す
 * 事故になるため。順序 (secret の解決 → secret の比較 → 残りの配線) の判定は
 * `judgeKintaiGate`、そのあと会社を決めて tenant を KV `dtako_accounts` から引く。
 *
 * 会社は `requestedCompId` が `undefined` (y-time-shifts) なら `KINTAI_COMP_ID` の 1 社。渡されたら
 * (`null` = 省略を含む) [`pickKintaiCompId`] で集合の中から選び、外なら 400。
 */
async function passKintaiGcpGate(
  request: Request,
  env: RelayWorkerEnv,
  logKey: string,
  requestedCompId?: string | null,
): Promise<
  | { ok: true; deps: ReturnType<typeof buildDeps>; tenantId: string }
  | { ok: false; status: number; error: string; reason?: string }
> {
  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  const verdict = judgeKintaiGate(
    { kintai: env.KINTAI, compId: (env.KINTAI_COMP_ID ?? "").trim(), proxySecret },
    request.headers.get("X-Alc-Proxy-Secret") ?? "",
    constantTimeEquals,
  );
  if (!verdict.ok) return verdict;
  const comps = requestedCompId !== undefined;
  const compId = comps ? pickKintaiCompId(requestedCompId, env) : verdict.config.compId;
  if (compId === null) return { ok: false, status: 400, error: KINTAI_COMP_ID_NOT_ALLOWED };

  const accounts = await loadDtakoAccounts(env);
  const tenantId = tenantForCompId(accounts, compId);
  if (!tenantId) {
    console.error(JSON.stringify({ [logKey]: "tenant not resolved", comp_id: compId }));
    return { ok: false, status: 503, error: "tenant not resolved from dtako_accounts" };
  }
  const deps = buildDeps({ kintai: verdict.config.kintai, compId, scope: kintaiWorkerScope(env, accounts, comps) });
  return { ok: true, deps, tenantId };
}

/** 関門を通ったあとの読み出しと応答。上流の失敗は 502 (古い値に倒さない)。 */
async function respondKintaiGcpRead(logKey: string, read: () => Promise<unknown>): Promise<Response> {
  try {
    const body = await read();
    console.log(JSON.stringify({ [logKey]: "ok" }));
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ [logKey]: "failed", message }));
    return kintaiGcpFail(502, message);
  }
}

/** day-summaries / shift-overlaps の関門と応答 (`passKintaiGcpGate` → `read`)。`comp_id` はクエリから取る。
 * この 2 つの口は 503 の本文に `reason` を出さない (応答の形を変えない)。 */
async function handleKintaiGcpRead(
  request: Request,
  env: RelayWorkerEnv,
  logKey: string,
  read: (deps: ReturnType<typeof buildDeps>, url: URL) => Promise<unknown>,
): Promise<Response> {
  const url = new URL(request.url);
  const gate = await passKintaiGcpGate(request, env, logKey, url.searchParams.get("comp_id"));
  if (!gate.ok) return kintaiGcpFail(gate.status, gate.error);
  return respondKintaiGcpRead(logKey, () => read(gate.deps, url));
}

/**
 * `GET /kintai-relay/min-wage-annual-report?comp_id=&driver=&from_year=&to_year=` — 最低賃金 年間レポートの
 * PDF (kyuyo-mcp の `get_min_wage_annual_report`、#p414)。組み立ては画面の口と同じ `respondAnnualReport`。
 *
 * ## 門 (この順。どれかで落ちたら D1・勤怠 Worker・給与大臣・BROWSER のどれも呼ばない)
 *
 * 1. `X-Alc-Proxy-Secret` (`passKintaiGcpGate`)。**これだけでは開けない** — 同じ secret を
 *    etc-csv-web と front も持ち、front は `/kintai-relay/*` を外へ素通しする
 * 2. 呼び手の binding_jwt (`Authorization: Bearer`) を auth-worker の `KyuyoAuthEntrypoint.authorizeMcp`
 *    (`AUTH_KYUYO`) で検証する。無い・無効は 401、給与の許可リストの外は 403 (`checkKyuyoAccess` の mcp)
 * 3. `comp_id` は `KINTAI_COMP_ID` の 1 社だけ (違えば 400)。画面の口の `KINTAI_SINGLE_COMP_PATHS` と同じ範囲
 *
 * 給与大臣へは同じ binding_jwt を `Authorization` のまま渡し、`X-Kyuyo-Auth: mcp` を付ける。
 * **PDF だけ・氏名なし** — `format` は pdf に固定し (JSON は画面のカード用)、応答は Claude に渡るので
 * #374 の合意どおり氏名を除く (`withoutNames`)。
 */
async function handleMinWageAnnualReportMcp(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const logKey = "min_wage_annual_report_mcp";
  const gate = await passKintaiGcpGate(request, env, logKey);
  if (!gate.ok) return kintaiGcpFail(gate.status, gate.error, gate.reason);
  const denial = await checkKyuyoAccess(env.AUTH_KYUYO, extractBearerToken(request.headers), "mcp");
  if (denial) return kintaiGcpFail(denial.status, denial.message);
  const url = new URL(request.url);
  const compId = (env.KINTAI_COMP_ID ?? "").trim();
  if (url.searchParams.get("comp_id") !== compId) {
    return kintaiGcpFail(400, "comp_id は勤怠の対象会社 (KINTAI_COMP_ID) だけを指定できます");
  }
  const params = new URLSearchParams(url.searchParams);
  params.delete("comp_id");
  params.set("format", "pdf");
  const browser = env.BROWSER;
  return respondAnnualReport({
    compId,
    params,
    db: env.DTAKO_DB,
    deps: gate.deps,
    kyuyo: env.ICHIBAN_KYUYO,
    authorization: request.headers.get("authorization"),
    authMode: "mcp",
    pdf: browser ? (html) => renderPdf(browser, html) : null,
    withoutNames: true,
    now: Date.now(),
  });
}

/** 定数時間比較 (auth-worker の alc-internal-proxy.ts と同実装)。 */
function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * `POST /kintai-relay/operation-zip` — 運行 1 件ぶん (または `items` でまとめて
 * 複数件) の csvdata.zip を**自前ログイン** (`DTAKO_ACCOUNTS`) で取る (Refs
 * ohishi-exp/rust-ichibanboshi#274, #205 の 59。複数件対応は Refs #633-24a)。
 *
 * **body は素通しする。** このプロキシが持つのは認証 (`X-Alc-Proxy-Secret`) と
 * `comp_id` フォールバック (`KINTAI_COMP_ID`) と DO routing (`idFromName`) だけで、
 * `ope_no`/`start_ope`/`items`/`recalculate` 等のフィールド検証は一切しない —
 * 全て DO 側の `/cron/dtako/operation-zip` (`parseOperationZipRequest`、
 * `cron-batch.ts`) に委ねる。
 *
 * **★ 以前はここで `ope_no`/`start_ope` だけを拾って新しい object に組み直して
 * いた。この「拾い出し」が原因で、DO 側に `items`/`recalculate` を足しても
 * この層で黙って消えるバグを 2 回踏んだ (Refs #633-24)。二度と同じ穴を踏まない
 * ため、フィールド単位の組み直しを一切やめ、受け取った body をそのまま
 * (`comp_id` だけ解決値で上書きして) DO へ渡す設計にした。** DO へ新しい
 * フィールドを足しても、このプロキシは変更不要になる。
 *
 * **同期で返す。** `/kintai-relay/scrape` (取り込みまで走る非同期ジョブ) と違い、
 * この口は取り込み (`autoload` への POST) をしない read-only な zip 取得なので、
 * 「受理しただけ」の 202 にする理由が無い。
 *
 * 認証・tenant フォールバックは `/kintai-relay/scrape` と同じ (`X-Alc-Proxy-Secret`
 * の constant-time 検証、`comp_id` 省略時は `KINTAI_COMP_ID`)。
 */
export async function handleOperationZip(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
  const res = await env.RELAY.get(id).fetch("https://relay.internal/cron/dtako/operation-zip", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // body を素通しし、comp_id だけ解決値で上書きする (フィールド単位の組み直しはしない)。
    body: JSON.stringify({ ...body, comp_id: compId }),
  });
  // DO の応答 (成功も失敗も) をそのまま素通しする — ここで reshape しない。
  // ope_no/start_ope 等の検証エラーも DO の文言のままここを通る (Refs #633-24a)。
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * スクレイプ失敗の原本を**読むだけ**の 2 口 (Refs #1052) の共通部分。
 *
 * 認証 (`X-Alc-Proxy-Secret` の constant-time 検証)・`comp_id` フォールバック
 * (`KINTAI_COMP_ID`)・DO routing (`idFromName`)・body 素通しは
 * [`handleOperationZip`] と**同じ流儀**で、新しい認可の作法は作らない。
 *
 * 既存の 3 経路 (`operation-zip` / `dtako-reimport` / `dtako-alc-upload`) をこの
 * ヘルパへ寄せる書き換えは**しない** — 認可段に手を入れないため (#1052 の禁止事項)。
 * ここで括るのは今回足す 2 口だけ。
 *
 * ## ★ 読むだけなのに POST なのはなぜか (GET に「揃えない」理由)
 *
 * この worker の read-only な口は `/kintai-relay/{scrape-progress,scrape-history,
 * day-summaries}` が **GET** なので、**次に読む人は必ず「こちらも GET に揃えよう」と
 * 考える。揃えないでください。**
 *
 * **この 2 口は R2 の key を引数に取るから**です。GET にすると key が URL のクエリ
 * 文字列に載り、**URL は各所のログに残る** — 「原本を安全に読むための診断口」を
 * 作ったつもりで、**key の一覧をログに撒く**ことになります。原本の key は
 * `{prefix}-errors/{comp_id}/{読取日}/{時刻}` で、それ自体が「どの会社がいつ落ちたか」
 * の一覧です。上の GET 3 本は引数が comp_id と月だけなので事情が違います
 * (親判断 2026-08-29、Refs #1052)。
 *
 * 隣人の `/kintai-relay/operation-zip` (read-only 診断) が POST なのと形が揃うのは
 * 結果であって、理由はこちらです。
 */
async function forwardReadOnlyToRelayDo(
  request: Request,
  env: RelayWorkerEnv,
  doPath: string,
): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
  const res = await env.RELAY.get(id).fetch(`https://relay.internal${doPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // body を素通しし、comp_id だけ解決値で上書きする (フィールド単位の組み直しは
    // しない — 拾い出しで DO 側の新フィールドが黙って消える穴を 2 回踏んでいる、
    // Refs #633-24)。
    body: JSON.stringify({ ...body, comp_id: compId }),
  });
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/etc-confirm` — body `{reading_date, comp_id?}` (Refs #1287)。DO の
 * `/cron/dtako/etc-confirm` へ。認証・`comp_id` フォールバック・body 素通しは
 * [`forwardReadOnlyToRelayDo`] をそのまま使う (この helper は読み書きを区別しない — 名前の
 * 「読むだけ」は既存の 2 口の性質。この口は D1 を書くので、書き込み権限は kyuyo-mcp の
 * `mcp.write` が見る)。
 */
export function handleEtcConfirm(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardReadOnlyToRelayDo(request, env, "/cron/dtako/etc-confirm");
}

/**
 * `POST /kintai-relay/scrape-errors` — スクレイプ失敗の原本
 * (`{DTAKO_SCRAPE_R2_PREFIX}-errors/{comp_id}/{読取日}/{時刻}.{bin|json}`) の一覧
 * (Refs #1052)。body `{comp_id?, job_key?, limit?}`。
 *
 * **読むだけ** — R2 を `list` するだけで、この経路に `put` / `delete` は 1 行も無い。
 * 保存側 (`scrape-error-artifact.ts` / `saveScrapeErrorArtifact`) には触っていない。
 */
export function handleScrapeErrors(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardReadOnlyToRelayDo(request, env, "/cron/dtako/scrape-errors");
}

/**
 * `POST /kintai-relay/scrape-error-object` — 原本 1 件を返す (Refs #1052)。
 * body `{key, full?, comp_id?}`。
 *
 * **既定は先頭 4096 文字 + `<title>` だけ。** 原本は theearth の HTML で、セッション
 * ID 等が埋まっている可能性があるため (親指示 2026-08-29)。全文は `full: true` を
 * 明示した時だけ返る。**読むだけ。**
 */
export function handleScrapeErrorObject(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardReadOnlyToRelayDo(request, env, "/cron/dtako/scrape-error-object");
}

/**
 * `POST /kintai-relay/dtako-reimport` — 運行 1 件 (または `items` でまとめて
 * 複数件) の csvdata.zip を**自前ログイン**で取り、勤怠 Worker の
 * `POST /api/dtako/autoload` (Refs #205 の 58/61/63/65、変更しない) へそのまま
 * push する (Refs ohishi-exp/rust-ichibanboshi#280、#205 の 67。複数件対応は
 * Refs #633-24a)。
 *
 * **body は素通しする** (`handleOperationZip` の doc comment 参照 — フィールド
 * 単位の組み直しをやめた理由も同じ)。`ope_no`/`start_ope`/`unko_no`/`items` の
 * 検証は DO 側の `/cron/dtako/reimport` (`parseDtakoReimportRequest`) に委ねる。
 * `/kintai-relay/operation-zip` (read-only) と違い**取り込みを伴う書き込み経路**
 * なので、別の口にする。
 *
 * **同期で返す。** entries (zip 内ファイル名) と取り込み先の応答をその場で見られる
 * ようにする — `/kintai-relay/scrape` (202 非同期) とは違う型。
 *
 * 認証・tenant フォールバックは `/kintai-relay/operation-zip` と同じ
 * (`X-Alc-Proxy-Secret` の constant-time 検証、`comp_id` 省略時は `KINTAI_COMP_ID`)。
 */
export async function handleDtakoReimport(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
  const res = await env.RELAY.get(id).fetch("https://relay.internal/cron/dtako/reimport", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // body を素通しし、comp_id だけ解決値で上書きする (フィールド単位の組み直しはしない)。
    body: JSON.stringify({ ...body, comp_id: compId }),
  });
  // DO の応答 (成功も失敗も) をそのまま素通しする — ここで reshape しない。
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/dtako-alc-upload` — 運行 1 件 (または `items` でまとめて
 * 複数件) の csvdata.zip を**自前ログイン**で取り、rust-alc-api の
 * `POST /api/upload` へそのまま投入する (Refs #633-7。複数件対応は Refs #633-24a)。
 *
 * **body は素通しする** (`handleOperationZip` の doc comment 参照)。`ope_no`/
 * `start_ope`/`items` の検証は DO 側の `/cron/dtako/alc-upload`
 * (`parseDtakoAlcUploadRequest`) に委ねる。`unko_no` は不要 — `/api/upload` は
 * zip 内の KUDGURI.csv から読むため URL に載せる必要が無い
 * (`/kintai-relay/dtako-reimport` = 勤怠 Worker の autoload 向けとの違い)。
 *
 * **同期で返す。** entries (zip 内ファイル名) と alc の応答 (upload_id/split の
 * 未確定注記) をその場で見られるようにする — `/kintai-relay/dtako-reimport` と
 * 同じ型。
 *
 * 認証・tenant フォールバックは `/kintai-relay/operation-zip` と同じ
 * (`X-Alc-Proxy-Secret` の constant-time 検証、`comp_id` 省略時は `KINTAI_COMP_ID`)。
 */
export async function handleDtakoAlcUpload(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
  const res = await env.RELAY.get(id).fetch("https://relay.internal/cron/dtako/alc-upload", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // body を素通しし、comp_id だけ解決値で上書きする (フィールド単位の組み直しはしない)。
    body: JSON.stringify({ ...body, comp_id: compId }),
  });
  // DO の応答 (成功も失敗も) をそのまま素通しする — ここで reshape しない。
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/dtako-alc-upload-driver` — body `{driver_cd, from, to, comp_id?}`。
 * **乗務員 1 名 × 期間**ぶんの csvdata.zip を自前ログインで取得し、alc の
 * `POST /api/upload` へ 1 回で投入する。
 *
 * `/kintai-relay/dtako-alc-upload` (運行 1 件) の期間版。**運行を列挙しない** —
 * theearth の CSV 出力画面が持つ「日付範囲 × 乗務員CD」の絞込をそのまま使う
 * (`theearth-client.ts` の `CsvDateRange.driverCd`)。読取日ベースの
 * `run_dtako_scrape` と違い、`has_kudgivt` が FALSE に戻るのは**その乗務員の
 * 運行だけ**なので、他の乗務員が読み取り側から消えない。
 *
 * **body は素通しする** (`handleOperationZip` の doc comment 参照)。
 * `driver_cd` / `from` / `to` の検証と期間上限 (31 日) は DO 側
 * `/cron/dtako/alc-upload-driver` に委ねる。
 *
 * **同期で返す。** 認証・tenant フォールバックは `/kintai-relay/dtako-alc-upload`
 * と同一 (`INTERNAL_SHARED_SECRET` 未設定は 503、`X-Alc-Proxy-Secret` の
 * constant-time 検証に失敗したら 401、`comp_id` 省略時は `KINTAI_COMP_ID`)。
 */
export async function handleDtakoAlcUploadDriver(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
  const res = await env.RELAY.get(id).fetch("https://relay.internal/cron/dtako/alc-upload-driver", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, comp_id: compId }),
  });
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/net780-archive` — 運行NO の一覧ぶん (`items`、上限は DO 側の
 * `CRON_BATCH_MAX_ITEMS`) の NET780 生データを**自前ログイン**で 検索 →
 * ダウンロード → R2 + D1 `dtako_uploads` にアーカイブする (Refs #760 の 26)。
 * 粗利タブの地図 (#783) の「NET780 を一括取得」ボタン (#760-27) が server route
 * 経由で叩く。
 *
 * **body は素通しする** (`handleOperationZip` の doc comment 参照 — フィールド
 * 単位の組み直しで新フィールドが消えるバグを 2 回踏んだ教訓、Refs #633-24)。
 * `items` の検証 (22 桁 / `start_ope` 形式 / 上限) は全て DO 側
 * `/cron/dtako/net780-archive` (`parseNet780ArchiveRequest`、`net780-archive.ts`)
 * に委ねる。
 *
 * **同期で返す。** theearth 側は読むだけ (書き込みは自前の R2/D1 だけ) なので
 * `/kintai-relay/operation-zip` と同じ型。応答 (200) は
 * `{ok, comp_id, results[{ope_no, status: archived|already|not_found|error,
 * bytes?, message?}], success_count, failure_count, truncated, remaining,
 * theearth_logins}`。
 *
 * 認証・tenant フォールバックは `/kintai-relay/operation-zip` と同じ
 * (`X-Alc-Proxy-Secret` の constant-time 検証、`comp_id` 省略時は `KINTAI_COMP_ID`)。
 */
export async function handleNet780Archive(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
  const res = await env.RELAY.get(id).fetch("https://relay.internal/cron/dtako/net780-archive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // body を素通しし、comp_id だけ解決値で上書きする (フィールド単位の組み直しはしない)。
    body: JSON.stringify({ ...body, comp_id: compId }),
  });
  // DO の応答 (成功も失敗も) をそのまま素通しする — ここで reshape しない。
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/restraint-sync` — 拘束サマリの写し (R2 `kintai/` prefix) を
 * 指定した年月ぶん無人で押し直す (Refs #606-6)。
 *
 * body は `{month, comp_id?}`。**`month` は必須。** `comp_id` 省略時は
 * `KINTAI_COMP_ID` (`/kintai-relay/operation-zip` と同じフォールバック)。
 * `month` の形式チェック (YYYY-MM) は DO 側 (`handleKintaiFetch` の
 * `parseMonthParam`) が持つ — ここでは素通しする。
 *
 * **`/restraint-api/kintai/fetch` (auth-worker JWT / theearth セッション前提の
 * viewer 名前空間) は経由しない。** DO 内部の `/cron/restraint-sync` へ直接
 * 転送する — 認証・comp_id フォールバックは `/kintai-relay/operation-zip` と同じ
 * (`X-Alc-Proxy-Secret` の constant-time 検証)。
 *
 * **押した写しは「表の数字」には出ない** (#606-5 決定) — wage-report の timecard 側は
 * live-build 一本化済みで、`summary/{driverCd}/latest.json` を読む経路は 1 本も無い。
 * **だが「表示に使われない」ではない**: この同期が作る月ディレクトリは月タブの
 * 「タイムカード取り込み済み」バッジ・同期状態表示・「温める」対象月・版一覧に出る
 * (Refs #981。DO 側 `handleCronRestraintSync` の docstring に読み手の一覧がある)。
 */
async function handleRestraintSync(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardCompMonthToDo(request, env, "/cron/restraint-sync");
}

/**
 * `/kintai-relay/{restraint-sync,restraint-resummarize,theearth-restraint-run,theearth-restraint-calc}` の共通の関門と転送。
 * `X-Alc-Proxy-Secret` を constant-time で検証し (未設定は 503)、body `{month, comp_id?}` を
 * `scraper-comp-{comp}` の DO の `doPath` へ `{comp_id, month}` で渡す。**`month` は必須**、
 * `comp_id` 省略時は `KINTAI_COMP_ID`。`month` の形式 (YYYY-MM) は DO 側が見る — ここでは素通し。
 * DO の応答 (成功も失敗も) はそのまま返し、ここで reshape しない。
 */
async function forwardCompMonthToDo(
  request: Request,
  env: RelayWorkerEnv,
  doPath: string,
  opts: { apply?: boolean } = {},
): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: { month?: unknown; comp_id?: unknown; apply?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }
  const month = typeof body.month === "string" ? body.month : "";
  if (!month) return fail(400, "month は必須です");
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
  const res = await env.RELAY.get(id).fetch(`https://relay.internal${doPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // `apply` を受ける口だけ渡す (true のときだけ書く。それ以外は false)
    body: JSON.stringify(opts.apply ? { comp_id: compId, month, apply: body.apply === true } : { comp_id: compId, month }),
  });
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/restraint-resummarize` — theearth の拘束サマリを、R2 に保存済みの
 * 生 CSV から指定した年月ぶん作り直す (theearth には触らない。Refs ohishi-exp/rust-ichibanboshi#322)。
 * 書き先は R2 の summary・D1・拘束サマリの写しの push 先 (勤怠 Worker)。
 *
 * body は `{month, comp_id?}`。**`month` は必須。** `comp_id` 省略時は `KINTAI_COMP_ID`。
 * `month` の形式チェック (YYYY-MM) は DO 側 (`handleArchiveResummarize` の
 * `parseMonthParam`) が持つ — ここでは素通しする (`handleRestraintSync` と同じ)。
 *
 * **`/restraint-api/archive/resummarize` (viewer 名前空間) は経由しない。** DO 内部の
 * `/cron/restraint-resummarize` へ直接転送する。この経路は `scraper-comp-{comp}` の DO で
 * 走るので、viewer 側の DO が持つ上流キャッシュ (`invalidateKintaiUpstreamCache`) は消さない。
 */
export async function handleRestraintResummarize(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardCompMonthToDo(request, env, "/cron/restraint-resummarize");
}

/**
 * `POST /kintai-relay/theearth-restraint-run` — theearth の拘束時間管理表 (F-ERS2010) を
 * DTAKO_ACCOUNTS の資格情報で 1 か月ぶん取り込む (画面「拘束CSV取得」の無人版。人の theearth
 * ログインが要らない)。body は `{month, comp_id?}` で、関門と転送は `forwardCompMonthToDo`。
 * 処理は DO の `/cron/theearth-restraint` (`handleCronTheearthRestraint`)。cron には載せない
 * (必要なときに会社・月を指定して呼ぶ、2026-10-15 ユーザー判断)。
 */
export async function handleTheearthRestraintRun(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardCompMonthToDo(request, env, "/cron/theearth-restraint");
}

/**
 * `POST /kintai-relay/theearth-restraint-calc` — `theearth-restraint-run` の前に、theearth の
 * 拘束時間集計 (F-ERS2012、画面「集計」→「全乗務員を選択」→「集計開始」) を全事業所で走らせる。
 * CSV は theearth が最後に集計した結果しか返さないので、就業時間管理マスターを変えた月はこちら
 * (2026-10-16 ユーザー判断)。**theearth の拘束時間管理表を書き換える。** body・関門は
 * `forwardCompMonthToDo`、処理は DO の `/cron/theearth-restraint-calc`。
 */
export async function handleTheearthRestraintCalc(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardCompMonthToDo(request, env, "/cron/theearth-restraint-calc");
}

/**
 * `POST /kintai-relay/rest-start-sync` — body `{month, comp_id?, apply?}` (Refs ohishi-exp/rust-ichibanboshi#322)。
 * theearth の管理表より勤怠 Worker が拘束も実働も 1 分長い勤務だけ、NET780 の速度データで休息直前の最後の動きを出し、
 * 休息の開始の補正にする。既定は書かない (`apply: true` で補正を勤怠 Worker に書いて月を畳み直す)。
 * 関門は `forwardCompMonthToDo`、処理は DO の `/cron/rest-start-sync`。
 */
export async function handleKintaiRestStartSync(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return forwardCompMonthToDo(request, env, "/cron/rest-start-sync", { apply: true });
}

/**
 * `POST /kintai-relay/driver-master-run` — theearth の乗務員マスタ (F-MMS0320) を
 * 読んで alc の employees へ流す同期を、cron を待たずに 1 回走らせる
 * (Refs ippoan/alc-app-s3#125)。
 *
 * body は `{comp_id}` **または** `{tenant_id}` の**どちらか一方**。両方指定・
 * 両方省略はどちらも 400 (`KINTAI_COMP_ID` へのフォールバックは廃止した —
 * 「何も指定しなかったら大石運輸倉庫が同期される」は #367 と同じ静かな事故になる)。
 * 認証は従来どおり `X-Alc-Proxy-Secret` の constant-time 検証。**CORS は付けない**
 * — ブラウザから直に叩く口ではなく、secret を持つサーバ間経路だけが呼ぶ。
 *
 * ## ★ tenant_id は「選択子」であって「書き先」ではない
 *
 * alc-app (点呼アプリ) は theearth の comp_id を知らず alc の tenant_id しか持たない
 * ので、**tenant_id → comp_id[] の逆引き**をここで引き受ける
 * (`viewerCompIdsForTenant`)。**tenant_id → comp_id の写しは `DTAKO_ACCOUNTS`
 * (relay の KV) が正**で、この repo に別の写しや allowlist を新設しない — 二重管理に
 * なって片方だけ更新される (`restraint-viewer-auth.ts` の module doc、#1004 / #1049)。
 *
 * **DO へ渡すのは comp_id だけで、tenant_id は 1 バイトも運ばない。** 書き先の
 * tenant は DO 側が `resolveAccount(comp_id)` から引く (`handleCronDriverMaster` の
 * doc 参照) ので、**呼び出し元が任意テナントへ書ける形にはならない** (#434 の
 * 不変条件はそのまま)。ここで tenant_id が効くのは「どの comp を回すか」だけで、
 * 選べる範囲は `DTAKO_ACCOUNTS` に載っている組み合わせに限られる。
 *
 * **★ tenant_id は認可ではない。認可を担うのは `X-Alc-Proxy-Secret` だけ** —
 * この secret を constant-time で検証して通った呼び出し元を信頼する、という
 * サーバ間の関門であって、body の tenant_id は「誰か」を主張しない。
 * ⇒ **tenant_id の値で権限を判定しないこと。** 判定に使い出した瞬間、body に
 * 書くだけで名乗れる認可になる。
 *
 * ## ★ 該当 0 件は 404 で名指しする
 *
 * `tenant_id` に対応する theearth アカウントが 1 つも無いとき、空の `results` を
 * 200 で返すと呼び出し元には「同期したが 0 社だった」と見える。設定の穴なので
 * fail-closed で 404 + tenant_id を名指しした本文を返す。
 *
 * ## 応答 (comp_id 単独指定でも同じ形)
 *
 * `{ results: [{comp_id, status, created, updated, skipped, error?}] }`。
 * **DO の応答を素通ししていた旧実装から変えた** — 複数社を回すと素通しできないため。
 * 1 社でも通れば 200、**全社失敗のときだけ 502** (`driverMasterOverallStatus`)。
 */
export async function handleDriverMasterRun(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: { comp_id?: unknown; tenant_id?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
  const tenantId = typeof body.tenant_id === "string" ? body.tenant_id.trim() : "";
  if (compId && tenantId) {
    return fail(400, "comp_id と tenant_id は同時に指定できません");
  }
  if (!compId && !tenantId) {
    return fail(400, "comp_id か tenant_id のどちらか一方が必要です");
  }

  let compIds: string[];
  if (tenantId) {
    const accountsRaw = await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS);
    let matched: Set<string>;
    try {
      matched = viewerCompIdsForTenant(parseDtakoAccounts(accountsRaw), tenantId);
    } catch (err) {
      // 設定が壊れているのを「該当なし」(404) と同じ顔にしない (Refs #944 の分類)。
      return fail(503, err instanceof Error ? err.message : String(err));
    }
    compIds = [...matched];
    if (compIds.length === 0) {
      return fail(404, `tenant_id=${tenantId} に対応する theearth アカウントがありません`);
    }
  } else {
    compIds = [compId];
  }

  const results = await runDriverMasterForComps(compIds, async (target) => {
    const id = env.RELAY.idFromName(`scraper-comp-${target}`);
    const res = await env.RELAY.get(id).fetch("https://relay.internal/cron/driver-master", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // ★ comp_id だけを渡す (body を素通ししない) — tenant_id 等の余計なフィールドを
      // DO へ運ばないため。
      body: JSON.stringify({ comp_id: target }),
    });
    return { status: res.status, text: await res.text() };
  });

  return new Response(JSON.stringify({ results }), {
    status: driverMasterOverallStatus(results),
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `/kintai-relay/dtako-alc-upload-recent(-status)`・`/kintai-relay/vehicle-log-backfill(-status)` の前置き: `X-Alc-Proxy-Secret` を constant-time で
 * 検証し、`tenant_id` から comp_id を引く (`handleDriverMasterRun` と同じ。**tenant_id は選択子で
 * 認可ではない**)。0 件は 404、設定が壊れていれば 503。
 */
async function alcUploadRecentCompIds(
  request: Request,
  env: RelayWorkerEnv,
  tenantIdRaw: unknown,
): Promise<{ compIds: string[] } | { status: number; error: string }> {
  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return { status: 503, error: "kintai-relay not configured" };
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return { status: 401, error: "Unauthorized" };
  const tenantId = typeof tenantIdRaw === "string" ? tenantIdRaw.trim() : "";
  if (!tenantId) return { status: 400, error: "tenant_id が必要です" };
  const accountsRaw = await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS);
  let matched: Set<string>;
  try {
    matched = viewerCompIdsForTenant(parseDtakoAccounts(accountsRaw), tenantId);
  } catch (err) {
    // 設定が壊れているのを「該当なし」(404) と同じ顔にしない (Refs #944 の分類)。
    return { status: 503, error: err instanceof Error ? err.message : String(err) };
  }
  if (matched.size === 0) {
    return { status: 404, error: `tenant_id=${tenantId} に対応する theearth アカウントがありません` };
  }
  return { compIds: [...matched] };
}

function noStoreJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/dtako-alc-upload-recent` — body `{tenant_id, read_date}` (Refs ippoan/alc-app#1214)。
 * 点呼簿の「運行を取り込む」ボタンの口。テナントの各 comp の DO へ `/cron/dtako/alc-upload-recent`
 * を送り (DO はキューに積んで即 202)、**202 `{queued: [comp_id…]}`** を返す。
 * `read_date` の検査 (形・実在・JST の今日以前) は DO と同じ `parseReadDate` で先に行い、400 で返す
 * (1 社目の DO で落ちて残りに送らない、を作らない)。DO が 202 以外を返した会社があれば、
 * その会社の応答をそのまま返す (積めた会社が 0 でない限り 202 にはしない)。
 */
export async function handleDtakoAlcUploadRecent(request: Request, env: RelayWorkerEnv): Promise<Response> {
  let body: { tenant_id?: unknown; read_date?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }
  const comps = await alcUploadRecentCompIds(request, env, body.tenant_id);
  if ("error" in comps) return noStoreJson(comps.status, { error: comps.error });
  const parsed = parseReadDate(body.read_date, new Date());
  if ("error" in parsed) return noStoreJson(400, { error: parsed.error });
  // ★ comp_id と read_date だけを渡す (tenant_id を DO へ運ばない)。
  return enqueueToTenantComps(env, comps.compIds, "/cron/dtako/alc-upload-recent", { read_date: parsed.readDate });
}

/**
 * テナントの各 comp の DO へ `doPath` を `{comp_id, ...payload}` で POST し (DO はキューに積んで即 202)、
 * **202 `{queued: [comp_id…]}`** を返す。DO が 202 以外を返した会社があれば、その会社の応答をそのまま返す
 * (積めた会社が 0 でない限り 202 にはしない)。**tenant_id は DO へ運ばない**。
 */
async function enqueueToTenantComps(
  env: RelayWorkerEnv,
  compIds: string[],
  doPath: string,
  payload: Record<string, string>,
): Promise<Response> {
  const queued: string[] = [];
  for (const compId of compIds) {
    const res = await env.RELAY.get(env.RELAY.idFromName(`scraper-comp-${compId}`)).fetch(
      `https://relay.internal${doPath}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comp_id: compId, ...payload }),
      },
    );
    const text = await res.text();
    if (res.status !== 202) {
      return new Response(text, {
        status: res.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    queued.push(compId);
  }
  return noStoreJson(202, { queued });
}

/** 一度も実行していない comp の行 (comp_id 以外 null)。 */
const ALC_UPLOAD_RECENT_NEVER_RUN = {
  read_date: null,
  requested_at: null,
  started_at: null,
  finished_at: null,
  listed: null,
  skipped: null,
  uploaded: null,
  failed: null,
} as const;

/**
 * `GET /kintai-relay/dtako-alc-upload-recent-status?tenant_id=…` — 上の口の**直近 1 回の結末**を
 * テナントの comp ごとに返す (読むだけ)。`{results: [{comp_id, read_date, requested_at, started_at,
 * finished_at, listed, skipped, uploaded, failed, error?}]}`。テナントの comp は全部出し、
 * 一度も実行していない comp は comp_id 以外 null。DO が読めなかった comp も null で、`error` に理由。
 */
export function handleDtakoAlcUploadRecentStatus(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return tenantCompsLastRun(request, env, "/cron/dtako/alc-upload-recent/last", ALC_UPLOAD_RECENT_NEVER_RUN);
}

/**
 * テナントの comp ごとに DO の `lastPath` (`{last}`) を読み、`{results: [...]}` で返す (読むだけ)。
 * 一度も実行していない comp は `{comp_id, ...neverRun}`。DO が読めなかった comp も同じ形で、`error` に理由。
 */
async function tenantCompsLastRun(
  request: Request,
  env: RelayWorkerEnv,
  lastPath: string,
  neverRun: Record<string, null>,
): Promise<Response> {
  const tenantId = new URL(request.url).searchParams.get("tenant_id");
  const comps = await alcUploadRecentCompIds(request, env, tenantId);
  if ("error" in comps) return noStoreJson(comps.status, { error: comps.error });
  const results: object[] = [];
  for (const compId of comps.compIds) {
    try {
      const res = await env.RELAY.get(env.RELAY.idFromName(`scraper-comp-${compId}`)).fetch(
        `https://relay.internal${lastPath}`,
      );
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      const last = (JSON.parse(text) as { last: object | null }).last;
      results.push(last ?? { comp_id: compId, ...neverRun });
    } catch (err) {
      results.push({
        comp_id: compId,
        ...neverRun,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return noStoreJson(200, { results });
}

/**
 * `POST /kintai-relay/vehicle-log-backfill` — body `{tenant_id, read_date, vehicle_no}` (Refs ippoan/alc-app#1214)。
 * 点呼簿の車両の行の「この車のその日の動態を取り直す」ボタンの口。テナントの各 comp の DO へ
 * `/cron/vehicle-log-backfill` を送り、**202 `{queued: [comp_id…]}`** を返す。認可・comp の引き方・
 * `read_date` の検査は `dtako-alc-upload-recent` と同じ。`vehicle_no` は車番の数字 (`parseVehicleNo`)。
 * 複数 comp のテナントでは、車の居ない comp は結末が `vehicle_not_found` になる (正常)。
 */
export async function handleVehicleLogBackfill(request: Request, env: RelayWorkerEnv): Promise<Response> {
  let body: { tenant_id?: unknown; read_date?: unknown; vehicle_no?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }
  const comps = await alcUploadRecentCompIds(request, env, body.tenant_id);
  if ("error" in comps) return noStoreJson(comps.status, { error: comps.error });
  const parsedDate = parseReadDate(body.read_date, new Date());
  if ("error" in parsedDate) return noStoreJson(400, { error: parsedDate.error });
  const parsedNo = parseVehicleNo(body.vehicle_no);
  if ("error" in parsedNo) return noStoreJson(400, { error: parsedNo.error });
  return enqueueToTenantComps(env, comps.compIds, "/cron/vehicle-log-backfill", {
    read_date: parsedDate.readDate,
    vehicle_no: parsedNo.vehicleNo,
  });
}

/** 一度も実行していない comp の行 (comp_id 以外 null)。 */
const VEHICLE_LOG_BACKFILL_NEVER_RUN = {
  read_date: null,
  vehicle_no: null,
  requested_at: null,
  started_at: null,
  finished_at: null,
  vehicle_cd: null,
  vehicle_name: null,
  points: null,
  sent: null,
} as const;

/**
 * `GET /kintai-relay/vehicle-log-backfill-status?tenant_id=…` — 上の口の**直近 1 回の結末**を comp ごとに返す
 * (読むだけ)。`{results: [{comp_id, read_date, vehicle_no, requested_at, started_at, finished_at, vehicle_cd,
 * vehicle_name, points, sent, error?}]}`。一度も実行していない comp は comp_id 以外 null。
 */
export function handleVehicleLogBackfillStatus(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return tenantCompsLastRun(request, env, "/cron/vehicle-log-backfill/last", VEHICLE_LOG_BACKFILL_NEVER_RUN);
}

/**
 * `POST /kintai-relay/driver-master-status` — 乗務員マスタ同期の**直近 1 回の結末**を
 * comp ごとに返す (Refs ippoan/alc-app-s3#125)。
 *
 * ## なぜ要るか
 *
 * cron (JST 7/12/15/17/19) が走ったか・成功したかは、これまで **Cloudflare の
 * Workers Logs にしか無かった**。運用者以外は読めないし、後から遡って
 * 「あの回は成功したのか」に答えられない。DO が 1 件だけ持つ結末をここから読む。
 *
 * body は `{comp_id?}`。省略すると `DTAKO_ACCOUNTS` の全社ぶんを返す。
 * **書き込みはしない** — 読むだけなので同期を起動しない。
 */
export function handleDriverMasterStatus(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return handleDoLastRunStatus(request, env, "/cron/driver-master/last", async () => {
    const accountsRaw = await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS);
    return parseDtakoAccounts(accountsRaw).map((a) => a.comp_id);
  });
}

/**
 * `POST /kintai-relay/dvr-status` — DVR 取り込み cron の**直近 1 回の結末**を
 * comp ごとに返す (Refs #1094 の設計注意 8)。
 *
 * cron は 10 分おきで、失敗しても静かに次の回へ流れる。`last_success_at` が
 * 進んでいないことに気づける口をここに置く (**通知はまだ出さない** — 後続 PR)。
 *
 * body は `{comp_id?}`。省略時の既定は **`DVR_TARGETS` が名指しした会社だけ**
 * (`DTAKO_ACCOUNTS` 全社ではない) — DVR を運用していない会社の DO を読んでも
 * 常に `last: null` が返るだけで、「止まっている」と見分けが付かなくなる。
 */
export function handleDvrStatus(request: Request, env: RelayWorkerEnv): Promise<Response> {
  return handleDoLastRunStatus(request, env, "/cron/dvr/last", async () => {
    const targetsRaw = await resolveDvrTargetsRaw(env.DTAKO_CONFIG_KV, env.DVR_TARGETS);
    return parseDvrTargets(targetsRaw).map((t) => t.comp_id);
  });
}

/**
 * `POST /kintai-relay/vehicle-state-run` — 車輌動態 (`dtako_logs`) の取得を、cron
 * (10 分おき) を待たずに 1 回走らせる手動口 (Refs #1098)。
 *
 * ## ★ cron と同じ関数で同じ DO route へ転送する
 *
 * `runScheduledCron` が使う `dispatchCompIdTargets` を**そのまま**呼ぶ。検証専用の
 * 別経路を作ると「手で叩くと通るのに cron では通らない」(逆も) を作れてしまう
 * (`handleDriverMasterRun` の doc と同じ理由)。応答も cron の
 * `CronRunResult[]` と同じ形なので、**Workers Logs に出る cron の行と直接見比べられる**。
 *
 * ## ★ theearth へ実際にログインする — 連打しない
 *
 * この口は DO の `/cron/vehicle-state` を叩き、その先で theearth へ**自前ログイン**する。
 * theearth は同一アカウントの同時ログインを許さない (Refs #233) ので、**連打すると
 * DVR 取り込みや dtako 日次のセッションを蹴る**。DO の `scrapeQueue` が直列化するので
 * 壊れはしないが、待たされるうえ相手を蹴る。
 *
 * body は `{comp_id?}`。省略時の既定は **`VEHICLE_STATE_TARGETS` が名指しした会社だけ**。
 * **0 件なら 404 で名指しして落とす** — 手で押した人に「200 だが何も起きていない」を
 * 返さない (cron 経路が `ok: true` の skip を返すのとはここだけ意図的に違う。
 * 無人実行は「対象が無いのは正常」だが、手動実行は「押したのに動かない」が答えとして
 * 成立しないため)。
 */
export async function handleVehicleStateRun(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: { comp_id?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";

  let targets: CompIdTarget[];
  if (compId) {
    targets = [{ comp_id: compId }];
  } else {
    const targetsRaw = await resolveVehicleStateTargetsRaw(
      env.DTAKO_CONFIG_KV,
      env.VEHICLE_STATE_TARGETS,
    );
    try {
      targets = parseVehicleStateTargets(targetsRaw);
    } catch (err) {
      // 設定が壊れているのを「該当なし」(404) と同じ顔にしない (Refs #944 の分類)。
      return fail(503, err instanceof Error ? err.message : String(err));
    }
    if (targets.length === 0) {
      return fail(404, "VEHICLE_STATE_TARGETS が未設定です (comp_id を明示すれば 1 社だけ走ります)");
    }
  }

  const results = await dispatchCompIdTargets(
    "vehicle-state",
    targets,
    "/cron/vehicle-state",
    "VEHICLE_STATE_TARGETS",
    async (doKey, path, doBody) => {
      const id = env.RELAY.idFromName(doKey);
      const res = await env.RELAY.get(id).fetch(`https://relay.internal${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(doBody),
      });
      return { ok: res.ok, status: res.status, text: await res.text() };
    },
  );

  // 1 社でも通れば 200、**全社失敗のときだけ 502** (`handleDriverMasterRun` と同じ)。
  return new Response(JSON.stringify({ results }), {
    status: results.some((r) => r.ok) ? 200 : 502,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/license-expiry` — 免許証の有効期限の一覧 (毎朝 7 時のメールと同じ中身) を返す手動口。
 * body は `{comp_id, send?, until?}`。**comp_id は必須** (全社ループは作らない。`run_driver_master_sync` と同じ)。
 * `until` (YYYY-MM-DD) で一覧の期限を変えられる (既定は 1 か月。送る 1 通も同じ期限になる)。
 * `refresh: true` は同期を 1 回走らせて一覧を読み直すだけ (メールは送らない)。
 *
 * - 既定は直近の乗務員マスタ同期が残した一覧を返すだけ (theearth にログインしない)
 * - `send` が `true` のときだけ、同期を 1 回走らせて今すぐ 1 通送る (DO `/cron/license-expiry`)
 * - DO へ渡すのは comp_id と send だけ (tenant は DO が DTAKO_ACCOUNTS から引く)
 */
export async function handleLicenseExpiry(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: { comp_id?: unknown; send?: unknown; refresh?: unknown; until?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
  if (!compId) return fail(400, "comp_id は必須です");

  const res = await env.RELAY.get(env.RELAY.idFromName(`scraper-comp-${compId}`)).fetch(
    "https://relay.internal/cron/license-expiry",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      // until (任意の期限 YYYY-MM-DD) の検証は DO が持つ
      body: JSON.stringify({
        comp_id: compId,
        ...(body.send === true ? { send: "1" } : {}),
        ...(body.refresh === true ? { refresh: "1" } : {}),
        ...(typeof body.until === "string" && body.until ? { until: body.until } : {}),
      }),
    },
  );
  return new Response(res.body, {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/vehicle-health-report` — 週 1 の車両点検メール (月曜 7:00 JST の cron) と
 * 同じ一覧を今すぐ組む手動口。body は `{comp_id?, send?}`。
 *
 * - `send` が `true` のときだけメールも送る (即時送信)。既定は一覧を返すだけ (送らない)
 * - cron と**同じ関数** (`dispatchVehicleHealth`) で同じ DO route へ渡す
 * - alc を 2 本 GET で読むだけで theearth にはログインしない (連打しても誰も蹴らない)
 * - `comp_id` 省略時は `VEHICLE_STATE_TARGETS` の会社。0 件は 404 (手で押して「何も起きない」を返さない。
 *   `handleVehicleStateRun` と同じ)
 * - 応答の `results[].detail` は `HTTP {status}: {DO の JSON 本文}` (一覧が入る)
 */
export async function handleVehicleHealthReport(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: { comp_id?: unknown; send?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";

  let targets: CompIdTarget[];
  if (compId) {
    targets = [{ comp_id: compId }];
  } else {
    const targetsRaw = await resolveVehicleStateTargetsRaw(env.DTAKO_CONFIG_KV, env.VEHICLE_STATE_TARGETS);
    try {
      targets = parseVehicleStateTargets(targetsRaw);
    } catch (err) {
      return fail(503, err instanceof Error ? err.message : String(err));
    }
    if (targets.length === 0) {
      return fail(404, "VEHICLE_STATE_TARGETS が未設定です (comp_id を明示すれば 1 社だけ組みます)");
    }
  }

  const results = await dispatchVehicleHealth(targets, body.send === true, async (doKey, path, doBody) => {
    const id = env.RELAY.idFromName(doKey);
    const res = await env.RELAY.get(id).fetch(`https://relay.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(doBody),
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  });

  return new Response(JSON.stringify({ results }), {
    status: results.some((r) => r.ok) ? 200 : 502,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/etc-run` — ETC 明細 CSV の取得を、cron (JST 6,7,8,9 時) を
 * 待たずに 1 回走らせる手動口 (Refs #1111)。
 *
 * ## ★ cron と同じ関数で同じ DO route へ転送する
 *
 * `runScheduledCron` が使う `dispatchEtcAccounts` を**そのまま**呼ぶ。検証専用の
 * 別経路を作ると「手で叩くと通るのに cron では通らない」(逆も) を作れてしまう
 * (`handleVehicleStateRun` / `handleDriverMasterRun` / netprint-run と同じ理由)。
 * DO 側の入口も cron と同じ `/cron/etc` で、その先は `handleCronEtc` →
 * `enqueueScrape(runCronEtcScrape)` → `performEtcScrape` — **管理タブの手動実行
 * (`/ws/scraper?kind=etc-all`) が通るのと同じ本体**である。応答も cron の
 * `CronRunResult[]` と同じ形なので、**Workers Logs に出る cron の行と直接見比べられる**。
 *
 * ## ★ パラメータを持たない
 *
 * ETC cron は引数を取らない (`ETC_ACCOUNTS` 全件を回すだけ) ので、この口も
 * **body を読まない**。`comp_id` / `user_id` で 1 件に絞る口を足すと、cron に無い
 * 経路がここにだけ生えて上の「同じ道」が崩れる。1 アカウントだけ走らせたい用途には
 * 既存の `/ws/scraper?kind=etc&user_id=…` (管理タブ) がある。
 *
 * ## ★ 追加の認証・IP 制限・レート制限・クールダウンは置かない (オーナー判断 Refs #1111)
 *
 * 関門は他の `*-run` と同じ `X-Alc-Proxy-Secret` の constant-time 検証 1 つだけ。
 * **CORS ヘッダは付けない** — ブラウザから直に叩く口ではない (呼ぶのは
 * `workers/etc-csv-web` の `POST /run` から service binding 越し)。
 *
 * 連打の歯止めを置いていないのは、置く理由が実測されていないため:
 *   - etc-meisai.jp にアカウントロックは無い (オーナー確認済み)
 *   - DO はアカウント単位で直列化する (`etc-{user_id}` DO の `scrapeQueue`) ので、
 *     連打しても並列ログインにはならず順番に流れる。**これは既存の性質**であって
 *     この口のために足したものではない
 *
 * ## 応答
 *
 * 1 アカウントでも通れば 200、**全滅のときだけ 502** (`handleVehicleStateRun` と同じ)。
 *
 * ## ★ 0 件のときだけ cron と意図的に違える
 *
 * `ETC_ACCOUNTS` が 0 件のとき、**cron 経路は `ok: true` の skip** を返す
 * (`dispatchEtcAccounts` の中。無人実行では「対象が無いのは正常」)。**手動実行は
 * 404 で名指しして落とす** — 手で押した人に「200 だが何も起きていない」を返さない。
 * 「押したのに動かない」は手動実行の答えとして成立しないため
 * (`handleVehicleStateRun` の doc にある同じ分類。**共有するのは fan-out までで、
 * 0 件をどう返すかは呼び出し側が決める**)。
 *
 * `test/index-etc-run.test.ts` が「同じ関数を使いながら 0 件の返り値だけが違う」を
 * cron 側 (skip) と手動側 (404) の 1 本ずつで固定している。
 */
export async function handleEtcRun(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let accounts;
  try {
    accounts = parseEtcAccounts(await resolveSecretBinding(env.ETC_ACCOUNTS));
  } catch (err) {
    // 設定が壊れているのを「対象 0 件」(404) と同じ顔にしない (`handleVehicleStateRun`
    // と同じ分類)。未設定は 404、壊れているのは 503。
    return fail(503, err instanceof Error ? err.message : String(err));
  }
  // ★ ここが cron と意図的に違う唯一の点 (上の doc)。cron は 0 件を `ok: true` の
  // skip で流すが、手で押した人に 200 を返すと「押したのに何も起きない」になる。
  if (accounts.length === 0) {
    return fail(404, "ETC_ACCOUNTS が未設定です");
  }

  const results = await dispatchEtcAccounts(accounts, async (doKey, path, doBody) => {
    const id = env.RELAY.idFromName(doKey);
    const res = await env.RELAY.get(id).fetch(`https://relay.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(doBody),
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  });

  return new Response(JSON.stringify({ results }), {
    status: results.some((r) => r.ok) ? 200 : 502,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /etc-card/register` — body `{"id": number}`。D1 `etc_card_registrations` の 1 件について
 * 運行データから走行日を照合し、etc-meisai.jp へカード追加登録する (Refs #1287。既定は dry-run)。
 *
 * 関門は他の `*-run` と同じ `X-Alc-Proxy-Secret` (= `INTERNAL_SHARED_SECRET`) の constant-time
 * 検証 1 つ (front の `server/utils/scraper-relay.ts` が付けるヘッダ)。本体は登録を担当する
 * アカウント (`ETC_ACCOUNTS` の並び順で最初の法人。cron と同じ `pickCardRegisterAccount`) の
 * DO (`etc-{user_id}`) の `/internal/etc-card-register` — cron の登録・CSV 取得と同じキューで
 * 直列に走る (同じアカウントへ同時にログインしない)。種別は各 DO が ETC cron のログインで
 * 記録した値なので、まだ記録が無ければ 503 (次の ETC cron で確認される)。
 * DO の応答 (status と本文) をそのまま返す。
 */
export async function handleEtcCardRegister(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");
  if (resolveCardRegisterMode(env.ETC_CARD_REGISTER_MODE) === "off") return fail(503, CARD_REGISTER_OFF_MESSAGE);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, "JSON body が必要です");
  }
  const id = (body as { id?: unknown } | null)?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return fail(400, "id (正の整数) が必要です");
  }

  let accounts;
  try {
    accounts = parseEtcAccounts(await resolveSecretBinding(env.ETC_ACCOUNTS));
  } catch (err) {
    return fail(503, err instanceof Error ? err.message : String(err));
  }
  // 診断ログ用にも使う読み値 (user_id は末尾 4 文字だけ)
  const userIds = accounts.map((a) => a.user_id);
  const checked = await readEtcAccountStates(userIds, (userId) => fetchEtcAccountRecord(env.RELAY, userId));
  const pick = await pickFromStates(userIds, checked);
  console.log(
    JSON.stringify({
      route: "etc-card-register",
      pick_kind: pick.kind,
      pick_user_tail: "userId" in pick ? maskUserId(pick.userId) : null,
      accounts: accounts.length,
      checked,
    }),
  );
  if (pick.kind === "none") return fail(503, CARD_REGISTER_NO_CORPORATE_MESSAGE);
  if (pick.kind === "unconfirmed") return fail(503, CARD_REGISTER_UNCONFIRMED_MESSAGE);

  const res = await env.RELAY.get(env.RELAY.idFromName(`etc-${pick.userId}`)).fetch(
    "https://relay.internal/internal/etc-card-register",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, user_id: pick.userId }),
    },
  );
  return new Response(await res.text(), {
    status: res.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `GET /etc-card/accounts` — `ETC_ACCOUNTS` の各アカウントの DO が記録した種別・ログイン後パス・
 * 機能コード一覧・最後の取得と、カード追加登録の担当 (`pick`) を返す (Refs #1287)。「ETC アカウントを
 * 取り直す」(etc-run) は 202 で受けるだけなので、結果はこれで読む。
 *
 * 関門は `/etc-card/register` と同じ `X-Alc-Proxy-Secret` の constant-time 検証 1 つ。読むだけなので
 * `ETC_CARD_REGISTER_MODE=off` でも返す。user_id は末尾 4 文字だけ (`maskUserId`)。
 */
export async function handleEtcCardAccounts(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return json(503, { error: "kintai-relay not configured" });
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return json(401, { error: "Unauthorized" });

  let userIds: string[];
  try {
    userIds = parseEtcAccounts(await resolveSecretBinding(env.ETC_ACCOUNTS)).map((a) => a.user_id);
  } catch (err) {
    return json(503, { error: err instanceof Error ? err.message : String(err) });
  }
  const states = await readEtcAccountStates(userIds, (userId) => fetchEtcAccountRecord(env.RELAY, userId));
  const pick = await pickFromStates(userIds, states);
  return json(200, {
    accounts: states,
    pick: { kind: pick.kind, user_tail: "userId" in pick ? maskUserId(pick.userId) : null },
  });
}

/**
 * `POST /etc-card/rescan` — body `{"id": number}`。ETC カード 1 行 (`waiting_run` で下 4 桁あり) の
 * 走行日を、alc の運行の一覧で車両 (下 4 桁) を絞り、運行 1 件ぶんの zip を theearth から取り直して探す (Refs #1287)。
 * cron の確認段は取り込み**直後**の zip しか見ないので、カードを登録する前に取り込んだ日は
 * これで拾い直す。**alc へは上げない** (DO の `runEtcCardRescan`)。
 *
 * 関門は `/etc-card/register` と同じ `X-Alc-Proxy-Secret` の constant-time 検証 1 つ。
 * theearth へは**行の会社** (`etc_card_scans.tenant_id`) のアカウントで入るので、担当は
 * ETC_ACCOUNTS ではなく `DTAKO_ACCOUNTS` の逆引き (`viewerCompIdsForTenant`) で決め、その会社の
 * DO (`scraper-comp-{comp_id}`、dtako の取り込みと同じキュー) へ `{id, comp_id}` だけを渡す
 * (tenant は運ばない。DO が comp_id から引いた tenant と行の tenant を照合し直す)。
 * DO は 202 で受けて後で回す。1 社でも受ければ 202、どこも受けなければ最後の DO の応答を返す。
 */
export async function handleEtcCardRescan(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  const fail = (status: number, error: string) => json(status, { error });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");
  if (resolveCardRegisterMode(env.ETC_CARD_REGISTER_MODE) === "off") return fail(503, CARD_REGISTER_OFF_MESSAGE);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, "JSON body が必要です");
  }
  const id = (body as { id?: unknown } | null)?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return fail(400, "id (正の整数) が必要です");
  }
  if (!env.DTAKO_DB) return fail(503, "DTAKO_DB が未設定です");

  const target = await findRescanTarget(env.DTAKO_DB as unknown as CardRegisterDb, id);
  if (!target) return fail(404, "探し直せる行がありません (id 違い、または走行待ちでない・下 4 桁が無い)");

  let compIds: string[];
  try {
    const raw = await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS);
    compIds = [...viewerCompIdsForTenant(parseDtakoAccounts(raw), target.tenant_id)];
  } catch (err) {
    return fail(503, err instanceof Error ? err.message : String(err));
  }
  if (compIds.length === 0) return fail(404, "この行の会社の theearth アカウントがありません (DTAKO_ACCOUNTS)");

  const accepted: string[] = [];
  let last: { status: number; text: string } = { status: 502, text: "" };
  for (const compId of compIds) {
    const res = await env.RELAY.get(env.RELAY.idFromName(`scraper-comp-${compId}`)).fetch(
      "https://relay.internal/internal/etc-card-rescan",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, comp_id: compId }),
      },
    );
    last = { status: res.status, text: await res.text() };
    if (res.status === 202) accepted.push(compId);
  }
  if (accepted.length > 0) return json(202, { accepted: true, id, comp_ids: accepted });
  return new Response(last.text, {
    status: last.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/vehicle-state-status` — 車輌動態 (`dtako_logs`) 取り込み cron の
 * **直近 1 回の結末**を comp ごとに返す (Refs #1098)。
 *
 * ## なぜ要るか
 *
 * **この cron は「取得が止まったのに誰も気づけなかった」ことで起票された。**
 * 画面 (`dtako-logs`) の最終更新時刻から逆算するしかなく、「取得が止まっている」のか
 * 「取得はできているが表示が古い」のかが割れなかった。DO が 1 件だけ持つ結末を
 * ここから読めば **1 回の POST で割れる**。
 *
 * body は `{comp_id?}`。省略時の既定は **`VEHICLE_STATE_TARGETS` が名指しした会社だけ**
 * (`DTAKO_ACCOUNTS` 全社ではない) — 対象外の会社の DO を読んでも常に `last: null` が
 * 返るだけで、**「止まっている」と「そもそも対象外」が見分けられなくなる**
 * (`handleDvrStatus` と同じ理由)。
 */
export function handleVehicleStateStatus(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  return handleDoLastRunStatus(request, env, "/cron/vehicle-state/last", async () => {
    const targetsRaw = await resolveVehicleStateTargetsRaw(
      env.DTAKO_CONFIG_KV,
      env.VEHICLE_STATE_TARGETS,
    );
    return parseVehicleStateTargets(targetsRaw).map((t) => t.comp_id);
  });
}

/**
 * `POST /kintai-relay/print-docs-status` — 印刷用 PDF (日報・ETC 明細) を alc へ送る tick の
 * **直近 1 回の結末**を comp ごとに返す (Refs ippoan/alc-app#1191)。読むだけ。
 * 母集団は車輌動態と同じ `VEHICLE_STATE_TARGETS` (同じ tick・同じ対象に相乗りしているため)。
 */
export function handlePrintDocsStatus(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  return handleDoLastRunStatus(request, env, "/cron/print-docs/last", async () => {
    const targetsRaw = await resolveVehicleStateTargetsRaw(
      env.DTAKO_CONFIG_KV,
      env.VEHICLE_STATE_TARGETS,
    );
    return parseVehicleStateTargets(targetsRaw).map((t) => t.comp_id);
  });
}

/**
 * `scraper-comp-{compId}` DO が 1 件だけ持つ「直近 1 回の結末」を読む 4 route
 * (`driver-master-status` / `dvr-status` / `vehicle-state-status` / `print-docs-status`) の共通部。
 * **読むだけ** — 同期を起動しない。
 *
 * cron の実行履歴は Cloudflare 側からしか見えず、「あの回は成功したのか」を後から
 * 確かめる術が無い。DO が持つ 1 行をここから読む。`doPath` が読む先を、
 * `resolveDefaultCompIds` が「comp_id 省略時の母集団」を決める — **母集団は
 * cron ごとに違う**ので注入する (乗務員マスタは DTAKO_ACCOUNTS 全社、DVR は
 * DVR_TARGETS だけ、車輌動態は VEHICLE_STATE_TARGETS だけ)。
 */
async function handleDoLastRunStatus(
  request: Request,
  env: RelayWorkerEnv,
  doPath: string,
  resolveDefaultCompIds: () => Promise<string[]>,
): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: { comp_id?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }
  const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";

  let compIds: string[];
  if (compId) {
    compIds = [compId];
  } else {
    try {
      compIds = await resolveDefaultCompIds();
    } catch (err) {
      // 設定が壊れているのを「1 社も無い」と同じ顔にしない (Refs #944 の分類)。
      return fail(503, err instanceof Error ? err.message : String(err));
    }
  }

  // **1 社ずつ順に読む** — 読むだけなので theearth は叩かないが、DO を跨いで
  // 並べても得が無い (件数が 2 社)。
  const results: Array<{ comp_id: string; last: unknown; error?: string }> = [];
  for (const target of compIds) {
    try {
      const id = env.RELAY.idFromName(`scraper-comp-${target}`);
      const res = await env.RELAY.get(id).fetch(`https://relay.internal${doPath}`);
      const text = await res.text();
      if (!res.ok) {
        results.push({ comp_id: target, last: null, error: `HTTP ${res.status}: ${text.slice(0, 200)}` });
        continue;
      }
      const parsed = JSON.parse(text) as { last?: unknown };
      results.push({ comp_id: target, last: parsed.last ?? null });
    } catch (err) {
      results.push({
        comp_id: target,
        last: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return new Response(JSON.stringify({ results }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** `netprint-targets` の 2 route が共通で使う関門。secret 未設定は 503、
 * 呼び出し元の proof 不一致は 401、KV が書けない形なら 503 (Refs #874 の 12)。
 * 通れば書き込み可能な KV binding を返す。 */
async function guardNetprintTargets(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response | { kv: { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> } }> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  const kv = asWritableConfigKv(env.DTAKO_CONFIG_KV);
  if (!kv) return fail(503, "DTAKO_CONFIG_KV binding が未設定です");
  return { kv };
}

/**
 * `GET /kintai-relay/netprint-targets` — 日報 netprint の通知先設定を読む
 * (Refs #874 の 12)。応答は KV `netprint_targets` の**生 JSON 配列**、キーが
 * 無ければ `[]`。
 *
 * **plain 変数 (`NETPRINT_TARGETS`) には落とさない** — cron 経路の
 * `resolveNetprintTargetsRaw` は KV → plain 変数の順に見るが、**画面が編集するのは
 * KV の値だけ**なので、KV が空のときに変数の値を見せると「保存したのに一覧が
 * 変わらない」(実は変数の値を見ている) が起きる。読む場所と書く場所は必ず揃える。
 *
 * 中身の検証 (宛先の排他・Uuid) はここではしない — 不正な値が入っていても
 * **画面に出して直せる**方が、500 で読めなくするより運用が進む。落とすのは保存時
 * (`PUT`) で、そちらは cron と同じ規則で弾く。
 */
export async function handleNetprintTargetsGet(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  const guarded = await guardNetprintTargets(request, env);
  if (guarded instanceof Response) return guarded;

  const json = (status: number, body: string) =>
    new Response(body, {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  let raw: string | null;
  try {
    raw = await guarded.kv.get(NETPRINT_TARGETS_KV_KEY);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ netprint_targets: "kv-get-error", error: detail }));
    return json(503, JSON.stringify({ error: `KV の読み取りに失敗しました: ${detail}` }));
  }
  try {
    // JSON 配列であることだけ確認する (cron と同じ `parseNetprintTargets`)。
    // 壊れた値をそのまま画面へ流すと `res.json()` が理由の無い失敗になるため。
    parseNetprintTargets(raw ?? undefined);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return json(500, JSON.stringify({ error: detail }));
  }
  return json(200, raw && raw.trim() !== "" ? raw : "[]");
}

/**
 * `PUT /kintai-relay/netprint-targets` — 日報 netprint の通知先設定を保存する
 * (Refs #874 の 12)。body は KV に入るのと同じ **JSON 配列**
 * `[{branch_cd, channel_id | recipient_id, branch_name?}, ...]` で、**全体置き換え**。
 *
 * 検証は `validateNetprintTargetsPayload` = cron 経路と同じ部品。不正なら 400 に
 * 理由 (何件目のどの営業所か) を載せて**KV は一切触らない** — 一部だけ書けた状態を
 * 作らないため。保存するのは正規化後の値 (知らないキーを KV に溜めない)。
 */
export async function handleNetprintTargetsPut(
  request: Request,
  env: RelayWorkerEnv,
): Promise<Response> {
  const guarded = await guardNetprintTargets(request, env);
  if (guarded instanceof Response) return guarded;

  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const raw = await request.text();
  const validation = validateNetprintTargetsPayload(raw);
  if (!validation.ok) return fail(400, validation.error);

  const normalized = JSON.stringify(validation.targets);
  try {
    await guarded.kv.put(NETPRINT_TARGETS_KV_KEY, normalized);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ netprint_targets: "kv-put-error", error: detail }));
    return fail(503, `KV への保存に失敗しました: ${detail}`);
  }
  console.log(JSON.stringify({ netprint_targets: "put", count: validation.targets.length }));
  return new Response(JSON.stringify({ ok: true, targets: validation.targets }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * `POST /kintai-relay/netprint-run` — 運転日報の netprint 登録 + LINE WORKS 通知を
 * cron (JST 6:30) を待たずに 1 回走らせる (Refs #874)。
 *
 * body は全部省略可
 * `{date?, branch_cd?, channel_id?, recipient_id?, branch_name?, operation_no?, comp_id?}`:
 * - `date` 省略で**前日 (JST)** = cron と同じ対象日。指定は `YYYY-MM-DD`
 * - `branch_cd` + 宛先 (`channel_id` か `recipient_id` の**どちらか一方**) を
 *   **揃えて**渡すとその 1 件だけ走る (`NETPRINT_TARGETS` を触らずに試験用の宛先へ
 *   流せる)。片方だけ / 宛先の両方指定は 400
 * - どちらも省略で `NETPRINT_TARGETS` の全 target = cron と同じ動き
 * - `operation_no` (22 桁数字) で**その 1 運行だけ**にする (Refs #913)。営業所で
 *   絞った後にもう一段掛かるので、通知先の解決は変わらない (単独指定なら
 *   `NETPRINT_TARGETS` のまま)。**一致した営業所だけ処理し、無い営業所は skip**。
 *   **どの営業所にも無かったときだけ 400** — 通知は 1 通も出さずに理由だけ返す
 *   (「運行はありませんでした」を実在の担当者へ送らないため)
 * - `comp_id` 省略時は `KINTAI_COMP_ID` (他の `/kintai-relay/*` と同じ)
 *
 * **cron と同じ DO route (`/cron/netprint`) を叩く** — 実機確認が「cron でだけ
 * 通る道」にならないようにするため。認証は他の `/kintai-relay/*` と同じ
 * `X-Alc-Proxy-Secret` の constant-time 検証。
 *
 * **応答は同期** (netprint の status poll 完了まで待つので数分かかりうる)。
 * 各 target の結果 (`ok` / `detail` / 予約番号は DO 側 detail に載る) を返す。
 */
export async function handleNetprintRun(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: {
    date?: unknown;
    branch_cd?: unknown;
    channel_id?: unknown;
    recipient_id?: unknown;
    branch_name?: unknown;
    operation_no?: unknown;
    comp_id?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }

  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  // KV (`netprint_targets`) の読み取り失敗は **plain 変数に落とさず loud fail**
  // (`resolveKvConfigRaw` の方針)。古い変数の値で走ると意図しない宛先へ日報が飛ぶ。
  // 下の JSON 不正とは原因も直し方も違うので、tag を分けて別々に catch する。
  let targetsRaw: string;
  try {
    targetsRaw = await resolveNetprintTargetsRaw(env.DTAKO_CONFIG_KV, env.NETPRINT_TARGETS);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ netprint_run: "targets-kv-error", error: detail }));
    return fail(503, `NETPRINT_TARGETS (KV) の読み取りに失敗しました: ${detail}`);
  }

  let plan;
  try {
    plan = planNetprintRun(body, targetsRaw, yesterdayJst(new Date()));
  } catch (err) {
    // NETPRINT_TARGETS の JSON 不正 (CronConfigError)。cron 側と同じく loud fail —
    // 手動実行では応答にも理由を載せる (叩いた人がその場で直せるように)。
    const detail = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ netprint_run: "targets-config-error", error: detail }));
    return fail(503, detail);
  }
  if ("error" in plan) return fail(400, plan.error);

  const results = await dispatchNetprintTargets(compId, plan.targets, plan.date, plan.operationNo, async (doKey, path, doBody) => {
    const id = env.RELAY.idFromName(doKey);
    const res = await env.RELAY.get(id).fetch(`https://relay.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(doBody),
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  });
  // `operation_no` 指定時の DO の 400 は**「その営業所にその運行が無い」だけ**
  // (body の検証はここで済ませてから DO を呼ぶので、他の 400 は起こらない)。
  // これは失敗ではなく **skip** — 営業所を 2 つ設定してあれば片方に無いのは当たり前で、
  // そこで全体を落とすと**もう一方で出せたはずの日報まで出なくなる** (Refs #913)。
  const rows = results.map((r) => ({
    ...r,
    skipped: plan.operationNo !== "" && r.status === 400,
  }));
  for (const row of rows) {
    const line = JSON.stringify({ netprint_run: "manual", date: plan.date, ...row });
    // skip は「探して無かった」だけなので error にしない (Tail の error を汚さない)。
    if (row.ok || row.skipped) console.log(line);
    else console.error(line);
  }
  const handled = rows.filter((r) => !r.skipped);
  if (handled.length === 0) {
    // どの営業所にも無かった ⇒ 直すのは呼んだ人の入力 (日付か運行NO の取り違え)。
    // **502 に丸めない** — theearth も netprint も壊れていないのに「また落ちた」と
    // 読まれ、無関係な所を調べさせることになる。
    return new Response(JSON.stringify({ ok: false, date: plan.date, results: rows }), {
      status: 400,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  const ok = handled.every((r) => r.ok);
  return new Response(
    JSON.stringify({ ok, date: plan.date, results: rows }),
    {
      status: ok ? 200 : 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    },
  );
}

/**
 * `POST /kintai-relay/scrape` — **読取日を名指しで取り直す** (Refs
 * ohishi-exp/rust-ichibanboshi#205 の 42)。
 *
 * body は `{dates: ["YYYY-MM-DD", ...], comp_id?}`。**`dates` は必須**で、
 * 既定値を作らない (`scrape-dispatch.ts` の docs — 取り込みは `has_kudgivt` を
 * 一旦 `FALSE` に戻すので、要らない日を巻き込むと運行が読み取り側から消える)。
 *
 * **応答は「受理した」までしか言わない。** `/cron/dtako` は 202 を返して非同期に
 * 走るので、結果は `GET /kintai-relay/scrape-history` で別に見る。
 * 認証・設定の関門は `/kintai-relay/run` と同じ (`X-Alc-Proxy-Secret`)。
 */
async function handleScrapeDispatch(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  let body: { dates?: unknown; comp_id?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "body must be JSON");
  }
  if (!Array.isArray(body.dates) || body.dates.length === 0) {
    return fail(400, "dates (YYYY-MM-DD の配列) は必須です");
  }
  const compId =
    (typeof body.comp_id === "string" && body.comp_id.trim()) || (env.KINTAI_COMP_ID ?? "").trim();
  if (!compId) return fail(503, "comp_id が解決できません");

  const plan = planScrapeDispatch(body.dates);
  if (plan.dates.length === 0) {
    return fail(400, `YYYY-MM-DD として読める日付がありません: ${plan.invalid.join(", ")}`);
  }

  const dispatched = await dispatchScrapeDates(compId, plan.dates, async (doKey, path, payload) => {
    const id = env.RELAY.idFromName(doKey);
    const res = await env.RELAY.get(id).fetch(`https://relay.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  });
  console.log(JSON.stringify({ scrape_dispatch: compId, dates: plan.dates.length }));

  return new Response(
    JSON.stringify({
      comp_id: compId,
      // **ここが一番大事** — 受理は完了ではない
      note:
        "**受理しただけで、まだ結果は出ていません。** スクレイプは非同期に走ります。" +
        "結果 (status / split_failed) は GET /kintai-relay/scrape-history で確認してください。",
      dispatched,
      accepted_dates: dispatched.filter((d) => d.accepted).map((d) => d.date),
      failed_dates: dispatched.filter((d) => !d.accepted).map((d) => d.date),
      // 黙って切らない
      truncated_dates: plan.truncated,
      invalid_dates: plan.invalid,
      max_dates_per_call: MAX_SCRAPE_DATES,
    }),
    { status: 202, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
  );
}

/**
 * `GET /kintai-relay/scrape-history?limit=` — 取り直しの**結果**を alc から引く
 * (Refs #205 の 42)。配布 (`POST /kintai-relay/scrape`) とは別の口。
 */
async function handleScrapeHistory(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const compId = (env.KINTAI_COMP_ID ?? "").trim();
  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!compId || !proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  const accountsRaw = await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS);
  let accounts: unknown = null;
  try {
    accounts = JSON.parse(accountsRaw || "null");
  } catch {
    accounts = null;
  }
  const tenantId = tenantForCompId(accounts, compId);
  if (!tenantId) return fail(503, "tenant not resolved from dtako_accounts");

  const params = new URL(request.url).searchParams;
  const raw = params.get("limit");
  const parsed = raw === null ? DEFAULT_HISTORY_LIMIT : Number.parseInt(raw, 10);
  const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 200) : DEFAULT_HISTORY_LIMIT;

  // ★ 履歴は alc の **tenant (data) 経路**。`alc-internal-proxy` は data 経路を
  // 意図的に弾くので通らない (#933)。auth-worker の **RPC entrypoint** 越しに叩く
  // (#950) — 名前付きメソッドは service binding からしか呼べないので credential が
  // 要らない。**binding が無ければ黙らずその旨を返す。**
  let rpc: AlcTenantDataForwarder;
  try {
    rpc = requireAlcTenantForwarder(env.AUTH_WORKER_RPC);
  } catch (err) {
    return fail(503, err instanceof Error ? err.message : String(err));
  }

  let history: unknown;
  try {
    history = await fetchScrapeHistory({ tenantId, limit }, rpc);
  } catch (err) {
    return fail(502, err instanceof Error ? err.message : String(err));
  }

  // **`split_failed` だけでは足りない。** date_from/date_to をもらえたら
  // `has_kudgivt = FALSE` が残っているかを alc の etags から直接数える
  // (`scrape-dispatch.ts` の fetchUnsplit の docs)。もらえなければ **null** —
  // 「残っていない」と「見ていない」を混ぜない
  const dateFrom = params.get("date_from");
  const dateTo = params.get("date_to");
  let unsplitTotal: number | null = null;
  let unsplit: unknown[] = [];
  let unsplitError: string | null = null;
  if (isValidDate(dateFrom) && isValidDate(dateTo)) {
    try {
      const got = await fetchUnsplit({ tenantId, dateFrom, dateTo }, rpc);
      unsplitTotal = got.unsplit_total;
      unsplit = got.unsplit;
    } catch (err) {
      // **観測が落ちても履歴は返す。** ただし黙らない
      unsplitError = err instanceof Error ? err.message : String(err);
    }
  }

  return new Response(
    JSON.stringify({
      limit,
      split_failed: countSplitFailed(history),
      // **null は「見ていない」** (date_from / date_to が無い、または引けなかった)
      unsplit_total: unsplitTotal,
      unsplit,
      unsplit_error: unsplitError,
      // **十分条件ではない** ことを応答自身に書く
      note:
        "split_failed が 0 でも has_kudgivt = FALSE が残ることがあります " +
        "(alc の update_has_kudgivt が当たらなくても Ok(0) を返すため)。" +
        "必要条件であって十分条件ではありません。" +
        "確実に確かめるには date_from / date_to を渡して unsplit_total を見てください " +
        "(null は「残っていない」ではなく「見ていない」)。",
      history,
    }),
    { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
  );
}

/** `dtako_accounts` から重複無しの comp_id 一覧を取る。空 / comp_id を持たない行は
 * 無視する (`tenantForCompId` と同じ規約)。 */
function compIdsOf(accounts: unknown): string[] {
  if (!Array.isArray(accounts)) return [];
  const seen = new Set<string>();
  for (const a of accounts) {
    if (typeof a !== "object" || a === null) continue;
    const compId = (a as { comp_id?: unknown }).comp_id;
    if (typeof compId === "string" && compId.trim()) seen.add(compId.trim());
    else if (typeof compId === "number") seen.add(String(compId));
  }
  return [...seen];
}

/**
 * `GET /kintai-relay/scrape-progress?comp_id=` — `/cron/dtako` (無人実行) の
 * 進捗を DO から直接引く (Refs #205-43)。scrape-history (alc 側、ブラウザ経路
 * しか書かないので無人実行は載らない) とは別の口。
 *
 * **DO は comp_id ごとの instance** なので、`comp_id` を渡さなければ
 * `dtako_accounts` に載っている**全社ぶん**を返す — 「片方しか見ていないのに
 * 全部に見える」形を避けるため、常にどの comp のものかを応答に残す。
 */
async function handleScrapeProgress(request: Request, env: RelayWorkerEnv): Promise<Response> {
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });

  const proxySecret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!proxySecret) return fail(503, "kintai-relay not configured");
  const caller = request.headers.get("X-Alc-Proxy-Secret") ?? "";
  if (!constantTimeEquals(caller, proxySecret)) return fail(401, "Unauthorized");

  const accountsRaw = await resolveDtakoAccountsRaw(env.DTAKO_CONFIG_KV, env.DTAKO_ACCOUNTS);
  let accounts: unknown = null;
  try {
    accounts = JSON.parse(accountsRaw || "null");
  } catch {
    accounts = null;
  }

  const requested = new URL(request.url).searchParams.get("comp_id")?.trim();
  const compIds = requested ? [requested] : compIdsOf(accounts);
  if (compIds.length === 0) {
    return fail(503, "comp_id が解決できません (dtako_accounts が空、または comp_id を指定してください)");
  }

  const comps = await Promise.all(
    compIds.map(async (compId) => {
      const id = env.RELAY.idFromName(`scraper-comp-${compId}`);
      try {
        const res = await env.RELAY.get(id).fetch("https://relay.internal/cron/dtako/progress");
        const text = await res.text();
        if (!res.ok) return { comp_id: compId, error: `status ${res.status}: ${text.slice(0, 200)}` };
        return { comp_id: compId, ...(JSON.parse(text) as Record<string, unknown>) };
      } catch (err) {
        return { comp_id: compId, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  return new Response(JSON.stringify({ comps }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
