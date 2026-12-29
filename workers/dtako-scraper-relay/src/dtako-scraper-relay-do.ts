/**
 * DtakoScraperRelayDO — browser の scrape-trigger WebSocket を受け、2通りの経路の
 * いずれかで dtako 運行ログの CSV (csvdata.zip) を取得する Durable Object。
 *
 * - `SCRAPER_MODE=vpc-relay` (デフォルト、既存挙動): Kagoya VPS 上の dtako-scraper
 *   (`/scrape/ws`、chromiumoxide ヘッドレス Chrome) に Workers VPC binding 経由で
 *   中継する。dtako-scraper は VPS の `127.0.0.1:8081` にしか bind されておらず、
 *   GCP Cloud Run からは到達不可能なため、front (nuxt-dtako-admin, 既に Worker) が
 *   既存の `kagoya_tunnel` へ Workers VPC binding (beta) で直接到達してこの relay
 *   を持つ。
 * - `SCRAPER_MODE=http` (ohishi-exp/dtako-scraper#22 のブラウザレス化): Chromium を
 *   使わず、この DO 自身が theearth-np.com に素の `fetch()` でログイン + CSV
 *   ダウンロードを行う (`./theearth-client.ts`)。DO を `comp_id` 単位で
 *   `idFromName` するため (`index.ts` 参照)、同一企業への並列リクエストは自然に
 *   直列化される (issue #22 の設計どおり)。取得した zip は `ctx.storage` に一時
 *   保存し、`/scraper-zip/:compId/:requestId` で 1 回だけダウンロードできる。
 *
 * browser ──WS (Hibernatable)──> このDO ──(vpc-relay: WS / http: fetch)──> upstream
 *
 * 認証: browser から渡された auth-worker JWT を `/auth/introspect` で検証する
 * (nuxt-items の ItemsSyncDO と同型)。tenant 突き合わせは不要 (auth-decision.ts 参照)。
 *
 * hibernation について: vpc-relay 経路は上流の素の WebSocket を保持する間 DO が
 * 常に active になる。http 経路は `ctx.waitUntil` でスクレイプ完了まで active を
 * 維持する。browser 側だけ Hibernatable API を使うのは、org 標準の「DO の WS は
 * 必ず Hibernatable API 経由」を満たすため。
 *
 * auth-worker 呼び出しは全て `AUTH_WORKER` service binding 経由 (Worker→Worker
 * in-process fetch、素の公開 fetch より低遅延)。SCRAPER_MODE=http で取得した zip の
 * rust-alc-api 自動アップロードも、device pairing (device JWT) ではなく
 * `/alc-internal-proxy/api/upload` (shared-secret 経路、`./alc-internal-upload.ts`)
 * を使う — この DO はブラウザ JWT を持たない server-to-server caller で、かつ
 * `comp_id` は複数 tenant にまたがりうるため、tenant は DTAKO_ACCOUNTS (comp_id ->
 * tenant_id) から解決した値を明示 X-Tenant-ID として渡す (Refs
 * ohishi-exp/dtako-scraper#22, ippoan/rust-alc-api#434)。
 */
import { DurableObject } from "cloudflare:workers";
import { EmailMessage } from "cloudflare:email";
import { decideRelayAuth, type IntrospectResult } from "./auth-decision";
import { PromiseQueue } from "./promise-queue";
import {
  createCookieJar,
  DEFAULT_REQUEST_TIMEOUT_MS,
  downloadCsvZip,
  login,
  scrapeViaHttp,
  TheearthClientError,
  TheearthNotZipError,
  TheearthPageMismatchError,
  type CookieJar,
  type LoginResult,
  type TheearthEvidence,
} from "./theearth-client";
import {
  getViaAlcInternalProxy,
  parseAlcUploadResponse,
  recalcPendingViaAlcInternalProxy,
  uploadDtakoZipViaAlcInternalProxy,
  type AlcUploadOutcome,
  type RecalcPendingResult,
} from "./alc-internal-upload";
import {
  EtcMeisaiClientError,
  EtcMeisaiNoUsageError,
  EtcMeisaiNotCsvError,
  etcLogin,
  registerEtcCard,
  resolveScrapeMonthAnchor,
  scrapeEtcCsv,
  type EtcSession,
  type ScrapeMonthTarget,
} from "./etc-meisai-client";
import {
  buildCardRegisterEmail,
  buildRunConfirmEmail,
  CARD_REGISTER_OFF_MESSAGE,
  decodeCsvBytes,
  maskCardNumber,
  maskUserId,
  ETC_ACCOUNT_TYPE_PATH,
  ETC_ACCOUNT_TYPE_STORAGE_KEY,
  ETC_LAST_SCRAPE_STORAGE_KEY,
  ETC_LOGIN_PATH_STORAGE_KEY,
  ETC_MENU_FUNCCODES_STORAGE_KEY,
  fetchEtcAccountRecord,
  parseEtcAccountRecord,
  pickFromStates,
  readEtcAccountStates,
  resolveCardRegisterMode,
  type EtcAccountRecord,
  countRunConfirmKinds,
  type RunConfirmOutcome,
} from "./etc-card-register";
import { readZipFile } from "./zip-entry";
import { driver0MailLines, findDriver0Runs } from "./driver0-alert";
import {
  confirmRunsFromTollCsv,
  rescanNoteText,
  rescanRunsForRow,
  writeRescanNote,
  type RescanOutcome,
  RESCAN_ALARM_BUDGET_MS,
  runCardRegistrations,
  type CardRegisterDb,
  type CardRegisterReport,
  type CardRegisterTarget,
} from "./etc-card-register-run";
import { CronConfigError, DTAKO_DAILY_ORIGIN, etcCsvKey, parseDtakoAccounts, parseEtcAccounts, resolveDtakoAccountsRaw, resolveKvConfigRaw, resolveSecretBinding, type DtakoAccountEntry, type EtcAccountEntry } from "./cron";
import {
  buildScrapeHistoryEntries,
  expandScrapeDateRange,
  recordScrapeHistoryLoud,
  resolveHistoryTenantId,
  type CronScrapeOutcome,
} from "./scrape-history-record";
import {
  ALC_TENANT_RPC_MISSING,
  requireAlcTenantForwarder,
  unwrapAlcTenantData,
  type AlcTenantDataForwarder,
} from "./alc-tenant-rpc";
import {
  buildVehicleHealthMail,
  loadVehicleHealthReport,
  type VehicleHealthReport,
} from "./vehicle-health-report";
import {
  chunkUpsertItems,
  countRetired,
  fetchDriverMaster,
  isRetiredDriver,
  mergeUpsertResults,
  parseDriverMasterUpsertResult,
  toUpsertItems,
} from "./theearth-driver-master-client";
import {
  buildLicenseExpiryEmail,
  buildLicenseExpirySnapshot,
  licenseDriversOf,
  parseLicenseUntil,
  reselectLicenseExpiry,
  withoutDrivers,
  todayJst,
  type LicenseExpirySnapshot,
} from "./license-expiry-mail";
import {
  attachRetireDates,
  fetchIchibanDepartments,
  fetchIchibanEmployees,
  MAX_RETIRE_DATE_ONLY_ITEMS,
  readRetireDatesUpdated,
  retireDatesOutsideItems,
  withDepartments,
  type RetireDateOnlyItem,
} from "./ichiban-retire-dates";
import type { DriverMasterUpsertResult } from "./theearth-driver-master-client";
import { fetchVehicleMasterCsv } from "./theearth-vehicle-master-client";
import { postScrapeHistory, scrapeJobKey } from "./scrape-dispatch";
import { buildOperationZipPayload, listZipEntryNames } from "./operation-zip";
import { recalculateBeforeFetch } from "./theearth-recalculate";
import { decideRelogin, isEntryReusable, type LoginSessionEntry } from "./theearth-login-session";
import {
  DtakoReimportError,
  DtakoReimportPushUncertainError,
  DTAKO_AUTOLOAD_PATH,
  DTAKO_AUTOLOAD_PENDING_PATH,
  isUnkoNoAcceptable,
  runDtakoReimport as runDtakoReimportPure,
  type DtakoReimportDeps,
} from "./dtako-reimport";
import {
  DtakoAlcUploadError,
  assertZipReadyForAlcUpload,
  runDtakoAlcUpload as runDtakoAlcUploadPure,
  type DtakoAlcUploadDeps,
} from "./dtako-alc-upload";
import {
  BatchTooLargeError,
  assertBatchSizeWithinLimit,
  parseDtakoAlcUploadRequest,
  parseDtakoReimportRequest,
  parseOperationZipRequest,
  runBatchSequential,
  type DtakoAlcUploadItem,
  type DtakoReimportItem,
  type OperationZipItem,
} from "./cron-batch";
import { pickOnpremUnkoNoFromDayEvents } from "./dtako-day-events-lookup";
import { pickDayOperationsList } from "./dtako-day-operations-list";
import { pickOnpremMonthOperations } from "./onprem-month-operations";
import { analyzeNet780, buildHighwayIndex, net780FilesFromZip, type Net780Analysis, type WayTrack } from "./net780-analysis";
import {
  countByDay,
  jstDaysAgo,
  NET780_WATCH_BUDGET_MS,
  NET780_WATCH_DAYS,
  NET780_WATCH_MAX_ATTEMPTS,
  NET780_WATCH_ZIP_DAYS,
  net780WatchDays,
  type Net780WatchOperation,
  pickWatchOperations,
} from "./net780-watch";
import highways from "./highways.json";
import { net780Edits, pickOperationEvents } from "./net780-edits";
import freeRoads from "./free-roads.json";
import { type LimitRoad, matchLimits, type PointLimit, tileOf } from "./net780-limits";
import { type JudgedRoads, markWays } from "./net780-remember";
import { decidedLines, type MarkedTrack, type MarkKey, parseRoadDecision, type RoadDecision, roadsToDecide, type RoadToDecide, sameMark } from "./net780-roads";
import { parseNet780Review, type Net780Review } from "./net780-review";
import {
  annotateFoldStaleness,
  clearRunningPointer,
  etcCardRescanJobKey,
  MAX_SCRAPE_JOB_RECORDS,
  migrateLegacyScrapeJobsOnce,
  reapStaleFolds,
  countFoldStates,
  popNextScrapeQueueItem,
  pushScrapeQueueItem,
  recordEtcConfirm,
  recordFoldProgress,
  recordScrapeJob,
  recoverOrphan,
  SCRAPE_JOB_KEY_PREFIX,
  SCRAPE_JOB_ORDER_KEY,
  SCRAPE_QUEUE_KEY,
  setRunningPointer,
  hasNet780Watch,
  type QueuedEtcCardRescanItem,
  type QueuedNet780WatchItem,
  type QueuedScrapeItem,
  type ScrapeJobEtcConfirmPatch,
  type ScrapeJobFoldPatch,
  type ScrapeJobRecord,
} from "./scrape-queue";
import {
  buildDeps,
  decideFoldTrigger,
  foldMonth,
  judgeFoldScope,
  checkKyuyoAccess,
  FOLD_PAGE_MAX_DRIVERS,
  monthsCoveredByRange,
  kintaiChangeLogInputError,
  relayKintaiChangeLog,
  relayKintaiDaySummaries,
  relayKintaiAlcEvents,
  kintaiRestStartWriter,
  putKintaiRestStartOverrides,
  relayKintaiShiftOverlaps,
  relayWageRangeGet,
  relayWageSnapshotPut,
  relayKintaiRecalc,
  relayKintaiStaleMonths,
  relayKintaiUnkoGaps,
  relayKintaiWindow,
  type FoldTriggerDecision,
  type KintaiAutoloader,
  type KintaiReader,
  type KintaiWorkerScope,
  type KintaiRelayDeps,
  type KyuyoAuthorizer,
  KINTAI_WORKER_BASE,
  kintaiAutoloader,
  relayKintaiWrite,
  DTAKO_CARS_PATH,
  DTAKO_MAKECSV_PATH,
  kintaiReader,
  kintaiWorkerScope,
  kintaiRelayFailStatus,
  readKintaiWriteToken,
} from "./kintai-relay";
import { buildScrapeErrorArtifact } from "./scrape-error-artifact";
import {
  buildScrapeErrorListing,
  buildScrapeErrorObjectPayload,
  parseScrapeErrorListRequest,
  parseScrapeErrorObjectRequest,
  SCRAPE_ERROR_MAX_OBJECT_BYTES,
  scrapeErrorListPrefix,
} from "./scrape-error-reader";
import {
  allowedViewerComps,
  canRunLitigationUpload,
  compIdsInSameTenant,
  devViewerCompIds,
  isR2OnlyRestraintPath,
  VIEWER_COMPS_PATH,
} from "./restraint-viewer-auth";
import {
  buildKintaiDiff,
  buildKintaiDiffCacheSnapshot,
  deriveOpeNoFromUnkoNo,
  kintaiDiffCacheR2Paths,
  parseKintaiDiffCacheSnapshot,
  pickRecalcObservations,
  pickRestDiffGuarantee,
  type KintaiDiffCacheSnapshot,
  type KintaiDiffObservations,
  type KintaiDiffResult,
} from "./kintai-diff";
import { needsTheearthQueue } from "./restraint-queue";
import { UpstreamMemo } from "./upstream-memo";
import { measurePhase, PhaseTimer, phaseTimingLogLine } from "./phase-timing";
import {
  cacheDoNameForEmail,
  CacheStateTracker,
  gunzipText,
  gzipText,
  LocalUpstreamCache,
  parseVersionResponse,
  UpstreamCache,
  type CacheKind,
  type UpstreamCacheClient,
} from "./upstream-cache";
import { etagMatches, weakEtag } from "./http-etag";
import {
  buildDvrSearchKey,
  dvrDataUrl,
  DvrSearchParamError,
  getDvrMasters,
  getDvrNotifications,
  getVehicleLogTrack,
  getVehicleLogTrackRaw,
  getVehicleStates,
  getVehicleStatesRaw,
  mapVehicleStateRow,
  openDvrFileStream,
  requestDvrDownloadPath,
  requestDvrFileTransfer,
  requestDvrFileTransferMulti,
  searchDvrData,
  VenusSessionExpiredError,
  type DvrSearchParams,
} from "./theearth-venus-client";
// DVR cron (10 分おき) が rust-alc-api へ渡すぶんの pure ロジック (Refs #1094)。
// theearth 側は上の theearth-venus-client、rust への送信は alc-internal-upload の
// `sendViaAlcInternalProxy` に閉じている — ここは配線だけ。
import {
  DVR_MAX_FILES_PER_RUN,
  DVR_NOTIFICATION_WINDOW_HOURS,
  DVR_STALE_ALERT_HOURS,
  getStoredDvrFile,
  judgeDvrStaleness,
  planDvrFileWork,
  postDvrNotifications,
  putDvrFile,
  selectRecentDvrNotifications,
  toDvrIngestItems,
} from "./dvr-ingest";
// 車輌動態 (dtako_logs) cron が rust-alc-api へ渡すぶんの pure ロジック (Refs #1098)。
// DVR と同じ 10 分 cron に相乗りする (`VEHICLE_STATE_CRON` の doc 参照)。
import {
  ingestVehicleStates,
  VEHICLE_STATE_ALL_BRANCHES,
  type DtakoLogsBulkOutcome,
} from "./vehicle-state-ingest";
// 1 台の 1 日分の動態を履歴から取り直して dtako_logs に足す口 (Refs ippoan/alc-app#1214)。
import {
  parseVehicleNo,
  runVehicleLogBackfill,
  type VehicleLogBackfillLastRun,
} from "./vehicle-log-backfill";
// theearth ログインセッション (dvr-api / daily-report-api 共通、Refs #233):
// routing 解決・レコード検証・token 生成 / Bearer token 抽出は theearth-session.ts
// が唯一の実装元 (かつての dvr-session.ts / report-session.ts ラッパーは統合済み)。
import {
  extractBearerToken,
  generateSessionToken,
  isTheearthSessionValid,
  resolveTheearthRouting,
  THEEARTH_SESSION_TTL_MS,
  type TheearthRouting,
  type TheearthSessionRecord,
} from "./theearth-session";
import {
  applyMinWageToWageMaster,
  checkWageInvariants,
  computeWageRow,
  isAuditedWageMaster,
  normalizeAllowanceRateMaster,
  normalizeMinWageMaster,
  normalizeSalaryItemConfig,
  normalizeWageConfig,
  normalizeWageMaster,
  upsertWageMasterFromCsv,
  WageMasterError,
  type MinWageMaster,
  type WageConfig,
  type WageMaster,
  type WageMasterName,
} from "./restraint-wage";
import {
  MHLW_NATIONAL_LIST_URL,
  MHLW_REVISION_INDEX_URL,
  MinWageImportError,
  PREFECTURES,
  findRevisionXlsxHref,
  mergeMinWageRows,
  parseMhlwNationalList,
  parseMhlwRevisionHistory,
  readXlsxParts,
  type MinWageImportRow,
} from "./min-wage-import";
import { branchByDriverCdAt, buildBranchGroups, resolveBranchPrefecture } from "./branch-prefecture";
import {
  respondAnnualReport,
} from "./min-wage-annual-report";
import { renderPdf } from "./pdf-render";
import {
  buildCompMapResponse,
  buildEmployeeMasterResponse,
  buildEmployeeMasterWriteStatements,
  EmployeeMasterError,
  normalizeEmployeeMasterPutBody,
  payKubunByDriverCdAt,
  resolveAttrsAt,
  type CompPayrollMapD1Row,
  type EmployeeAttrD1Row,
  type EmployeeD1Row,
} from "./employee-master";
import {
  buildHolidayWorkResponse,
  buildHolidayWorkWriteStatements,
  buildNightShiftResponse,
  buildNightShiftWriteStatements,
  buildWorkScheduleResponse,
  buildWorkScheduleWriteStatements,
  normalizeHolidayWorkPutBody,
  normalizeNightShiftPutBody,
  normalizeWorkSchedulePutBody,
  WorkScheduleError,
  type HolidayWorkD1Row,
  type NightShiftD1Row,
  type WorkScheduleD1Row,
  scopeByDriverCdAt,
  buildHolidayWorkIndex,
  buildNightShiftIndex,
  workScheduleMinutesResolver,
} from "./work-schedule";
import {
  buildLitigationCaseGetStatement,
  buildLitigationCaseListResponse,
  buildLitigationCaseListStatement,
  buildLitigationCaseUpsertStatement,
  extractCaseId,
  LitigationCaseError,
  normalizeLitigationCaseInput,
  parseLitigationCaseRow,
  type LitigationCaseD1Row,
} from "./litigation-case";
import {
  buildLitigationCheckListResponse,
  buildLitigationCheckListStatement,
  buildLitigationCheckUpsertStatement,
  normalizeLitigationCheckPut,
  type LitigationCheckD1Row,
} from "./litigation-check";
import {
  buildLitigationCaseMoveToDeletedStatements,
  buildLitigationCaseRestoreStatements,
  buildLitigationDeletedCaseGetStatement,
  buildLitigationDeletedCaseListResponse,
  buildLitigationDeletedCaseListStatement,
  buildLitigationExpiredCaseListStatement,
  buildLitigationExpiredCasePurgeStatements,
  buildLitigationExpiredVersionListStatement,
  buildLitigationOutputFileCountStatement,
  buildLitigationOutputFileGetStatement,
  buildLitigationOutputFileListStatement,
  buildLitigationOutputFileUpsertStatement,
  buildLitigationOutputR2Key,
  buildLitigationOutputVersionFileListStatement,
  buildLitigationOutputVersionGetStatement,
  buildLitigationOutputVersionId,
  buildLitigationOutputVersionInsertStatement,
  buildLitigationOutputVersionListResponse,
  buildLitigationOutputVersionListStatement,
  buildLitigationOutputVersionPurgeStatements,
  buildLitigationOutputVersionResponse,
  isLitigationAdminRoute,
  isLitigationOutputTooLarge,
  LITIGATION_ADMIN_FORBIDDEN,
  LITIGATION_OUTPUT_MAX_FILES,
  litigationDeletedCutoffIso,
  litigationOutputContentType,
  litigationOutputDeclaredTooLarge,
  normalizeLitigationOutputCaseId,
  normalizeLitigationOutputCreate,
  normalizeLitigationOutputFileName,
  normalizeLitigationOutputLabel,
  normalizeLitigationOutputVersionId,
  type LitigationDeletedCaseD1Row,
  type LitigationOutputFileD1Row,
  type LitigationOutputVersionD1Row,
} from "./litigation-output";
import {
  isClericalJob,
  kintaiR2Paths,
  mergeSummarySources,
  stableTimecardSummaryBody,
  summarizeTimecardMonth,
  theearthUnsyncedWarning,
  type TimecardDailyRow,
  type WageReportSource,
} from "./timecard-summary";
import {
  crossMonthMinutesByDate,
  kosokuPartsByDate,
  kosokuShiftsState,
  mergeKosokuShiftMaps,
  parseKosokuDaily,
  parseFerryMinusByDriver,
  parseGapMidnightByDriver,
  parseMinusUnkoByDriver,
  parseOursOutsideByDriver,
  parsePaperDriftByDriver,
  parsePaperOutsideByDriver,
  prevYmOf,
  type KosokuParseResult,
  type KosokuShift,
  type KosokuShiftsState,
} from "./kosoku-daily";
import {
  gcpPartsFor,
  gcpOnlyBaseSummaries,
  overlayGcpDayTimes,
  parseGcpDaySummaries,
  parseGcpShiftOverlaps,
  type GcpDayPart,
  type GcpShiftOverlap,
} from "./gcp-day-summaries";
import {
  compareTimecardMonth,
  compareTimecardMonthAll,
  parsePdfJson,
  pdfJsonError,
  type CompareResult,
} from "./timecard-compare";
import { buildRestraintD1Statements, type RestraintD1Entry } from "./restraint-d1";
import {
  buildRestraintPushBodies,
  sendRestraintPushBodies,
  type RestraintPushResult,
  type RestraintPushTargetName,
} from "./restraint-push";
import {
  isWageSourceResponse,
  wageSourceMonthR2Fallback,
  wageSourceMonthToSummaries,
  type WageSourceMonthWire,
  type WageSourceResponseWire,
} from "./restraint-wage-source";
import {
  appendHistoryJsonl,
  calculateRestraint,
  downloadRestraintCsv,
  parseRestraintCsv,
  pickSupersededVersionKeys,
  restraintDriverRangeLabel,
  restraintHistoryLine,
  restraintR2Paths,
  RestraintParamError,
  restraintVersionTimestamp,
  stableNoDataSummaryBody,
  stableSummaryBody,
  summarizeRestraintDriver,
  validateRestraintParams,
  type RestraintCsvParams,
  type RestraintCsvResult,
  type RestraintDriverSummary,
  type RestraintSummaryDay,
} from "./theearth-restraint-client";
import {
  addFuelRow,
  deleteFuelRow,
  downloadEditedZip,
  downloadOperationCsvZip,
  getExpenseForm,
  getReviseFormPage,
  getSecondDriver,
  getWorkForm,
  releaseLoadedOperation,
  harvestDailyReport,
  recalculateExpense,
  recalculateWork,
  recalculateWorkUnattended,
  startSystemLink,
  ReportParamError,
  saveDriverFromPage,
  saveFuelRow,
  saveWorkRowFromPage,
  startWorkRowEdit,
  unlockOperation,
  verifyReadNoDescending,
  withDisplayNarrow,
  type DisplayNarrow,
  type AddFuelRowParams,
  type DeleteFuelRowParams,
  type SaveFuelRowParams,
  type SaveWorkRowParams,
} from "./theearth-report-client";
import {
  downloadNet780Zip,
  net780R2IndexBody,
  net780R2Paths,
  Net780ParamError,
  NET780_SEARCH_MAX_ROWS,
  searchNet780,
  validateNet780DownloadTargets,
  type Net780DownloadTarget,
  type Net780Row,
  type Net780SearchParams,
} from "./theearth-net780-client";
import {
  deriveNet780ArchiveSearchKey,
  describeNet780NotFound,
  isNet780CatalogRowUsable,
  net780ArchiveSearchPlan,
  net780DownloadTargetFromRow,
  net780DirectTarget,
  net780ZipHasOperation,
  parseNet780ArchiveRequest,
  pickNet780RowForOperation,
  retryNet780Download,
  summarizeNet780ArchiveBatch,
  type Net780ArchiveItem,
  type Net780ArchiveResult,
} from "./net780-archive";
import { lastMovementBefore, parseSpd, spdFromZip, wallSeconds, wallString } from "./net780-spd";
import {
  alcEventsRange,
  kintaiRows,
  pickRestStartCandidates,
  restStartOverride,
  startOpeFromUnkoNo,
  shiftRests,
  theearthReportRows,
  type RestStartCandidate,
  type RestStartOverrideItem,
  type ShiftRest,
} from "./rest-start-sync";
import { sendLineworksTextViaAlcInternalProxy } from "./lineworks-notify";
import {
  buildScrapeFailureNotification,
  resolveLineworksTargetVar,
  resolveScrapeAlertTarget,
} from "./scrape-alert";
import {
  buildDailyMessage,
  handleReturnWatchRoute,
  loadWatchTrips,
  listActiveWatches,
  refreshReturnWatches,
  RETURN_ETA_TARGET_VAR,
  sendHourlyIfDue,
  type ReturnWatchDb,
} from "./return-watch";
import { geocodeArea } from "./gsi-geocode";
import {
  ALERT_REASON_FOLD_FAILED,
  ALERT_REASON_FOLD_NOT_CONFIGURED,
  ALERT_REASON_NO_SHARED_SECRET,
  buildScrapeAlertSubject,
  buildScrapeFailureMailBody,
  buildScrapeSuccessBody,
  buildScrapeSuccessSubject,
  FOLD_CAPPED_MAIL_LINE,
  foldDoneMailLine,
  foldSkippedMailLine,
  recalcPendingAlertReason,
  SCRAPE_ALERT_EMAIL_KV_KEY,
  sendScrapeAlertEmail,
  splitFailedAlertReason,
  type ScrapeAlertEmailDeps,
} from "./scrape-alert-email";
import { chunkIds, countMakecsvResults, ichibanCheckIds, type MakecsvCounts } from "./ichiban-makecsv";
import {
  fetchBranchDailyReport,
  fetchDailyReportPdf,
  fetchEtcUsageReportPdf,
  fetchReadOperations,
  type BranchDailyReport,
} from "./daily-report-preview";
import { harvestEtcUsageReport } from "./theearth-report-client";
import {
  PRINT_DOCS_ALC_PATH,
  runPrintDocs,
  type PrintDocsCronLastRun,
  type PrintDocsMemo,
} from "./print-docs";
import {
  parseReadDate,
  runAlcUploadRecent,
  type AlcUploadRecentLastRun,
  type AlcUploadRecentMemo,
} from "./alc-upload-recent";
import {
  registerPdf as netprintRegisterPdf,
  waitForReservation as netprintWaitForReservation,
} from "./netprint-client";
import {
  formatDateSlash,
  NETPRINT_DATE_RE,
  runNetprintTargets,
  type NetprintCronDeps,
  type NetprintTarget,
} from "./netprint-cron";

/** `DTAKO_ACCOUNTS` (dtako-scraper の Rust 版と同一 JSON shape) の1エントリ。 */
interface DtakoAccountRaw {
  comp_id: string;
  user_name: string;
  user_pass: string;
  tenant_id: string;
}

/** `/cron/dtako` 1 ジョブぶんの進捗 (Refs #205-43)。`ScrapeJobRecord` 本体は
 * `scrape-queue.ts` へ移設済み (Refs #205-55 — キュー/孤児回収ロジックを pure
 * module に切り出し、素の node vitest で検証できるようにするため)。 */

interface StoredZip {
  compId: string;
  createdAt: number;
  bytes: ArrayBuffer;
  /** 既定 application/zip。ZIP でない応答 (HTML エラーページ等) を原因調査用に保存する時に上書き。 */
  contentType?: string;
  /** 既定 csvdata-<compId>.zip。上に同じ。 */
  filename?: string;
}

const ZIP_TTL_MS = 10 * 60 * 1000;

/** 勤怠の読み (`kintaiReader`) の送り先が無いときの 503 の本文 (Refs ohishi-exp/rust-ichibanboshi#322)。 */
const KINTAI_WORKER_UNAVAILABLE = "勤怠 Worker (KINTAI) が使えません";

/** ② 取り込み (`kintaiAutoloader`) の送り先が無いときの 503 の本文。 */
const KINTAI_AUTOLOAD_NOT_CONFIGURED = "勤怠 Worker (KINTAI) の書き込み (KINTAI_WRITE_TOKEN) が使えません";

/** performEtcScrape の結果 (cron ログ出力 / WS result イベントの両方の素になる)。 */
interface EtcScrapeOutcome {
  status: "success" | "skipped" | "error";
  message: string;
  key?: string;
  csvBytes?: number;
  filename?: string;
  /** kind=etc-all 経由 (`handleInternalEtcScrape`) の時だけ載る、途中の onProgress
   * 通知の記録。dispatcher (`executeEtcScrapeAll`) はこれを受け取った時点で
   * まとめて "progress" イベントとして再送する — 単発 `/internal/etc-scrape` は
   * 同期 fetch (WS を持たない) なので、途中経過は response body 経由で運ぶしかない
   * (Refs #134 後続報告、riyouMonth 診断が etc-all 実行では一切表示されなかった
   * 根本原因)。 */
  progressLog?: { step: string; message?: string }[];
}

/** theearth ログインセッションレコードを置く DO storage キー。/dvr-api/* と
 * /daily-report-api/* で共有する (Refs #233)。この DO instance は theearth
 * アカウント単位 (`theearth-{comp}:{userB64}`) なので 1 キーで足りる。 */
/** 直近 1 回の乗務員マスタ同期の結末を置く DO storage のキー。**1 件だけ**持つ
 * (履歴が欲しくなったら別の入れ物。ここは「最後にどうなったか」に答えるための 1 行)。 */
const DRIVER_MASTER_LAST_RUN_KEY = "driver_master_last_run";
/** 直近の乗務員マスタ同期で判定した免許証の有効期限の一覧 (`LicenseExpirySnapshot`)。画面と MCP が読む。 */
const LICENSE_EXPIRY_LAST_KEY = "license_expiry_last";

/**
 * 直近 1 回の乗務員マスタ同期の結末 (`GET /cron/driver-master/last` が返す形、
 * Refs ippoan/alc-app-s3#125)。
 *
 * ★ **cron が成功したかを後から確かめる術が無かった。** 結果は console にしか
 * 出ておらず、Workers Logs は運用者しか読めない。DO に 1 件だけ残して読めるようにする。
 */
export interface DriverMasterLastRun {
  comp_id: string;
  /** 呼び出し元。**cron が走ったかどうかを答えられるようにするための欄。** */
  trigger: "cron" | "manual";
  started_at: string;
  finished_at: string;
  ok: boolean;
  rows: number | null;
  items: number | null;
  retired: number | null;
  chunks: number | null;
  created: number | null;
  updated: number | null;
  /** 上流が受け取らなかった件数 (0 なら全員入った)。失敗時は null。 */
  skipped: number | null;
  error: string | null;
}

/** 直近 1 回の車輌動態 (`dtako_logs`) 取り込み cron の結末を置く DO storage のキー
 * (Refs #1098)。`dvr_last_run` と同じ流儀で**1 件だけ**持つ。 */
const VEHICLE_STATE_LAST_RUN_KEY = "vehicle_state_last_run";

/**
 * 直近 1 回の車輌動態取り込み cron の結末 (`GET /cron/vehicle-state/last` が返す形)。
 *
 * ★ **「画面が止まっている」を機械で答えられるようにするための入れ物。**
 * #1098 の発端は、取得元 (VPS) を止めたことに誰も気づけず、画面の最終更新時刻から
 * 逆算するしかなかったこと。`last_success_at` を DO 側に残しておけば、
 * 「取得が止まっている」のか「取得はできているが表示が古い」のかが 1 回の GET で割れる。
 */
export interface VehicleStateCronLastRun {
  comp_id: string;
  started_at: string;
  finished_at: string;
  ok: boolean;
  /** 最後に**成功で終わった**時刻。失敗した回は前回の値を持ち回る。 */
  last_success_at: string | null;
  /** theearth から取れた車輌の件数 (null = そこまで到達していない)。 */
  vehicles: number | null;
  /** rust が upsert した件数 (`records_added`)。 */
  records_added: number | null;
  /** rust が受け取った件数 (`total_records`)。 */
  total_records: number | null;
  error: string | null;
}

/** 印刷用 PDF (日報・ETC 明細) を送れた (運行, 種類) の覚え (Refs ippoan/alc-app#1191)。
 * 2 日で捨てる (`prunePrintDocsMemo`)。 */
const PRINT_DOCS_MEMO_KEY = "print_docs_sent";
/** 直近 1 回の印刷用 PDF 取得の結末 (`vehicle_state_last_run` と同じ流儀で 1 件だけ)。 */
const PRINT_DOCS_LAST_RUN_KEY = "print_docs_last_run";

/** 読取日 1 日ぶんを今すぐ取り込む口 (Refs ippoan/alc-app#1214) の覚え (取り込めた運行NO、2 日で捨てる)。 */
const ALC_UPLOAD_RECENT_MEMO_KEY = "alc_upload_recent_done";
/** 同じ口の直近 1 回の結末 (`print_docs_last_run` と同じ流儀で 1 件だけ)。 */
const ALC_UPLOAD_RECENT_LAST_RUN_KEY = "alc_upload_recent_last_run";
/** 1 台の 1 日分の動態を取り直す口 (Refs ippoan/alc-app#1214) の直近 1 回の結末 (1 件だけ)。 */
const VEHICLE_LOG_BACKFILL_LAST_RUN_KEY = "vehicle_log_backfill_last_run";

/** 直近 1 回の DVR 取り込み cron の結末を置く DO storage のキー。
 * `driver_master_last_run` と同じ流儀で**1 件だけ**持つ (Refs #1094 の設計注意 8)。 */
const DVR_LAST_RUN_KEY = "dvr_last_run";

/**
 * 直近 1 回の DVR 取り込み cron の結末 (`GET /cron/dvr/last` が返す形、Refs #1094)。
 *
 * ★ **無音故障を検知するための入れ物。** cron が 10 分おきに空振りし続けても、
 * 結果が console にしか出ていないと「動いているように見えて 1 件も保存していない」
 * 状態に誰も気づけない。`last_success_at` を持ち回って、閾値
 * (`DVR_STALE_ALERT_HOURS`) を超えたら `console.error` に落とす。
 * **この PR では通知を出さない** — LINE WORKS 通知は後続の子タスク。
 */
export interface DvrCronLastRun {
  comp_id: string;
  started_at: string;
  finished_at: string;
  ok: boolean;
  /** 最後に**成功で終わった**時刻。失敗した回は前回の値を持ち回る (null = 一度も
   * 成功していない)。無音故障の判定はこの欄だけを見る。 */
  last_success_at: string | null;
  /** この回の開始時点で「最後の成功から何時間経っていたか」。 */
  hours_since_last_success: number | null;
  /** theearth の通知一覧の件数。 */
  notifications: number | null;
  /** うち直近 DVR_NOTIFICATION_WINDOW_HOURS 時間に入ったもの。 */
  in_window: number | null;
  /** 日時が読めず窓の判定ができなかった件数 (捨てずに送っている)。 */
  undated: number | null;
  /** serial_no / file_name が欠けていて送れなかった件数。 */
  unusable: number | null;
  inserted: number | null;
  skipped: number | null;
  /** rust がまだ `.vdf` を持っていない件数 (この回の上限前)。 */
  pending: number | null;
  /** 車両へ転送要求を出した件数。 */
  requested: number | null;
  /** `.vdf` を rust へ渡せた件数。 */
  stored: number | null;
  /** 1 件ずつのダウンロード/転送で失敗した件数。 */
  failed: number | null;
  error: string | null;
}

const THEEARTH_SESSION_KEY = "theearth:session";

/** F-DES1011 (運行データ修正) の取得時ページ HTML を置く DO storage キー。
 * F-DES1011 は最初の URL 直接 GET でだけ運行データがロードされる (2 回目の
 * GET は初期値が空。staging 実機 2026-07-10、Refs #171) ため、フォーム取得時の
 * ページを保存して登録 postback で再利用する (実ブラウザと同じ「開いたページ
 * から送信」を再現する)。 */
const REPORT_REVISE_PAGE_KEY = "report:revise-page";

/** 取得時ページの有効期限。theearth 側セッション/viewstate の寿命より十分短く。 */
const REPORT_REVISE_PAGE_TTL_MS = 15 * 60_000;

interface RevisePageRecord {
  opeNo: string;
  startOpe: string;
  html: string;
  savedAt: number;
}

/** F-DES1013 (作業入力) の編集モードページ HTML を置く DO storage キー。
 * `startWorkRowEdit` (btnEditButton postback) の応答を保存し、行の保存
 * (`saveWorkRowFromPage`) はその viewstate からそのまま `btnUpdateButton` を
 * postback する (実ブラウザの「鉛筆 → 修正 → 保存」の再現、Refs #170)。 */
const REPORT_WORK_EDIT_PAGE_KEY = "report:work-edit-page";

interface WorkEditPageRecord {
  opeNo: string;
  startOpe: string;
  ctrlIndex: number;
  html: string;
  savedAt: number;
}

function dvrJsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

/**
 * 機械経路の `/cron/restraint-*` (body `{comp_id, month}`) を、viewer 経路の handler へ渡す
 * 形に組み直す。theearth セッションを持たない synthetic record (`token: "cron"`) と、month を
 * query string に載せた URL を返す。渡す先の handler は `record.compId` だけを読むこと
 * (theearth cookie・viewer を読む handler には使えない)。month の形式チェックは渡す先の
 * `parseMonthParam` が持つ。
 */
async function parseCronCompMonthBody(
  request: Request,
  pathname: string,
): Promise<{ record: TheearthSessionRecord; url: URL } | Response> {
  let body: { comp_id?: unknown; month?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return dvrJsonError(400, "body must be JSON");
  }
  const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
  const month = typeof body.month === "string" ? body.month : "";
  if (!compId || !month) {
    return dvrJsonError(400, "comp_id / month は必須です");
  }
  const record: TheearthSessionRecord = {
    token: "cron",
    compId,
    userName: "",
    cookies: [],
    createdAt: Date.now(),
    expiresAt: Date.now(),
  };
  const url = new URL(`https://relay.internal${pathname}?month=${encodeURIComponent(month)}`);
  return { record, url };
}

/**
 * **勤怠の口の会社の絞り方** (Refs #1133 c1133-8)。`dispatchRestraintApi` が record 確定直後に
 * `judgeFoldScope` へ訊き、対象の会社でなければ (未設定・空・不一致とも) 403 にする。method は問わない。
 *
 * 入口の viewer 認可 (`authorizeRestraintViewer`) は「閲覧者がその会社を見てよいか」しか見ない。
 * 取得先が会社を受け取らない口を開けると、別の会社の正規の閲覧者に `KINTAI_COMP_ID` の会社の記録
 * (運行NO・分数・打刻) が自社として出る。口は取得先で 2 つに分かれる:
 *
 * - [`KINTAI_COMPS_PATHS`] — **Supabase / alc だけ**を読み書きする口。勤怠 Worker はリクエストの
 *   テナント (`X-Kintai-Tenant-Id`、`kintai-relay.ts` の `kintaiWorkerFor` が会社から引いて付ける) で
 *   読み書きするので、`KINTAI_COMP_IDS` の集合の会社に開く
 * - [`KINTAI_SINGLE_COMP_PATHS`] — **社内 MariaDB・D1・打刻**に依存する口と、その写し。中身は
 *   `KINTAI_COMP_ID` の会社のぶんしか無い (勤怠 Worker も既定以外のテナントでは 403 にするが、
 *   この判定はそれと独立に効く)
 *
 * **入れないもの**: `/kintai/alc-upload` (勤怠を呼ばない。`record.compId` の theearth アカウントで
 * 絞れる)・wage-report (既定ソースの theearth 側は会社ごとに絞れているので止めず、
 * `handleWageReport` が打刻の live-build を 1 社、`source=gcp` を集合で判定する)・マスタ系。
 */
const KINTAI_COMPS_PATHS = new Set([
  "/restraint-api/kintai/stale-months",
  "/restraint-api/kintai/unko-gaps",
  "/restraint-api/kintai/change-log",
  "/restraint-api/kintai/refresh/fold",
]);

/** `KINTAI_COMP_ID` の 1 社だけに開く口 ([`KINTAI_COMPS_PATHS`] の doc)。 */
const KINTAI_SINGLE_COMP_PATHS = new Set([
  // オンプレ kosoku-daily との比較・打刻の運び直し・D1 (賃金スナップショット)
  "/restraint-api/kintai/diff",
  "/restraint-api/kintai/refresh/timecard",
  "/restraint-api/wage-snapshot",
  "/restraint-api/wage-range",
  // 期間集計 (wage-range) を読んで年の補填を組む
  "/restraint-api/min-wage-annual-report",
  // 打刻・デジタコ (旧オンプレ版の口)
  "/restraint-api/kintai/fetch",
  "/restraint-api/kintai/pdf-json",
  "/restraint-api/timecard-compare",
  "/restraint-api/kintai/kosoku-daily",
  "/restraint-api/kintai/warm",
  "/restraint-api/kintai/refresh/mysql",
  // インタンク画面の「取り込み口の CSV を取り込む」(社内 CakePHP の autoload を zip 無しで)
  "/restraint-api/kintai/autoload-pending",
  // インタンク画面の「車両マスタを取り込む」(theearth の車輌マスター → 社内 CakePHP の dtako_cars)
  "/restraint-api/kintai/vehicle-master",
  // 社内 CakePHP の一番星×デジタコ突合 (読む) と、合わない運行の CSV の ichizip への書き出し (書く)
  "/restraint-api/kintai/ichiban-check",
  "/restraint-api/kintai/ichiban-makecsv",
  "/restraint-api/kintai/day-events-lookup",
  "/restraint-api/kintai/day-operations",
  "/restraint-api/kintai/onprem-month-operations",
  // NET780 の「専用」「高速」ボタンの判定 (対象の運行は社内のデジタコの運行)
  "/restraint-api/net780-ways",
  "/restraint-api/net780-ways/run",
  "/restraint-api/net780-ways/review",
  "/restraint-api/net780-ways/edits",
  "/restraint-api/net780-ways/roads",
  // 上の口の写し (R2)
  "/restraint-api/kintai/archive",
  "/restraint-api/kintai/diff-cache",
]);

/** `net780_analyses` のうち、まだ解析できていない運行。 */
interface Net780PendingRow {
  operation_no: string;
  /** JSON 配列 */
  driver_cds: string;
  ended_at: string;
}

/** `KINTAI_SINGLE_COMP_PATHS`・`KINTAI_COMPS_PATHS` と wage-report の打刻系を止めた時の文言。
 * `judgeFoldScope` の `detail` (KINTAI_COMP_ID の値・fold 向けの文言入り) は閲覧者へ返さない。 */
const KINTAI_SINGLE_COMP_FORBIDDEN =
  "この会社では使えません (勤怠の記録は対象の会社の分だけを持っています)";

/**
 * 中継ハンドラの失敗を HTTP ステータスへ writeback するための型 (Refs #492 PR-A)。
 *
 * タイムカード突合は「クエリ検証 → 上流 2 本 → 純ロジック」と段が多く、途中で
 * `Response` を返す形にすると `Promise.all` が組めない。throw して 1 箇所
 * ([`relayErrorResponse`]) で写す。
 */
class RelayBadRequestError extends Error {}
/** 資格情報・binding が揃っていない (= 503)。 */
class RelayConfigError extends Error {}
/** 上流が non-2xx を返した (= 502)。 */
class RelayUpstreamError extends Error {}

/** VenusSessionExpiredError を 401 にマップする時の文言。dvr-api / daily-report-api
 * の両方で 10 箇所超に同じ文字列がハードコードされていたのを 1 箇所に集約する
 * (Refs #169 のバグ調査で見つかった重複、文言を直す時に片方だけ直し忘れる事故を防ぐ)。 */
const THEEARTH_SESSION_EXPIRED_MESSAGE = "theearth セッションが切れました。再ログインしてください";

/** 想定外の例外 (TheearthClientError 以外) を診断可能な 1 行にする。自前 client の
 * 例外情報のみで credential は含まれない。エラーメッセージと log の両方に出す —
 * generic 文言に潰すと現場で原因が追えない (Refs #90 staging 実機で実害)。 */
function describeUnknownError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** scrape 失敗の message と (あれば) 証拠一式を取り出す (Refs #205-52)。
 * `TheearthPageMismatchError` は「想定した form 要素が見つからなかった」時に
 * status/content-type/本文長/経過ms/ログインフォーム検出/本文抜粋を持つ —
 * **原因を断定しない代わりに、断定しなくて済むだけの事実をログに残す。** */
function describeScrapeFailure(err: unknown): { message: string; evidence?: TheearthEvidence } {
  if (err instanceof TheearthPageMismatchError) {
    return { message: err.message, evidence: err.evidence };
  }
  if (err instanceof TheearthClientError) {
    return { message: err.message };
  }
  return { message: describeUnknownError(err) };
}

/** `decideFoldTrigger` が「回さない」と決めた理由 → 進捗レコードの `fold_state`
 * (Refs #633-22)。網羅を型で担保するため `Record<...>` で受ける (理由が増えたら
 * ここが型エラーになる)。
 *
 * **★ `not_configured` だけ `skipped_*` に落とさない** (Refs #944)。`skipped_*` は
 * 「意図して回さなかった」状態だが、`KINTAI_COMP_ID` 未設定は**設定の穴**で、
 * 直せば回る。旧実装は両方を `skipped_out_of_scope` にしていたため、**本番でこの var を
 * 落とすと対象会社まで含めた全社が「対象外だから飛ばした」に見え、勤怠が畳まれなく
 * なったことが失敗として数えられなかった** (`kintai-relay.ts` の [`judgeFoldScope`] の doc)。 */
const FOLD_SKIP_STATE: Record<
  Exclude<FoldTriggerDecision, { run: true }>["reason"],
  NonNullable<ScrapeJobRecord["fold_state"]>
> = {
  no_upload: "skipped_no_upload",
  split_failed: "skipped_split_failed",
  out_of_scope: "skipped_out_of_scope",
  not_configured: "not_configured",
};

/** 取り込み後の畳み直し ([`foldAfterIngest`]) の結果。`alertReason` は失敗メールに
 * 載せる理由、`mailLine` は成功メールの 2 行目 (`scrape-alert-email.ts` の固定の語)。 */
interface FoldOutcome {
  alertReason: string | null;
  mailLine: string | null;
}

/** ETC 手動実行 (`/ws/scraper?kind=etc|etc-all`) の「今月/先月」ボタン選択を
 * URL query (`month=previous`) から読む。`previous` 以外 (未指定含む) は
 * `undefined` = 今月 (`resolveScrapeMonthAnchor` の既定) にフォールバックする。 */
function parseScrapeMonthParam(url: URL): ScrapeMonthTarget | undefined {
  return url.searchParams.get("month") === "previous" ? "previous" : undefined;
}

/** `resolveScrapeMonthAnchor()` の結果を進捗ログ表示用の `YYYY年MM月` にする
 * (診断専用、submitSearch() の挙動には影響しない)。 */
function formatJstYearMonth(date: Date): string {
  const jst = new Date(date.getTime() + 9 * 3600 * 1000);
  return `${jst.getUTCFullYear()}年${String(jst.getUTCMonth() + 1).padStart(2, "0")}月`;
}

/** 今日の日付 (JST) を "YYYY-MM-DD" で返す (タイムカードの当日判定用、nginx#780)。 */
function formatJstDate(date: Date): string {
  const jst = new Date(date.getTime() + 9 * 3600 * 1000);
  return (
    `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, "0")}`
    + `-${String(jst.getUTCDate()).padStart(2, "0")}`
  );
}

/** SecretsStoreSecret (`.get()`) / 文字列 のどちらの binding でも値を取り出す。 */
async function resolveSecret(binding: unknown): Promise<string> {
  if (typeof binding === "string") return binding;
  if (binding && typeof (binding as { get?: unknown }).get === "function") {
    return (await (binding as { get(): Promise<string> }).get()) ?? "";
  }
  return "";
}

/**
 * 取り込み失敗メールの送り口 (Refs #1206)。`cloudflare:email` の `EmailMessage` を作って
 * `send_email` binding へ渡すだけ — 設定の検証・MIME の組み立て・失敗の記録は
 * `scrape-alert-email.ts` (100% gate) が持つ。**binding が無ければ null**
 * (= 送らなかったことを `sendScrapeAlertEmail` が記録する)。`index.ts` の cron も使う。
 */
export function scrapeAlertEmailSender(binding: SendEmail | undefined): ScrapeAlertEmailDeps["send"] {
  if (!binding) return null;
  return async (from, to, raw) => {
    await binding.send(new EmailMessage(from, to, raw));
  };
}

/** [`sendScrapeAlertEmail`] の deps。宛先は KV `scrape_alert_email` が唯一の正
 * (plain 変数への fallback は持たない)。 */
export function scrapeAlertEmailDeps(env: {
  DTAKO_CONFIG_KV?: unknown;
  ALERT_EMAIL?: SendEmail;
}): ScrapeAlertEmailDeps {
  return {
    readConfig: async () =>
      (await resolveKvConfigRaw(env.DTAKO_CONFIG_KV, SCRAPE_ALERT_EMAIL_KV_KEY, undefined)) || null,
    send: scrapeAlertEmailSender(env.ALERT_EMAIL),
  };
}

export interface RelayEnv {
  RELAY: DurableObjectNamespace;
  /** auth-worker introspect / alc-internal-proxy 呼び出し用 shared secret
   * (CF Secrets Store binding、`X-Alc-Proxy-Secret` として consumer worker
   * proof に使う)。 */
  INTERNAL_SHARED_SECRET?: unknown;
  /** auth-worker origin (wrangler vars と共有)。introspect の絶対 URL 組み立てにのみ使う
   * (service binding は host を無視するため、値そのものは到達性に影響しない)。 */
  NUXT_PUBLIC_AUTH_WORKER_URL?: string;
  /** auth-worker への service binding (Worker→Worker in-process fetch)。
   * `/auth/introspect` / `/alc-internal-proxy/api/upload`
   * (ohishi-exp/dtako-scraper#22 の自動アップロード) /
   * `/alc-internal-proxy/api/internal/lineworks/send` (#874-8 の通知) を
   * これ経由で叩く。 */
  AUTH_WORKER: Fetcher;
  /** auth-worker の RPC entrypoint (`InternalEntrypoint`)。履歴の読み書きはこちら
   * (Refs #950 / ippoan/auth-worker#483)。**binding が無ければ黙らず鳴らす。** */
  AUTH_WORKER_RPC?: AlcTenantDataForwarder;
  /** auth-worker の RPC entrypoint (`KyuyoAuthEntrypoint`)。給与閲覧の認可確認 (`checkKyuyoAccess`) の聞き先。 */
  AUTH_KYUYO?: KyuyoAuthorizer;
  /**
   * 給与大臣 Worker (`ichibanboshi-kyuyo`) への service binding。最低賃金 年間レポートが賞与・月例の
   * 「就労調整金」を読む (`GET /kyuyo/{bonus,payroll}` だけ。`fetchKyuyoJson`)。front の
   * `ICHIBAN_KYUYO` と同じ相手で、ブラウザ JWT をそのまま `Authorization` で渡す。
   */
  ICHIBAN_KYUYO?: { fetch(request: Request): Promise<Response> };
  /** 一番星 Worker。乗務員マスタ同期が社員の退職日を取る (`GET /api/leave/employees`)。本番にだけある。 */
  ICHIBAN_DB?: { fetch(request: Request): Promise<Response> };
  /** Browser Rendering (`[browser]`)。最低賃金 年間レポートの HTML → PDF だけに使う。 */
  BROWSER?: Fetcher;
  /**
   * Workers VPC binding (beta) — kagoya_tunnel 経由で dtako-scraper (VPS
   * 127.0.0.1:8081) に到達する Fetcher。VPC Service `dtako-scraper-relay`
   * (service_id: 019f20af-c6ac-7dd0-8381-ea22add4bd40) を wrangler.toml の
   * `vpc_services` binding で参照する。
   */
  DTAKO_SCRAPER_VPC: Fetcher;
  /**
   * `"http"` でブラウザレス経路 (theearth-client.ts) を有効化する。未設定/それ以外は
   * 従来どおり `"vpc-relay"` (VPS の dtako-scraper へ中継) を使う。運用移行の安全弁 —
   * `DTAKO_ACCOUNTS` を Secrets Store に投入し動作確認できてから切り替える想定
   * (Refs ohishi-exp/dtako-scraper#22)。
   */
  SCRAPER_MODE?: string;
  /**
   * `"on"` で kintai 系上流応答の DO SQLite キャッシュ + 条件付き再検証を有効化
   * する (Refs #543 PR-2)。off (既定・未設定) は完全に従来経路。詳細は
   * upstream-cache.ts と loadKintaiTextWithCache のコメント参照。
   */
  UPSTREAM_CACHE?: string;
  /**
   * dtako-scraper の Rust 版と同一 JSON shape (`comp_id`/`user_name`/`user_pass`/
   * `tenant_id` の配列) の CF Secrets Store binding。`SCRAPER_MODE=http` の時のみ
   * 参照する。未設定の間は http モードが有効化されていても comp_id 解決に失敗し、
   * WS 経由でその旨をエラー通知する (fail-closed、クラッシュはしない)。
   */
  DTAKO_ACCOUNTS?: unknown;
  /**
   * relay の設定 KV (`dtako-relay-config`)。`dtako_accounts` キーに
   * `DTAKO_ACCOUNTS` の JSON を置く — dashboard の plain 変数は deploy で消えて
   * viewer 認可が全社 401 になる事故があったため、KV を正とする (Refs #367)。
   * 投入は CI (`dtako-scraper-relay-deploy.yml`)。
   */
  DTAKO_CONFIG_KV?: unknown;
  /**
   * ローカル開発専用: restraint viewer 経路 (Refs #272) の introspect を短絡して
   * この comp を許可する。`wrangler dev --var RESTRAINT_DEV_VIEWER_COMP:<comp>`
   * でのみ渡す — デプロイ環境 (wrangler.toml / dashboard) には置かない。
   *
   * **カンマ区切りで複数指定できる** (`--var RESTRAINT_DEV_VIEWER_COMP:a,b`) —
   * 社員マスタの会社横断表示 (Refs #367) をローカルで検証するために必要
   * (本番は DTAKO_ACCOUNTS の tenant 逆引きで複数 comp が許可される)。
   */
  RESTRAINT_DEV_VIEWER_COMP?: string;
  /**
   * ローカル開発専用: 上記の短絡時に viewer レコードへ載せる email (Refs #554)。
   * kintai 上流キャッシュは email 単位の DO に置くため、これが無いとローカルでは
   * キャッシュ経路そのものが動かない (= 検証できない)。`wrangler dev --var
   * RESTRAINT_DEV_VIEWER_EMAIL:dev@example.com` でのみ渡す。
   */
  RESTRAINT_DEV_VIEWER_EMAIL?: string;
  /**
   * ETC 利用照会サービスのアカウント JSON 配列 (`[{user_id, password}, ...]`、
   * browser-render-rust の `ETC_ACCOUNTS` env と同一 shape)。DTAKO_ACCOUNTS と
   * 同じく dashboard の plain Environment Variable として投入する (wrangler.toml
   * に置かない = git 履歴に平文を残さない、`keep_vars = true` で deploy を
   * またいで保持)。未設定の間は ETC cron が skip される (Refs
   * ohishi-exp/browser-render-rust#14)。
   */
  ETC_ACCOUNTS?: unknown;
  /** `"live"` のときだけ確認画面の先 (完了) まで進む。未設定・それ以外は dry-run (確認画面で止める)。 */
  ETC_CARD_REGISTER_MODE?: string;
  /** 勤怠 Worker (`ichibanboshi-kintai`) への Service Binding (Refs ohishi-exp/rust-ichibanboshi#322)。
   * 勤怠の読み書きはここだけ。拘束サマリの写しも `PUT /api/restraint/summaries` で D1 に書く。**本番
   * (top-level) にだけある** — staging・preview は本番 KV・本番 D1 を共有するので置かない。無ければ勤怠の口は 503。 */
  KINTAI?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  /** 勤怠 Worker の書き込みの口の共有 secret (Secrets Store、`X-Kintai-Write-Token`)。本番にだけある。 */
  KINTAI_WRITE_TOKEN?: unknown;
  /** 勤怠アーカイブの R2 prefix (既定 `kintai`)。theearth 由来 (`restraint`) とは
   * 別に置く — 同じ月・同じ乗務員CD で両方存在しうるため。 */
  KINTAI_R2_PREFIX?: string;
  /** ETC 明細 CSV の保存先 R2 bucket (dtako-uploads)。拘束時間管理表 CSV
   * (`/restraint-api/*`、Refs #241) のアーカイブ先も兼ねる。 */
  DTAKO_R2?: R2Bucket;
  /** ETC CSV の R2 key prefix。staging は `etc-staging` で本番 (`etc`) と分離する。 */
  ETC_R2_PREFIX?: string;
  /** dtako スクレイプ失敗の原本 (ZIP でない応答 / 想定と違うページ) の R2 key
   * prefix (`dtako-scrape` / `-staging` / `-preview`、Refs #633-22)。
   * key 設計と「何を残して何を残さないか」は `scrape-error-artifact.ts` の doc 参照。 */
  DTAKO_SCRAPE_R2_PREFIX?: string;
  /** dtako スクレイプ失敗を人へ知らせる LINE WORKS の宛先 (JSON 1 件
   * `{"channel_id":"<uuid>"}` または `{"recipient_id":"<uuid>"}`、Refs #967)。
   *
   * **`ETC_ACCOUNTS` と同じ作法** — Cloudflare dashboard の plain 変数 +
   * `keep_vars = true` で、値は commit しない (`wrangler.toml` にはキー名だけ
   * コメントで書く)。**`NETPRINT_TARGETS` は流用しない** — あちらは営業所 ×
   * 運転日報の宛先で、混ぜると「日報が届く人」へ別種の通知が飛ぶ。
   *
   * **未設定は fail-closed** (通知を送らず、送らなかったことを `console.error`
   * に出す)。検証は `scrape-alert.ts` の `resolveScrapeAlertTarget`。 */
  SCRAPE_ALERT_TARGET?: string;
  /** 帰着予定の通知の宛先 (`return-watch.ts`)。JSON 1 件 `{"recipient_id":"<uuid>"}`
   * (notify の recipients で作った個人宛て) か `{"channel_id":"<uuid>"}`。
   * `SCRAPE_ALERT_TARGET` と同じ作法 (dashboard の plain 変数、値は commit しない)。
   * 未設定は fail-closed。 */
  RETURN_ETA_TARGET?: string;
  /** 取り込み失敗のメール (Refs #1206)。Email Routing の `send_email` binding で、
   * **本番 (トップレベル) にだけ**ある。宛先・送り元は KV `scrape_alert_email`
   * (`scrape-alert-email.ts`)。無ければメールは送らず、送らなかったことを
   * `console.error` に出す。 */
  ALERT_EMAIL?: SendEmail;
  /** 勤怠 (fold) の対象会社。`wrangler.toml` の宣言をそのまま fold の可否判定に
   * 使う (`kintai-relay.ts` の `judgeFoldScope`)。未設定は「対象外」ではなく
   * `not_configured` (設定の穴) として記録する (Refs #944)。 */
  KINTAI_COMP_ID?: string;
  /** 勤怠の対象会社の集合 (カンマ区切り。`KINTAI_COMP_ID` は常に含む扱い)。Supabase / alc だけを読み書きする口
   * (`KINTAI_COMPS_PATHS`・fold・wage-report の `source=gcp`) だけがこの集合で開く (`kintai-relay.ts` の
   * `kintaiCompSet`)。本番は空 (= `KINTAI_COMP_ID` の 1 社)、staging / preview は宣言しない。 */
  KINTAI_COMP_IDS?: string;
  /** 拘束時間管理表 CSV / サマリ JSON の R2 key prefix (`restraint` /
   * `restraint-staging` / `restraint-preview`)。key 設計とバージョン管理
   * (latest + 内容が変わった時だけ `v-{ts}` 追加、SHA-256 変化検知) は
   * `theearth-restraint-client.ts` の `restraintR2Paths` の doc 参照。 */
  RESTRAINT_R2_PREFIX?: string;
  /** NET780 生データ一括ダウンロード ZIP の R2 key prefix (`net780` /
   * `net780-staging` / `net780-preview`)。key 設計 (内容ハッシュで dedup +
   * operationNo ごとのポインタ index) は `theearth-net780-client.ts` の
   * `net780R2Paths` の doc 参照 (Refs #302)。 */
  NET780_R2_PREFIX?: string;
  /** NET780 / vehicle-settings アップロードデータの検索カタログ D1 (Refs #299)。
   * R2 が正、D1 は車番/乗務員CD/運行No 検索用の再構築可能インデックス。未
   * binding の環境では検索カタログへの書き込みを best-effort でスキップする。 */
  DTAKO_DB?: D1Database;
}

export class DtakoScraperRelayDO extends DurableObject<RelayEnv> {
  /** 上流 (dtako-scraper) への WebSocket。plain socket なので DO を active に保つ。 */
  private upstream: WebSocket | null = null;
  /** SCRAPER_MODE=http 時、同一 comp_id (= この DO インスタンス) 内でスクレイプを
   * 直列化するための待ち行列。`PromiseQueue` (pure、node vitest でテスト可) 実装
   * を利用する。 */
  private scrapeQueue = new PromiseQueue();
  /** 取り込み成功後の勤怠 fold (Refs ohishi-exp/rust-ichibanboshi#205 の 10) を
   * 同一 DO 内で直列化する待ち行列。cron と手動 WS が同じ comp_id に同時に
   * 触っても、fold の多重起動 (重複書き込み) を防ぐ。 */
  private foldQueue = new PromiseQueue();
  /** dvr-api / daily-report-api の theearth セッション (cookie) を読み書きする
   * 処理を直列化する待ち行列。同一 DO 内で複数リクエストが並行すると
   * storage.get → theearth への実 HTTP コール → storage.put がインターリーブし、
   * 片方の書き戻しがもう片方の新しい cookie を古いスナップショットで上書きする
   * lost update が起き、theearth 側セッションが即座に無効化される (Refs #237、
   * dvr-viewer.vue の loadNotifications+loadMasters 並列発火で顕在化)。
   * scrapeQueue と同じ `PromiseQueue` 実装を利用する。 */
  private theearthQueue = new PromiseQueue();
  /** 自前ログイン経路 (`runOperationZip`/`runDtakoReimportJob`/
   * `runDtakoAlcUploadJob`、いずれも `scrapeQueue` 経由で直列化済み) が使い回す
   * theearth ログインセッション。**DO インスタンス内のメモリだけ**に置き、
   * `ctx.storage` には保存しない (`theearth-session.ts` の DO storage セッション
   * — `dvr-api`/`daily-report-api` のブラウザ由来経路、2213行付近 — とは別物。
   * こちらは今まで何も永続化していなかった posture を変えない。DO が evict
   * されたらログインし直すだけで十分。Refs #633-20)。 */
  private theearthLoginCache: LoginSessionEntry<CookieJar> | null = null;

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  /**
   * auth-worker `/auth/introspect` を service binding 経由で叩く (DO は h3 context
   * を持たないので @ippoan/auth-client/server の requireAuth は使えない)。素の
   * `fetch()` ではなく `AUTH_WORKER` service binding を使う (Worker→Worker
   * in-process、公開 fetch より低遅延・DNS/TLS 不要)。
   */
  /** DTAKO_ACCOUNTS の生 JSON。KV (`DTAKO_CONFIG_KV`) が正、無ければ binding。
   * **空なら loud fail** — 空のまま viewer 認可へ進むと全会社 401 になり、画面には
   * 「セッションが無効か期限切れです」としか出ないため原因が追えない
   * (2026-07-25 に本番で実際に起きた)。 */
  private async dtakoAccountsRaw(): Promise<string> {
    const raw = await resolveDtakoAccountsRaw(this.env.DTAKO_CONFIG_KV, this.env.DTAKO_ACCOUNTS);
    if (!raw) {
      console.error(
        JSON.stringify({
          dtako_accounts: "missing",
          detail: "KV(dtako_accounts) も binding も空 — viewer 認可は全 comp で拒否されます",
        }),
      );
    }
    return raw;
  }

  /**
   * `dtako_accounts` を配列として返す (未設定 / JSON 不正なら `null`)。
   *
   * `resolveAccount` は **1 社を引く**のが仕事なので、**全体が要る**こちらは別口にする
   * (履歴の書き先 tenant は `KINTAI_COMP_ID` から引くため、スクレイプ対象の
   * account だけでは足りない — `resolveHistoryTenantId` の docs)。
   */
  private async dtakoAccountsParsed(): Promise<unknown> {
    const raw = await this.dtakoAccountsRaw();
    if (!raw) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  private async introspect(
    token: string,
    origin: string,
  ): Promise<IntrospectResult> {
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) return { active: false };
    const authWorkerUrl =
      this.env.NUXT_PUBLIC_AUTH_WORKER_URL || "https://auth.ippoan.org";
    try {
      const res = await this.env.AUTH_WORKER.fetch(`${authWorkerUrl}/auth/introspect`, {
        method: "POST",
        headers: {
          Authorization: sharedSecret,
          "Content-Type": "application/json",
          "User-Agent": "nuxt-dtako-admin/dtako-scraper-relay-do",
        },
        body: JSON.stringify({ token, origin }),
      });
      if (!res.ok) return { active: false };
      const data = (await res.json()) as Record<string, unknown>;
      if (!data || data.active !== true) return { active: false };
      return {
        active: true,
        tenant_id: typeof data.tenant_id === "string" ? data.tenant_id : undefined,
        role: typeof data.role === "string" ? data.role : undefined,
        // kintai 上流キャッシュの DO 鍵 (Refs #554)。認可には使わない
        email: typeof data.email === "string" ? data.email : undefined,
        // テナントを越えてよい人か (Refs #1049)。**真の boolean 以外は undefined**
        // — 古い auth-worker はキーごと返さず、型崩れ ("false" / 1 / null) も
        // ここで落とす。受け側 (isAllCompsViewer) でも二重に倒している。
        org_wide: typeof data.org_wide === "boolean" ? data.org_wide : undefined,
      };
    } catch {
      return { active: false };
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // email 単位キャッシュ DO の内部ルート (Refs #554)。worker は /internal/ を
    // DO へ流さないので、ここへ来るのは同 namespace の DO からの stub 呼び出しだけ
    if (url.pathname.startsWith("/internal/kintai-cache/")) {
      return this.handleKintaiCacheInternal(request, url);
    }

    // /dvr-viewer 系 (Refs #90) の DVR viewer API。scraper 系とは独立した経路で、
    // 認証は auth-worker introspect ではなく「theearth へのログインそのもの」
    // (credential pass-through、./theearth-session.ts のヘッダコメント参照)。
    if (url.pathname.startsWith("/dvr-api/")) {
      return this.handleDvrApi(request, url);
    }

    // /daily-report-edit (日報編集、Refs #169) の API。DVR viewer と同型の
    // credential pass-through で、theearth ログインセッションも共有する
    // (同一 DO instance `theearth-{comp}:{userB64}` + 同一レコード、Refs #233)。
    if (url.pathname.startsWith("/daily-report-api/")) {
      return this.handleReportApi(request, url);
    }

    // /restraint-fetch (拘束時間管理表 CSV 取得、Refs #241) の API。日報編集と
    // 同型の credential pass-through + theearth ログインセッション共有。
    if (url.pathname.startsWith("/restraint-api/")) {
      return this.handleRestraintApi(request, url);
    }

    // /net780 (theearth F-VOS3020 検索・NET780 生データ一括ダウンロード、Refs #302)
    // の API。他の theearth 系エンドポイントと同型の credential pass-through +
    // theearth ログインセッション共有。
    if (url.pathname.startsWith("/net780-api/")) {
      return this.handleNet780Api(request, url);
    }

    // SCRAPER_MODE=http が完了後に生成する、1回だけ取得できる zip ダウンロード URL。
    // WebSocket アップグレードではない通常の GET。
    if (url.pathname.startsWith("/scraper-zip/")) {
      return this.handleZipDownload(url);
    }

    // Cron Triggers (index.ts の scheduled handler) からの無人実行。外部には
    // 公開されない (この worker は workers_dev=false + routes 無しで、app の
    // service binding は /ws/scraper・/scraper-zip/・/dvr-api/ しか転送しない)
    // ため、追加の認証は持たない。job を受理して即 202 を返し、実処理は
    // waitUntil + scrapeQueue 直列化で走らせる (結果は console log =
    // Workers Observability で追う)。
    if (url.pathname === "/cron/dtako" && request.method === "POST") {
      return this.handleCronDtako(request);
    }
    // read-only。この DO インスタンス (= 1 comp_id) の /cron/dtako 進捗を返す
    // (Refs #205-43)。認証は /cron/dtako と同じくこの worker 自身からしか
    // 到達できない前提 (index.ts の /kintai-relay/scrape-progress 側で持つ)。
    if (url.pathname === "/cron/dtako/progress" && request.method === "GET") {
      return this.handleCronDtakoProgress();
    }
    // 運行 1 件ぶんの csvdata.zip を自前ログインで取る (Refs
    // ohishi-exp/rust-ichibanboshi#274, #205 の 59)。**`/cron/dtako` と違い同期**
    // (202 で受理するだけの非同期ジョブにしない) — 取り込み (autoload への POST)
    // をしないので、破壊的操作の待ち行列に乗せる理由が無い。認証は index.ts の
    // /kintai-relay/operation-zip 側 (X-Alc-Proxy-Secret) が持つ。
    if (url.pathname === "/cron/dtako/operation-zip" && request.method === "POST") {
      return this.handleCronDtakoOperationZip(request);
    }
    // ETC カード追加登録の確認段の再実行 (Refs #1287)。読取日の zip を自前ログインで取り直して
    // 確認段だけを流す (alc への取り込みはしない)。D1 の run_date を書くので書き込みの口 —
    // 書き込み権限の関門は kyuyo-mcp の tool (`mcp.write`)、認証は index.ts の
    // /kintai-relay/etc-confirm (X-Alc-Proxy-Secret) が持つ
    if (url.pathname === "/cron/dtako/etc-confirm" && request.method === "POST") {
      return this.handleCronDtakoEtcConfirm(request);
    }
    // 「専用・高速ボタンの確認」を MCP から読む・印を付ける。認証は index.ts の /kintai-relay/net780-ways* 側
    // (X-Alc-Proxy-Secret)。
    if (/^\/cron\/net780-ways(\/edits|\/review|\/roads|\/decide)?$/.test(url.pathname) && request.method === "POST") {
      return this.handleCronNet780Ways(request, url);
    }
    // スクレイプ失敗の原本 (`{DTAKO_SCRAPE_R2_PREFIX}-errors/`) を**読むだけ**の 2 口
    // (Refs #1052)。`/cron/dtako/operation-zip` の隣に同じ流儀で置く — 認証は
    // index.ts の `/kintai-relay/scrape-error{s,-object}` 側 (X-Alc-Proxy-Secret) が
    // 持ち、comp_id 単位の DO へ routing される。**`scrapeQueue` には乗せない** —
    // theearth へ 1 度も繋がず R2 を読むだけなので、同一 comp_id の直列化 (theearth
    // セッションロック避け) が要らない。**put / delete はしない。**
    if (url.pathname === "/cron/dtako/scrape-errors" && request.method === "POST") {
      return this.handleCronDtakoScrapeErrors(request);
    }
    if (url.pathname === "/cron/dtako/scrape-error-object" && request.method === "POST") {
      return this.handleCronDtakoScrapeErrorObject(request);
    }
    // ① zip 取得 (自前ログイン) → ② オンプレ autoload push を 1 回で完結させる
    // (Refs ohishi-exp/rust-ichibanboshi#280, #205 の 67)。**書き込み (取り込み) を
    // 伴う**ので `/cron/dtako/operation-zip` と違い破壊的操作 — `scrapeQueue` で
    // 直列化する (`handleCronDtakoOperationZip` と同じキュー)。認証は index.ts の
    // /kintai-relay/dtako-reimport 側 (X-Alc-Proxy-Secret) が持つ。
    if (url.pathname === "/cron/dtako/reimport" && request.method === "POST") {
      return this.handleCronDtakoReimport(request);
    }
    // ① zip 取得 (自前ログイン) → ② alc 投入 (`/api/upload`) を運行1件で完結させる
    // (Refs #633-7)。`handleCronDtakoReimport` (オンプレ autoload 向け) と対だが、
    // 投入先が alc なので unko_no は要らない (`/api/upload` は zip 内の
    // KUDGURI.csv から読む)。書き込み (取り込み) を伴うので `scrapeQueue` で直列化。
    // 認証は index.ts の /kintai-relay/dtako-alc-upload 側 (X-Alc-Proxy-Secret) が持つ。
    if (url.pathname === "/cron/dtako/alc-upload" && request.method === "POST") {
      return this.handleCronDtakoAlcUpload(request);
    }
    // 乗務員 1 名 × 期間を 1 つの zip で取り込み直す。読取日ベースの /cron/dtako と
    // 同じ 2 段階 postback を使うが、theearth 側の「乗務員」絞込を効かせるので
    // has_kudgivt が FALSE に戻るのは**その乗務員の運行だけ**。書き込みなので
    // scrapeQueue で直列化する。
    // 認証は index.ts の /kintai-relay/dtako-alc-upload-driver 側 (X-Alc-Proxy-Secret) が持つ。
    // 呼び元は index.ts の /kintai-relay/dtako-alc-upload-driver と、viewer 認可済みの
    // /restraint-api/litigation/alc-upload-driver (`handleLitigationAlcUploadDriver`、
    // role が admin / payroll のときだけ転送する) の 2 つ。
    if (url.pathname === "/cron/dtako/alc-upload-driver" && request.method === "POST") {
      return this.handleCronDtakoAlcUploadDriver(request);
    }
    // 読取日 1 日ぶんの運行を今すぐ alc へ取り込む (点呼簿の「運行を取り込む」、Refs ippoan/alc-app#1214)。
    // キューに積んで**すぐ 202** を返す (取り込みは同じ会社のキューで直列)。
    // 認証は index.ts の /kintai-relay/dtako-alc-upload-recent 側 (X-Alc-Proxy-Secret)。
    if (url.pathname === "/cron/dtako/alc-upload-recent" && request.method === "POST") {
      return this.handleCronDtakoAlcUploadRecent(request);
    }
    if (url.pathname === "/cron/dtako/alc-upload-recent/last" && request.method === "GET") {
      const last = await this.ctx.storage.get<AlcUploadRecentLastRun>(ALC_UPLOAD_RECENT_LAST_RUN_KEY);
      return Response.json({ last: last ?? null });
    }
    // 1 台の 1 日分の動態を履歴から取り直し、dtako_logs に無い時刻だけ足す (点呼簿、Refs ippoan/alc-app#1214)。
    // キューに積んで**すぐ 202**。認証は index.ts の /kintai-relay/vehicle-log-backfill 側 (X-Alc-Proxy-Secret)。
    if (url.pathname === "/cron/vehicle-log-backfill" && request.method === "POST") {
      return this.handleCronVehicleLogBackfill(request);
    }
    if (url.pathname === "/cron/vehicle-log-backfill/last" && request.method === "GET") {
      const last = await this.ctx.storage.get<VehicleLogBackfillLastRun>(VEHICLE_LOG_BACKFILL_LAST_RUN_KEY);
      return Response.json({ last: last ?? null });
    }
    // NET780 生データを無人で 検索→ダウンロード→R2/D1 アーカイブする (Refs #760 の 26)。
    // 書き込みは R2 + D1 のアーカイブだけ (theearth 側は読むだけ)。同一 comp_id への
    // theearth 並行アクセスは hang/500 するので `scrapeQueue` で直列化する。
    // 認証は index.ts の /kintai-relay/net780-archive 側 (X-Alc-Proxy-Secret) が持つ。
    if (url.pathname === "/cron/dtako/net780-archive" && request.method === "POST") {
      return this.handleCronDtakoNet780Archive(request);
    }
    // 休息の開始の補正 (管理表と 1 分ずれた勤務だけ NET780 の速度データを読む、Refs ohishi-exp/rust-ichibanboshi#322)。
    // 認証は index.ts の /kintai-relay/rest-start-sync 側 (X-Alc-Proxy-Secret)。
    if (url.pathname === "/cron/rest-start-sync" && request.method === "POST") {
      return this.handleCronRestStartSync(request);
    }
    // 終わった運行の NET780 生データを取って解析する (6 時間ごと)。この worker 自身の cron からしか届かない。
    if (url.pathname === "/cron/net780-watch" && request.method === "POST") {
      return this.handleCronNet780Watch(request);
    }
    if (url.pathname === "/cron/etc" && request.method === "POST") {
      return this.handleCronEtc(request);
    }

    // 拘束サマリの写し (R2 kintai/ prefix) を無人で押し直す (Refs #606-6)。
    // dtako グループとは無関係だが、認証・到達性の作法 (index.ts の
    // /kintai-relay/restraint-sync 側で X-Alc-Proxy-Secret を検証、この worker
    // 自身からしか到達できない) は /cron/dtako/* と同じなのでこの並びに置く。
    if (url.pathname === "/cron/restraint-sync" && request.method === "POST") {
      return this.handleCronRestraintSync(request);
    }
    // theearth の拘束サマリを R2 の生 CSV から作り直す (Refs ohishi-exp/rust-ichibanboshi#322)。
    // 認証は index.ts の /kintai-relay/restraint-resummarize 側 (X-Alc-Proxy-Secret)。
    if (url.pathname === "/cron/restraint-resummarize" && request.method === "POST") {
      return this.handleCronRestraintResummarize(request);
    }
    // theearth の拘束時間管理表 (F-ERS2010) を DTAKO_ACCOUNTS の資格情報で 1 か月ぶん取り込む。
    // 画面「拘束CSV取得」の無人版 (人の theearth ログインが要らない)。認証は index.ts の
    // /kintai-relay/theearth-restraint-run 側 (X-Alc-Proxy-Secret)。
    if (url.pathname === "/cron/theearth-restraint" && request.method === "POST") {
      return this.handleCronTheearthRestraint(request);
    }
    // /kintai-relay/theearth-restraint-calc 側。集計 (F-ERS2012) してから同じ取り込みをする
    if (url.pathname === "/cron/theearth-restraint-calc" && request.method === "POST") {
      return this.handleCronTheearthRestraint(request, { calc: true });
    }

    // theearth 乗務員マスタ (F-MMS0320) を読んで alc の employees へ流す
    // (Refs ippoan/alc-app-s3#125)。theearth へ自前ログインするので `scrapeQueue`
    // で同一 comp_id の他ジョブと直列化する (並行アクセスはセッションロックで
    // hang/500 する)。認証は index.ts の /kintai-relay/driver-master-run 側
    // (X-Alc-Proxy-Secret) と cron dispatch (この worker 自身) が持つ。
    if (url.pathname === "/cron/driver-master" && request.method === "POST") {
      return this.handleCronDriverMaster(request);
    }
    // 免許証の有効期限の一覧 (既定は直近の同期の一覧を返すだけ)。`send: "1"` で同期 + 今すぐ 1 通。
    if (url.pathname === "/cron/license-expiry" && request.method === "POST") {
      return this.handleCronLicenseExpiry(request);
    }

    // 直近 1 回の乗務員マスタ同期の結末を読む (Refs ippoan/alc-app-s3#125)。
    // cron の実行履歴は Cloudflare 側からしか見えず、「あの回は成功したのか」を
    // 後から確かめる術が無かった。
    if (url.pathname === "/cron/driver-master/last" && request.method === "GET") {
      const last = await this.ctx.storage.get<DriverMasterLastRun>(DRIVER_MASTER_LAST_RUN_KEY);
      return Response.json({ last: last ?? null });
    }

    // DVR (ドラレコ映像) 通知を 10 分おきに取り込む (Refs #1094)。**既存の
    // scraper-comp DO に相乗りする** — 別 DO を立てると同じ service account で
    // 2 セッションになり theearth が片方を kick する (Refs #233)。到達条件は
    // /cron/dtako と同じ (この worker 自身から)。
    if (url.pathname === "/cron/dvr" && request.method === "POST") {
      return this.handleCronDvr(request);
    }

    // 直近 1 回の DVR 取り込みの結末を読む (無音故障の検知、Refs #1094 の設計注意 8)。
    if (url.pathname === "/cron/dvr/last" && request.method === "GET") {
      const last = await this.ctx.storage.get<DvrCronLastRun>(DVR_LAST_RUN_KEY);
      return Response.json({ last: last ?? null });
    }

    // 車輌動態 (`dtako_logs`) を 10 分おきに取り込む (Refs #1098)。DVR と同じ tick・
    // 同じ DO に載る (`VEHICLE_STATE_CRON` の doc)。到達条件は /cron/dvr と同じ。
    if (url.pathname === "/cron/vehicle-state" && request.method === "POST") {
      return this.handleCronVehicleState(request);
    }

    // 読取済み運行の印刷用 PDF (日報・ETC 明細) を alc へ送る (Refs ippoan/alc-app#1191)。
    // 車輌動態と同じ tick・同じ DO・同じキュー (theearth のログインを増やさない)。
    if (url.pathname === "/cron/print-docs" && request.method === "POST") {
      return this.handleCronPrintDocs(request);
    }

    if (url.pathname === "/cron/print-docs/last" && request.method === "GET") {
      const last = await this.ctx.storage.get<PrintDocsCronLastRun>(PRINT_DOCS_LAST_RUN_KEY);
      return Response.json({ last: last ?? null });
    }

    // 帰着予定の一覧を毎朝 1 通 (`RETURN_ETA_DAILY_CRON`)。D1 を読んで送るだけで theearth には触らない。
    if (url.pathname === "/cron/return-eta-daily" && request.method === "POST") {
      return this.handleCronReturnEtaDaily(request);
    }

    // 週 1 の車両点検メール (`VEHICLE_HEALTH_WEEKLY_CRON`) と手動の口。alc を 2 本読むだけで theearth には触らない。
    if (url.pathname === "/cron/vehicle-health" && request.method === "POST") {
      return this.handleCronVehicleHealth(request);
    }

    // 直近 1 回の車輌動態取り込みの結末を読む。cron の実行履歴は Cloudflare 側から
    // しか見えないので、「画面が止まっているのは取得が止まっているのか」を後から
    // 答えられるようにする (今回の #1098 は、まさにそれが分からず時間を使った)。
    if (url.pathname === "/cron/vehicle-state/last" && request.method === "GET") {
      const last = await this.ctx.storage.get<VehicleStateCronLastRun>(VEHICLE_STATE_LAST_RUN_KEY);
      return Response.json({ last: last ?? null });
    }

    // 一番星突合の「すべて出す」を無人で押す (ICHIBAN_MAKECSV_CRON)。**本番の社内フォルダへ書く口**だが、
    // `/cron/*` は index.ts が DO へ渡す prefix に無いので外からは届かない (scheduled handler だけ)。
    // 他の `/cron/*` と同じく追加の認可は持たない。
    if (url.pathname === "/cron/ichiban-makecsv" && request.method === "POST") {
      return this.handleCronIchibanMakecsv(request);
    }

    // 前日分の運転日報を netprint へ登録し予約番号を LINE WORKS へ通知する
    // (Refs #874)。この worker 自身 (scheduled handler) からしか到達できない。
    if (url.pathname === "/cron/netprint" && request.method === "POST") {
      return this.handleCronNetprint(request);
    }

    // ETC 全アカウント一括実行 (kind=etc-all) のディスパッチャ DO インスタンス
    // (idFromName("etc-admin-all")、index.ts 参照) が、各アカウント固有の DO
    // (`etc-{user_id}`) に対して叩く同期スクレイプ endpoint。cron/etc と同じく
    // この worker 自身からしか到達できない (workers_dev=false、app の service
    // binding は /ws/scraper・/scraper-zip/・/dvr-api/ しか転送しない)。
    if (url.pathname === "/internal/etc-scrape" && request.method === "POST") {
      return this.handleInternalEtcScrape(request);
    }
    // ETC カード追加登録の手動 1 件 (Refs #1287)。index.ts の `POST /etc-card/register`
    // (X-Alc-Proxy-Secret) からだけ届く (/internal/* は index.ts が外から転送しない)。
    if (url.pathname === "/internal/etc-card-register" && request.method === "POST") {
      return this.handleInternalEtcCardRegister(request);
    }
    // ETC カードの「走行日を探し直す」(Refs #1287)。index.ts の `POST /etc-card/rescan`
    // (X-Alc-Proxy-Secret) が行の tenant の会社の DO (`scraper-comp-{comp_id}`) へ転送する。
    if (url.pathname === "/internal/etc-card-rescan" && request.method === "POST") {
      return this.handleInternalEtcCardRescan(request);
    }
    // この DO (`etc-{user_id}`) が ETC cron のログインで記録した種別 (Refs #1287)。担当アカウントの
    // 判定 (`pickCardRegisterAccount`) が他の DO・index.ts から読む。storage を読むだけ。
    if (url.pathname === ETC_ACCOUNT_TYPE_PATH && request.method === "GET") {
      return Response.json(await this.readOwnEtcAccountRecord());
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const token = url.searchParams.get("token");
    if (!token) {
      return new Response("Missing token", { status: 401 });
    }

    const result = await this.introspect(token, `https://${url.host}`);
    const decision = decideRelayAuth(result);
    if (decision.status !== 101) {
      return new Response("Invalid or expired token", { status: decision.status });
    }

    const kind = url.searchParams.get("kind");
    if (kind === "etc") {
      // ETC は SCRAPER_MODE (vpc-relay/http) と無関係な別経路 (管理タブ手動実行、Refs #134)。
      return this.handleEtcScrapeWs(url);
    }
    if (kind === "etc-all") {
      // ETC_ACCOUNTS 全件を一括実行 (user_id 手入力を不要にする、Refs #134)。
      return this.handleEtcScrapeAllWs(url);
    }

    // どちらの経路に入ったかを必ず残す。SCRAPER_MODE の実効値が分からないまま
    // 「WS が無言で閉じる」を追うと切り分けに時間がかかる (2026-07-30 の調査)。
    console.log(
      `DtakoScraperRelayDO route: mode=${this.env.SCRAPER_MODE ?? "(unset)"} kind=${kind ?? "(none)"} comp_id=${url.searchParams.get("comp_id") ?? "(none)"}`,
    );
    if (this.env.SCRAPER_MODE === "http") {
      return this.handleHttpScrape(url);
    }
    return this.connectVpcRelay(url);
  }

  /** 従来経路: Kagoya VPS の dtako-scraper (`/scrape/ws`) に Workers VPC binding 経由で中継する。 */
  private async connectVpcRelay(url: URL): Promise<Response> {
    // 上流 (dtako-scraper) の /scrape/ws にスクレイプパラメータをそのまま渡して接続。
    // token / session id は上流には不要なので除去して転送する。
    const upstreamParams = new URLSearchParams(url.search);
    upstreamParams.delete("token");
    upstreamParams.delete("session");
    // TODO: Workers VPC (beta) の実際のホスト/パス解決方法を deploy 前に要確認。
    // ここでは binding が private target への routing を担う前提のプレースホルダ URL。
    const upstreamUrl = `http://dtako-scraper.internal/scrape/ws?${upstreamParams.toString()}`;
    let upstreamRes: Response;
    try {
      upstreamRes = await this.env.DTAKO_SCRAPER_VPC.fetch(upstreamUrl, {
        headers: { Upgrade: "websocket" },
      });
    } catch (err) {
      // fetch 自体の throw (VPC binding の解決失敗・上流ダウン等)。従来はそのまま
      // 上位に飛んで DO の unhandled になり、browser には何も届かなかった。
      console.error(
        `DtakoScraperRelayDO connectVpcRelay fetch threw: url=${upstreamUrl} err=${err instanceof Error ? err.message : String(err)}`,
      );
      return this.rejectWithReason(
        "上流スクレイパー (dtako-scraper) に接続できません (VPC binding の fetch が失敗)",
      );
    }
    const upstreamWs = upstreamRes.webSocket;
    if (!upstreamWs) {
      // 502 を返すと browser 側は「メッセージ 0 件で切断」しか観測できず、
      // `handshake failed (comp_id 不正 / 認証エラー等)` という無関係な推測文言が
      // 表示される。実際の理由 (上流が WS upgrade を返さなかった) を WS で伝える。
      console.error(
        `DtakoScraperRelayDO connectVpcRelay no webSocket in upstream response: url=${upstreamUrl} status=${upstreamRes.status}`,
      );
      return this.rejectWithReason(
        `上流スクレイパー (dtako-scraper) が WebSocket を返しませんでした (status=${upstreamRes.status})`,
      );
    }
    upstreamWs.accept();
    this.upstream = upstreamWs;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    upstreamWs.addEventListener("message", (evt: MessageEvent) => {
      if (typeof evt.data === "string") server.send(evt.data);
    });
    upstreamWs.addEventListener("close", () => {
      this.upstream = null;
      try {
        server.close(1000, "upstream closed");
      } catch {
        // already closed
      }
    });
    upstreamWs.addEventListener("error", () => {
      this.upstream = null;
      try {
        server.close(1011, "upstream error");
      } catch {
        // already closed
      }
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  /** 新経路 (Refs ohishi-exp/dtako-scraper#22): Chromium を使わず DO 自身が theearth-np に
   * ログイン + CSV ダウンロードを行う。WS ハンドシェイクは即座に返し、スクレイプ本体は
   * `ctx.waitUntil` で背後に走らせる (fire-and-forget、進捗は WS 経由で push)。 */
  private async handleHttpScrape(url: URL): Promise<Response> {
    const compId = url.searchParams.get("comp_id");
    const startDate = url.searchParams.get("start_date");
    const endDate = url.searchParams.get("end_date");
    if (!compId || !startDate || !endDate) {
      return new Response(
        "Bad Request: SCRAPER_MODE=http では comp_id/start_date/end_date が必須です",
        { status: 400 },
      );
    }

    // このインスタンスに触れる経路 (WS 手動・/cron/dtako どちらか先に来た方) が
    // 一度だけ移送する (Refs #205-55 条件10)。compId を知っているのはここと
    // handleCronDtako だけ — alarm() 単体では compId を復元できない
    // (`migrateLegacyScrapeJobsOnce` の docs 参照)。
    await migrateLegacyScrapeJobsOnce(this.ctx.storage, compId);

    // 取り残された `fold_state: "running"` を終端に倒す (Refs #945)。取り込み本体の
    // 孤児回収 (`recoverOrphan`) と同じ「次を始める前に前回の残骸を片付ける」位置。
    // **進捗応答 (`handleCronDtakoProgress`) ではやらない** — あれは read-only。
    await reapStaleFolds(this.ctx.storage, Date.now());

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    this.ctx.waitUntil(
      this.runHttpScrapeJob(server, { compId, startDate, endDate }).catch((err) => {
        console.error("DtakoScraperRelayDO handleHttpScrape unexpected error:", err);
        this.sendSafely(server, { event: "error", message: "予期しないエラーが発生しました" });
        this.closeSafely(server, 1011, "unexpected error");
      }),
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  /** この DO インスタンス内でスクレイプ job を直列化する共通キュー。WS 手動
   * トリガーと cron 無人実行が同一 comp_id / ETC アカウントに重なっても直列に
   * 捌かれる (issue #22 の設計どおり)。`scrapeQueue` (`PromiseQueue`) への薄い
   * delegator (Refs #237、theearthQueue と実装元を統合)。 */
  private async enqueueScrape<T>(job: () => Promise<T>): Promise<T> {
    return this.scrapeQueue.enqueue(job);
  }

  /** 同一 comp_id (= この DO インスタンス) 内でのスクレイプ直列化。 */
  private async runHttpScrapeJob(
    server: WebSocket,
    params: { compId: string; startDate: string; endDate: string },
  ): Promise<void> {
    this.sendSafely(server, { event: "progress", comp_id: params.compId, step: "queued" });
    await this.enqueueScrape(() => this.executeScrape(server, params));
  }

  // -------------------------------------------------------------------------
  // Cron (無人実行) — Refs ohishi-exp/dtako-scraper#22 /
  // ohishi-exp/browser-render-rust#14。VPS / GCE cron からの移行。
  // -------------------------------------------------------------------------

  /** POST /cron/dtako — body {comp_id, start_date, end_date}。WS 経路の
   * executeScrape と同じ scrapeViaHttp + alc-internal-proxy アップロードを、
   * WS なしで実行する。 */
  private async handleCronDtako(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; start_date?: unknown; end_date?: unknown; origin?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id : "";
    const startDate = typeof body.start_date === "string" ? body.start_date : "";
    const endDate = typeof body.end_date === "string" ? body.end_date : "";
    if (!compId || !startDate || !endDate) {
      return Response.json({ error: "comp_id / start_date / end_date が必要です" }, { status: 400 });
    }

    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json(
        { error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` },
        { status: 500 },
      );
    }

    // この comp_id への初回アクセスなら、この PR より前に投入された孤児
    // (`scrape-job:*` の pending/running) を新キューへ一度だけ移送する (Refs
    // #205-55 条件10)。
    await migrateLegacyScrapeJobsOnce(this.ctx.storage, compId);

    // 取り残された `fold_state: "running"` を終端に倒す (Refs #945)。取り込み本体の
    // 孤児回収 (`recoverOrphan`) と同じ「次を始める前に前回の残骸を片付ける」位置。
    // **進捗応答 (`handleCronDtakoProgress`) ではやらない** — あれは read-only。
    await reapStaleFolds(this.ctx.storage, Date.now());

    // 受理した時点で pending を記録する。**waitUntil の外で await** — ここで
    // 待たないと、202 を返した直後に progress を引いても pending すら見えない
    // (Refs #205-43)。書き込み自体の失敗は recordScrapeJob 内で握って本体を止めない。
    //
    // **実行はここではもう起こさない。** キューの実体は storage (`scrape-queue`)
    // に置き、`alarm()` が drain する (Refs #205-55) — DO が deploy/evict で
    // 再作成されても、メモリ上の `waitUntil` ではなく storage + alarm が実行を
    // 引き継ぐ。
    const jobKey = scrapeJobKey(startDate, endDate);
    await recordScrapeJob(this.ctx.storage, jobKey, { state: "pending" });
    await pushScrapeQueueItem(this.ctx.storage, {
      jobKey,
      compId,
      startDate,
      endDate,
      ...(body.origin === DTAKO_DAILY_ORIGIN ? { daily: true } : {}),
    });
    return Response.json({ accepted: true, comp_id: compId }, { status: 202 });
  }

  private async runCronDtakoScrape(
    account: DtakoAccountRaw,
    range: { startDate: string; endDate: string },
    jobKey: string,
    /** 日次 cron から来た取り込みか (`QueuedDtakoScrapeItem.daily`)。乗務員未登録の運行を成功メールに載せるのはこれが true のときだけ。 */
    daily = false,
  ): Promise<void> {
    const logBase = { cron: "dtako", comp_id: account.comp_id, range: `${range.startDate}..${range.endDate}` };
    // started_at / phase を記録する (Refs #205-55 条件3)。phase は "pre_upload"
    // から始める — まだ破壊的操作 (has_kudgivt リセット) に触れていない。
    await recordScrapeJob(this.ctx.storage, jobKey, {
      state: "running",
      started_at: new Date().toISOString(),
      phase: "pre_upload",
    });
    // 段階別 (login/csv_get/stage1/stage2) の所要 ms (Refs #205-52)。成功/失敗
    // どちらでも finally で 1 行出す — **失敗時のログだけで「どの段が何ms掛かったか
    // (= timeout に当たったか当たっていないか)」の両方向が読める**ようにする。
    const timer = new PhaseTimer();
    // ★ **try の外**で解決する (Refs #967)。失敗時の LINE WORKS 通知
    // (`notifyScrapeFailure`) は同じ shared secret を使うが、catch からは try
    // ブロック内の const が見えない。解決は binding を読むだけで theearth を
    // 叩かないので、ここへ動かしても上流への往復は 1 回も増えない。
    // **`if (!sharedSecret)` の早期 return は動かさない** — 「zip を取ってから
    // 破棄する」という現行の順序と文言をそのまま残す。
    //
    // **★ `.catch()` を外さないこと。** Secrets Store binding の `.get()` は
    // reject しうる。try の中に居た頃はその reject を下の catch が拾って
    // `state: "failed"` + 履歴に落としていたが、**try の外へ出した今は
    // `runCronDtakoScrape` ごと抜けて `alarm()` まで飛ぶ** — job が `running` の
    // まま失敗記録も残らない (#967 で通知を足す前より悪くなる)。空文字に倒せば
    // 下の早期 return が従来どおり loud fail する。**理由は捨てずに message へ
    // 添える** (「未設定」と「取得に失敗」を運用者が区別できるように)。
    let secretDetail = "";
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET).catch((err) => {
      secretDetail = ` — 取得に失敗: ${describeUnknownError(err)}`;
      return "";
    });
    // 取り込みは成功したが後段 (分割・要再計算・畳み直し) が落ちた理由 (Refs #1206)。
    // **1 回の取り込みにつき通知は最大 1 通** — 複数起きたら理由を並べて最後に 1 回送る。
    // 中身は固定の語 + 件数だけ (生のエラー文・key・運行NO は入れない)。
    const alertReasons: string[] = [];
    try {
      const scrape = () =>
        scrapeViaHttp(
          {
            compId: account.comp_id,
            userName: account.user_name,
            userPass: account.user_pass,
            startDate: range.startDate,
            endDate: range.endDate,
          },
          (step) => console.log(JSON.stringify({ ...logBase, step })),
          undefined,
          {},
          timer,
        );
      // ログイン直後に theearth がセッションを切ることがある (75700192 の 2026-11-27: ログインの直後に
      // ログイン画面への 302)。ここはまだ phase: pre_upload (alc に何も送っていない) なので、**1 回だけ**
      // ログインし直して取り直す (scrapeViaHttp は呼ぶたびに新しくログインする)。2 回目も切れたら下の catch で
      // 今までどおり failed + 通知。1 回の job のログインは最大 2 回 (人のセッションを蹴る回数を増やしすぎない)。
      // アップロードより後では再試行しない (取り込みは壊す操作。#205-55 の fail-closed と同じ理由)。
      let zip: ArrayBuffer;
      try {
        zip = await scrape();
      } catch (err) {
        if (!(err instanceof VenusSessionExpiredError)) throw err;
        console.warn(JSON.stringify({ ...logBase, status: "session_expired_relogin", message: err.message }));
        zip = await scrape();
      }
      // 日次 zip に料金所 (KUDGSIR.csv) が入っているか (Refs #1287)。ETC カードの走行日の確認段
      // (`confirmEtcRunsFromZip`) の材料で、無いと確認が一度も動かない (本番の cron の zip で実際に
      // 4 日続けて無かった)。**取得の段で 1 行だけ warn し、失敗にはしない** — 料金所を通らない日も
      // ありうるため。確認段の `no_kudgsir` (log) とは status の語で区別する。
      const zipEntries = listZipEntryNames(zip);
      if (!zipEntries.includes("KUDGSIR.csv")) {
        console.warn(JSON.stringify({ ...logBase, status: "cron_zip_without_kudgsir", entries: zipEntries }));
      }

      if (!sharedSecret) {
        const message = `INTERNAL_SHARED_SECRET 未設定のためアップロード不能 (zip は破棄)${secretDetail}`;
        console.error(JSON.stringify({ ...logBase, status: "error", message }));
        await recordScrapeJob(this.ctx.storage, jobKey, { state: "failed", error: message });
        await this.recordCronScrapeHistory(account, range, { kind: "error", message });
        // LINE WORKS は同じ secret が要るので送れない (notifyScrapeFailure がそう記録する)。
        // メールは secret に依らないので届く。理由は固定の語 (取得失敗の生の文は載せない)。
        await this.notifyScrapeFailure(logBase, account, range, ALERT_REASON_NO_SHARED_SECRET, false, sharedSecret);
        return;
      }
      // ★ 破壊的操作 (has_kudgivt を FALSE に戻すアップロード) の fetch を発火する
      // 直前。alc の process_zip はリクエストが届いた時点で有効になるので、
      // **応答を待たずに DO が死んでも「壊した後」と正しく判定できるよう**、
      // 発火前に必ず phase を post_upload へ倒しておく (Refs #205-55)。
      await recordScrapeJob(this.ctx.storage, jobKey, { state: "running", phase: "post_upload" });
      const uploadBody = await uploadDtakoZipViaAlcInternalProxy(
        { sharedSecret, tenantId: account.tenant_id, filename: "csvdata.zip", zipBytes: zip },
        this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
      );
      const outcome = parseAlcUploadResponse(uploadBody);
      const line = {
        ...logBase,
        zip_bytes: zip.byteLength,
        upload: uploadBody.slice(0, 200),
        upload_id: outcome.uploadId,
        split_failed: outcome.splitFailed,
      };
      // cron には画面もリトライの当てもない (`/api/split-csv/{id}` は
      // alc-internal-proxy の path allowlist に無いので DO からは 403、Refs
      // #205-40) ので、**分割の失敗は error レベルで鳴らす**。握り潰すと該当運行が
      // 読み取り側 (has_kudgivt = TRUE 絞り) から黙って消える。復旧は管理画面の
      // 「CSV分割」/「未分割をまとめて分割」で行う。診断ログは Tail Worker 側に出る。
      //
      // **進捗としては `done`。** アップロード自体は成功しているので、
      // split_failed の件数はレコードに残すだけで state は failed にしない
      // (get_dtako_scrape_status の split_failed / unsplit_total 側の役目)。
      if (outcome.splitFailed !== null && outcome.splitFailed > 0) {
        alertReasons.push(splitFailedAlertReason(outcome.splitFailed));
        console.error(
          JSON.stringify({
            ...line,
            status: "split_failed",
            message: `取り込みは成功したが CSV 分割が ${outcome.splitFailed} 件失敗した (該当運行が読み取り側から消える)`,
          }),
        );
      } else {
        console.log(JSON.stringify({ ...line, status: "success" }));
      }
      await recordScrapeJob(this.ctx.storage, jobKey, {
        state: "done",
        upload_id: outcome.uploadId,
        split_failed: outcome.splitFailed,
      });
      // **無人実行を alc の履歴に載せる** (Refs #931)。ここまでで取り込みの成否は
      // 既に記録済みなので、履歴が書けなくても上の記録は変わらない。
      await this.recordCronScrapeHistory(
        account,
        range,
        outcome.splitFailed !== null && outcome.splitFailed > 0
          ? { kind: "split_failed", splitFailed: outcome.splitFailed }
          : { kind: "success" },
      );
      // ETC カード追加登録の確認段 (Refs #1287)。取り込みは上で記録済み。この呼び出しは
      // 例外を外へ出さない (`confirmEtcRunsFromZip` の doc) — 取り込みの結果を道連れにしない。
      await this.confirmEtcRunsFromZip(account, zip, range, jobKey);
      // 乗務員未登録のまま走った運行をメール (成功・取り込み後の失敗) に載せる行 (Refs ippoan/alc-app#676)。throw しない。
      // 日次 cron の経路だけ — 手動の取り直し (scrape-dispatch / MCP) では同じ読取日を再び載せない。
      const driver0Lines = daily ? await this.driver0MailLinesFromZip(logBase, zip) : [];
      // 取り込み本体はここで完了済み (state: "done" 記録済み)。この先で fold が
      // 何をしようと、上の記録は変わらない (条件3: fold 失敗が取り込みを道連れ
      // にしない)。cron 経路は元々 ctx.waitUntil の中なので、ここで await して
      // 待ち時間を伸ばして良い (WS 経路の executeScrape とは違い、閉じるべき
      // 接続が無い)。
      //
      // **二重に catch する。** `foldAfterIngest` 自身が全部 catch する設計だが、
      // ここは既に取り込み成功を記録した"後"の try ブロック内 — 万一
      // `foldAfterIngest` が想定外に throw すると、下の catch が取り込みの
      // 成否を "failed" で上書きしてしまう (条件3 違反)。それを避けるための
      // 保険。
      //
      // fold の**前**に「要再計算」を 1 回流す (upload はここまでで成功済み)。
      // `recalcPendingAfterIngest` は throw しないので取り込みの記録は動かない。
      const recalcReason = recalcPendingAlertReason(
        await this.recalcPendingAfterIngest(account, sharedSecret, logBase),
      );
      if (recalcReason) alertReasons.push(recalcReason);
      let foldMailLine: string | null = null;
      try {
        const fold = await this.foldAfterIngest(account, range, jobKey, outcome);
        if (fold.alertReason) alertReasons.push(fold.alertReason);
        foldMailLine = fold.mailLine;
      } catch (foldErr) {
        console.error(
          JSON.stringify({
            kintai_fold: "unexpected_error_outer",
            comp_id: account.comp_id,
            error: describeUnknownError(foldErr),
          }),
        );
      }
      if (alertReasons.length > 0) {
        // 取り込みは成功して zip が手元にあるので、乗務員未登録の運行は失敗のメールにも載せる (Refs ippoan/alc-app#676)
        await this.notifyScrapeFailure(logBase, account, range, alertReasons.join(" / "), false, sharedSecret, driver0Lines);
      } else {
        // 成功もメールで知らせる (LINE WORKS には送らない)。届かなければ経路の故障と分かる
        await sendScrapeAlertEmail(
          scrapeAlertEmailDeps(this.env),
          buildScrapeSuccessSubject(range.startDate, range.endDate),
          buildScrapeSuccessBody(account.comp_id, range.startDate, range.endDate, foldMailLine, driver0Lines),
          logBase,
        );
      }
    } catch (err) {
      const { message, evidence } = describeScrapeFailure(err);
      // 原本を R2 へ残す (Refs #633-22)。**console だけでは数日で消える** —
      // Tail Worker は Workers Logs へ転写するだけで保存しないので、2026-08-01 の
      // `id=rdoSelect1 が見つかりません` は 3 日後には原本がどこにも無かった。
      // 何を残して何を残さないか (空 ZIP は残さない等) は `scrape-error-artifact.ts`。
      const artifactKey = await this.saveScrapeErrorArtifact(err, account.comp_id, jobKey);
      // evidence がある時 (= TheearthPageMismatchError) だけ本文抜粋/status/
      // content-type/経過msをログに載せる。DO storage の `error` は短い要約のみ
      // (Refs #205-52 条件6 — 本文は response 由来なので credential は含まないが、
      // 進捗レコードを肥大させない)。**`bodyPrefix` は載せない** — 生の HTML は
      // R2 側の役目 (ログを膨らませない)。
      console.error(
        JSON.stringify({
          ...logBase,
          status: "error",
          message,
          ...(evidence ? { evidence } : {}),
          ...(artifactKey ? { error_artifact: artifactKey } : {}),
        }),
      );
      await recordScrapeJob(this.ctx.storage, jobKey, { state: "failed", error: message });
      // **失敗こそ履歴に残す** — 載せないと「落ちた日が履歴から消える」= #931 の穴
      // そのものが残る。
      await this.recordCronScrapeHistory(account, range, { kind: "error", message });
      // **人へ届ける** (Refs #967)。上の 3 つ (console / DO storage / alc 履歴) は
      // どれも人が見に行かないと分からない。**durable な記録を全部書き終えてから**
      // 送る — 通知が落ちても失敗が記録から消えないように。
      // 後段で既に理由を集めていたら (throw がその後で起きた場合)、並べて 1 通にする。
      await this.notifyScrapeFailure(
        logBase,
        account,
        range,
        [...alertReasons, message].join(" / "),
        artifactKey !== null,
        sharedSecret,
      );
    } finally {
      const { phases, totalMs } = timer.report();
      console.log(JSON.stringify({ ...logBase, scrape_phase_timing: phases, total_ms: totalMs }));
    }
  }

  /**
   * スクレイプ失敗を LINE WORKS へ 1 通送る (Refs #967)。**グルーだけ** — 宛先の
   * 検証も文面の組み立ても `scrape-alert.ts` (100% gate) が持つ。
   *
   * **リトライではない。** 失敗した取り込みをやり直さないし、送信に失敗しても
   * 送り直さない (ユーザー判断 2026-08-29 — 本番のスクレイプが上流 theearth を
   * 叩く回数を 1 回も増やさない)。送り先は `AUTH_WORKER` service binding =
   * rust-alc-api なので、この 1 通で theearth への往復は増えない。
   *
   * **単位は「`runCronDtakoScrape` 1 回の失敗 = 1 通」** で、重複抑制も連続失敗の
   * 閾値も持たない (netprint cron と同じ流儀)。
   *
   * **best-effort** (netprint cron の catch と同じ) — 取り込みの成否は既に記録
   * 済みで、通知が落ちてもそれを覆さない。ただし**黙って落ちない**: 送らなかった /
   * 送れなかった理由は必ず `console.error` に 1 行出す。「通知が来ない」は
   * 「失敗していない」と見分けが付かないため。
   */
  private async notifyScrapeFailure(
    logBase: Record<string, unknown>,
    account: DtakoAccountRaw,
    range: { startDate: string; endDate: string },
    message: string,
    artifactSaved: boolean,
    sharedSecret: string,
    /** 乗務員未登録のまま走った運行の行 (`driver0MailLinesFromZip`)。メールの本文の末尾にだけ足す。 */
    driver0Lines: readonly string[] = [],
  ): Promise<void> {
    const text = buildScrapeFailureNotification({
      compId: account.comp_id,
      startDate: range.startDate,
      endDate: range.endDate,
      message,
      artifactSaved,
    });
    // LINE WORKS とメールは**互いに独立** (Refs #1206)。どちらも throw しないが、
    // 片方の未設定・失敗がもう片方を止めないよう並べて待つ。
    await Promise.all([
      this.notifyScrapeFailureViaLineworks(logBase, text, sharedSecret),
      sendScrapeAlertEmail(
        scrapeAlertEmailDeps(this.env),
        buildScrapeAlertSubject(range.startDate, range.endDate),
        buildScrapeFailureMailBody(text, driver0Lines),
        logBase,
      ),
    ]);
  }

  /**
   * 乗務員未登録 (対象乗務員CD=0) のまま 10km 以上走った運行を、成功・失敗のメールの本文に足す行にする
   * (Refs ippoan/alc-app#676)。**グルーだけ** — 拾い方と文面は `driver0-alert.ts` (100% gate)。
   *
   * 材料は取り込んだばかりの日次 zip の KUDGURI.csv (= 前日の読取日 1 日分) なので、状態を持たずに
   * 同じ運行を 2 度載せない。0 件なら空。**throw しない** (取り込みの記録は済んでいる)。
   * 確かめられなかった理由は `console.error` に 1 行出す (「載っていない」と「0 件」を分ける)。
   */
  private async driver0MailLinesFromZip(
    logBase: Record<string, unknown>,
    zip: ArrayBuffer,
  ): Promise<string[]> {
    const base = { ...logBase, step: "driver0_alert" };
    try {
      const csv = await readZipFile(zip, "KUDGURI.csv");
      if (!csv) {
        console.error(JSON.stringify({ ...base, status: "driver0_alert_not_checked", reason: "zip に KUDGURI.csv がありません" }));
        return [];
      }
      const runs = findDriver0Runs(decodeCsvBytes(csv));
      console.log(JSON.stringify({ ...base, status: "checked", driver0_runs: runs.length }));
      return driver0MailLines(runs);
    } catch (err) {
      console.error(JSON.stringify({ ...base, status: "driver0_alert_failed", reason: describeUnknownError(err) }));
      return [];
    }
  }

  /** [`notifyScrapeFailure`] の LINE WORKS 側 (Refs #967)。throw しない。 */
  private async notifyScrapeFailureViaLineworks(
    logBase: Record<string, unknown>,
    text: string,
    sharedSecret: string,
  ): Promise<void> {
    const target = resolveScrapeAlertTarget(this.env.SCRAPE_ALERT_TARGET);
    if (!target.ok) {
      console.error(
        JSON.stringify({ ...logBase, status: "scrape_alert_not_sent", reason: target.error }),
      );
      return;
    }
    if (!sharedSecret) {
      console.error(
        JSON.stringify({
          ...logBase,
          status: "scrape_alert_not_sent",
          reason: "INTERNAL_SHARED_SECRET 未設定のためスクレイプ失敗の通知を送っていません",
        }),
      );
      return;
    }
    try {
      await sendLineworksTextViaAlcInternalProxy(
        {
          sharedSecret,
          destination: target.destination,
          text,
        },
        this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
      );
    } catch (notifyErr) {
      console.error(
        JSON.stringify({
          ...logBase,
          status: "scrape_alert_send_failed",
          reason: describeUnknownError(notifyErr),
        }),
      );
    }
  }

  /**
   * スクレイプ失敗の原本の R2 prefix (`wrangler.toml` の `DTAKO_SCRAPE_R2_PREFIX`)。
   *
   * **書く側 (`saveScrapeErrorArtifact`) と読む側 (`handleCronDtakoScrapeErrors` /
   * `handleCronDtakoScrapeErrorObject`) で同じ 1 か所から取る** — 既定値を書き写すと、
   * 片方だけ直した時に「書いている場所と違う場所を読んで 0 件」が作れてしまい、しかも
   * その 0 件は「原本が無い」と全く同じ見た目になる (Refs #1052)。
   */
  private resolveScrapeErrorPrefix(): string {
    return this.env.DTAKO_SCRAPE_R2_PREFIX || "dtako-scrape";
  }

  /**
   * POST /cron/dtako/scrape-errors — body `{comp_id, job_key?, limit?}`。
   * `{prefix}-errors/{comp_id}/[{job_key}/]` を list して**キー / サイズ / 保存時刻**を
   * 新しい順に返す (Refs #1052)。
   *
   * **読むだけ。** `put` / `delete` はこの経路に 1 行も無い。`/cron/dtako/operation-zip`
   * と違い theearth へは繋がないので、`enqueueScrape` (theearth セッションの直列化) にも
   * 乗せない。
   *
   * 件数は既定 50 件で切る (`SCRAPE_ERROR_LIST_DEFAULT_LIMIT`) が、**`total` /
   * `truncated` / `counts_by_job_key` は切る前の全件から出す** — 「どの読取日が繰り返し
   * 落ちているか」が調査の入口なので、一覧が切れていても分布だけは正しく読めるように
   * する。整形は `scrape-error-reader.ts` の pure 関数 (100% gate) が持ち、ここは
   * bucket を list して渡すだけ。
   */
  private async handleCronDtakoScrapeErrors(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; job_key?: unknown; limit?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const parsed = parseScrapeErrorListRequest(body);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return Response.json({ error: "DTAKO_R2 binding が未設定です" }, { status: 503 });
    const prefix = this.resolveScrapeErrorPrefix();
    const listPrefix = scrapeErrorListPrefix(prefix, parsed.compId, parsed.jobKey);
    const objects = await this.listAllR2(bucket, listPrefix);
    return Response.json({
      prefix: listPrefix,
      ...buildScrapeErrorListing(objects, prefix, parsed.limit),
    });
  }

  /**
   * POST /cron/dtako/scrape-error-object — body `{key, full?}`。原本 1 件を返す
   * (Refs #1052)。
   *
   * **既定では本文を先頭 4096 文字で切り、`<title>` だけ別に返す** — 原本は theearth の
   * HTML で、セッション ID 等が埋まっている可能性があるため (親指示 2026-08-29)。全文は
   * `full: true` を明示した時だけ。切ったことは `body_truncated` / `body_chars` に出る。
   *
   * **key は `{prefix}-errors/` 配下しか受け付けない** (`parseScrapeErrorObjectRequest`)
   * — `DTAKO_R2` は ETC 明細 CSV / 拘束サマリ / 賃金マスタ / NET780 と同じ bucket なので、
   * ここを開けると bucket 全体の read 口になる。**読むだけ。**
   */
  private async handleCronDtakoScrapeErrorObject(request: Request): Promise<Response> {
    let body: { key?: unknown; full?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const prefix = this.resolveScrapeErrorPrefix();
    const parsed = parseScrapeErrorObjectRequest(body, prefix);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return Response.json({ error: "DTAKO_R2 binding が未設定です" }, { status: 503 });
    const obj = await bucket.get(parsed.key);
    if (!obj) return Response.json({ error: `key が見つかりません: ${parsed.key}` }, { status: 404 });
    // 原本の実測は 7〜11KB。上限を大きく超えるものは「原本ではない何か」なので、
    // 黙って途中まで返さずサイズを名指しして断る (壊れた本文を返さない、
    // `operation-zip.ts` の `omitted` と同じ流儀)。
    if (obj.size > SCRAPE_ERROR_MAX_OBJECT_BYTES) {
      return Response.json(
        {
          error: `原本が上限 ${SCRAPE_ERROR_MAX_OBJECT_BYTES} bytes を超えています (${obj.size} bytes)`,
          key: parsed.key,
          bytes: obj.size,
          limit_bytes: SCRAPE_ERROR_MAX_OBJECT_BYTES,
        },
        { status: 413 },
      );
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    return Response.json(
      buildScrapeErrorObjectPayload({
        key: parsed.key,
        prefix,
        bytes,
        contentType: obj.httpMetadata?.contentType ?? null,
        full: parsed.full,
        uploaded: obj.uploaded ?? null,
      }),
    );
  }

  /**
   * スクレイプ失敗の原本を R2 へ保存する (Refs #633-22)。保存した key を返す
   * (保存しなかった / できなかった時は `null`)。
   *
   * **失敗しても本体を止めない。** これは診断のための書き込みで、ここで throw
   * すると「取り込みが落ちた理由」より「証拠が保存できなかった」が上に出てしまう
   * (`recordScrapeJob` と同じ流儀、Refs #205-43 条件3)。ETC の
   * `EtcMeisaiNotCsvError` 保存も同型で握っている。
   */
  private async saveScrapeErrorArtifact(
    err: unknown,
    compId: string,
    jobKey: string,
  ): Promise<string | null> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return null;
    const artifact = buildScrapeErrorArtifact(err, {
      prefix: this.resolveScrapeErrorPrefix(),
      compId,
      jobKey,
      nowMs: Date.now(),
    });
    if (!artifact) return null;
    try {
      await bucket.put(artifact.key, artifact.body, {
        httpMetadata: { contentType: artifact.contentType },
      });
      return artifact.key;
    } catch (putErr) {
      console.error(
        JSON.stringify({
          scrape_error_artifact: "put_failed",
          comp_id: compId,
          job: jobKey,
          key: artifact.key,
          error: describeUnknownError(putErr),
        }),
      );
      return null;
    }
  }

  /** fold の進捗を `scrape-job:{jobKey}` に**重ねる**唯一の口 (Refs #595)。
   * `state` は触らず、既存レコードが無ければ書かない ([`decideFoldRecord`] の doc
   * に理由)。**書かなかったことを黙って捨てない** — 画面 (WS) 経路では
   * `skipped_no_record` が正常な既定値なので `console.log`、storage の失敗
   * (`error`) だけ `console.error` で鳴らす。 */
  private async recordFold(jobKey: string, patch: ScrapeJobFoldPatch): Promise<void> {
    const outcome = await recordFoldProgress(this.ctx.storage, jobKey, patch);
    if (outcome === "written") return;
    const line = JSON.stringify({
      kintai_fold: "progress_not_recorded",
      job: jobKey,
      outcome,
      fold_state: patch.fold_state,
    });
    if (outcome === "error") console.error(line);
    else console.log(line);
  }

  /**
   * 取り込み (アップロード) 成功後に勤怠の畳み直しを蹴る (Refs
   * ohishi-exp/rust-ichibanboshi#205 の 10)。
   *
   * **取り込み本体を絶対に道連れにしない** — 呼び出し元は取り込みの成否記録を
   * 終えた"後"にこれを呼ぶこと。ここでは例外を外へ投げない (全部 catch する)。
   *
   * **★ 進捗レコードの `state` には一切触らない** (Refs #595)。fold は取り込みの
   * 成否を語る立場に無い。旧実装は `{ state: "done", fold_state: … }` を書いており、
   * **`recordScrapeJob` の `pending` リセットを通らない画面 (WS) 経路**では
   * ①レコードが無い読取日に架空の `done` を生やし ②`failed` + `error` のレコードを
   * `done` に化けさせて `error` を道連れに残していた ([`decideFoldRecord`] の doc)。
   *
   * **`split_failed > 0` の間は skip する。** rust-alc-api の
   * `has_kudgivt = TRUE` フィルタにより、split が終わっていない運行は fold の
   * 入力 (`GET /api/dtako/events`) からそもそも見えない (`decideFoldTrigger` の
   * docs 参照、`rust-alc-api/crates/alc-dtako/src/dtako_events.rs` で確認済み)。
   * ここで畳むと「不完全なデータで上書きし、しかも成功したように見える」—
   * 何もしない方がまだマシ、という判断 (Refs #205 監督)。
   */
  private async foldAfterIngest(
    account: DtakoAccountRaw,
    range: { startDate: string; endDate: string },
    jobKey: string,
    uploadOutcome: AlcUploadOutcome | null,
  ): Promise<FoldOutcome> {
    try {
      // **`KINTAI_COMP_ID` / `KINTAI_COMP_IDS` の宣言をそのまま判定に使う** (値をコピーしない、
      // Refs #633-22)。対象外の会社で fold を回すと畳み先が 403 を返し、恒久的な
      // `fold_state: "failed"` になって本物の失敗が埋もれる (`judgeFoldScope` の doc)。
      const decision = decideFoldTrigger(uploadOutcome, {
        compId: account.comp_id,
        kintaiCompId: this.env.KINTAI_COMP_ID,
        // fold は Supabase / alc だけを読み書きするので集合の会社でも回す
        kintaiCompIds: this.env.KINTAI_COMP_IDS,
      });
      if (!decision.run) {
        // **理由を必ず添える** (Refs #944)。`skipped_out_of_scope` は「対象外だから
        // 飛ばした」としか読めず、直前まで同じ読取日が 403 で落ちていた場合に
        // 「壊れているのを黙らせた」と区別が付かない。
        await this.recordFold(jobKey, {
          fold_state: FOLD_SKIP_STATE[decision.reason],
          fold_skip_reason: decision.detail,
        });
        return { alertReason: null, mailLine: foldSkippedMailLine(decision.reason) };
      }

      const months = monthsCoveredByRange(range.startDate, range.endDate);
      if (months.length === 0) {
        await this.recordFold(jobKey, {
          fold_state: "failed",
          fold_error: `不正な日付範囲: ${range.startDate}..${range.endDate}`,
        });
        return { alertReason: ALERT_REASON_FOLD_FAILED, mailLine: null };
      }

      // 同一 comp_id (= この DO インスタンス) 内で fold の多重起動を防ぐ
      // (cron と手動 WS が同時に触っても直列に捌く、scrapeQueue と同じ理由)。
      return await this.foldQueue.enqueue(() => this.runFoldMonths(account, jobKey, months));
    } catch (err) {
      console.error(
        JSON.stringify({
          kintai_fold: "unexpected_error",
          comp_id: account.comp_id,
          error: describeUnknownError(err),
        }),
      );
      return { alertReason: null, mailLine: null };
    }
  }

  /**
   * 取り込み (upload) の一区切りの後に **1 回だけ** 呼ぶ「要再計算」の一括処理
   * (`POST /api/recalculate-pending`、Refs ippoan/alc-dtako-worker#23)。取り込みは日別を
   * 書かず印だけを付けるので、呼ばないと取り込んだ日の日別が空のまま残る。
   *
   * **呼ぶのは upload が 1 件でも成功したときだけ**で、`foldAfterIngest` の前 (fold の
   * 入力は alc の events だが、日別が確定してから畳む順に揃える)。**throw しない** —
   * 失敗は結果とログに載せるだけで、取り込み・fold は止めない。件数だけをログに出し、
   * 識別子 (乗務員・運行) は出さない。
   */
  private async recalcPendingAfterIngest(
    account: DtakoAccountRaw,
    sharedSecret: string,
    logBase: Record<string, unknown>,
  ): Promise<RecalcPendingResult> {
    const result = await recalcPendingViaAlcInternalProxy(
      { sharedSecret, tenantId: account.tenant_id },
      this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
    );
    const line = {
      ...logBase,
      recalculate_pending: result.error ? "error" : result.remaining > 0 ? "truncated" : "ok",
      processed: result.processed,
      failed: result.failed,
      remaining: result.remaining,
      rounds: result.rounds,
    };
    if (result.error || result.remaining > 0 || result.failed > 0) {
      console.error(JSON.stringify({ ...line, ...(result.error ? { error: result.error } : {}) }));
    } else {
      console.log(JSON.stringify(line));
    }
    return result;
  }

  /**
   * [`foldAfterIngest`] からキュー越しに呼ばれる本体。対象月ぶんを順に
   * `foldMonth` (`kintai-relay.ts`) へ渡す。1 か月あたりのページ数上限は
   * `foldMonth` 側が持つ — ここでは複数月ぶんの結果を合算して記録するだけ。
   *
   * `relayKintaiRecalc` / `buildDeps` を HTTP self-call (`/kintai-relay/recalc`)
   * 経由にしないのは、この DO が既に取り込んだ会社 (`account.comp_id`) を持っているため
   * — `/kintai-relay/recalc` は `env.KINTAI_COMP_ID` 前提の口 (MCP tool 用)。
   */
  private async runFoldMonths(
    account: DtakoAccountRaw,
    jobKey: string,
    months: string[],
  ): Promise<FoldOutcome> {
    const startedMs = Date.now();
    await this.recordFold(jobKey, {
      fold_state: "running",
      fold_started_at: new Date().toISOString(),
      fold_months: months,
    });
    try {
      // recalc は勤怠 Worker にしか送らない (`buildDeps`)。書き込みの token はここで 1 回だけ読む
      const scope = await this.kintaiScopeFor(true);
      if (!kintaiReader(this.env, account.comp_id, scope)) {
        await this.recordFold(jobKey, { fold_state: "not_configured", fold_error: KINTAI_WORKER_UNAVAILABLE });
        return { alertReason: ALERT_REASON_FOLD_NOT_CONFIGURED, mailLine: null };
      }
      const writeToken = await this.kintaiWriteTokenFor(account.comp_id, "kintai_fold");
      const deps = buildDeps({ kintai: this.env.KINTAI, compId: account.comp_id, scope, writeToken });

      let totalPages = 0;
      let totalDriversWritten = 0;
      let anyCapped = false;
      for (const month of months) {
        const report = await foldMonth(deps, { month, apply: true });
        totalPages += report.pages + (report.attemptedGateClose ? 1 : 0);
        totalDriversWritten += report.driversWritten;
        if (report.capped) anyCapped = true;
        console.log(
          JSON.stringify({ kintai_fold: "month_done", comp_id: account.comp_id, ...report }),
        );
      }

      await this.recordFold(jobKey, {
        fold_state: anyCapped ? "capped" : "done",
        fold_pages: totalPages,
        fold_drivers_written: totalDriversWritten,
      });
      return {
        alertReason: null,
        mailLine: anyCapped
          ? FOLD_CAPPED_MAIL_LINE
          : foldDoneMailLine({
              months,
              driversWritten: totalDriversWritten,
              pages: totalPages,
              elapsedMs: Date.now() - startedMs,
            }),
      };
    } catch (err) {
      const message = describeUnknownError(err);
      console.error(
        JSON.stringify({ kintai_fold: "failed", comp_id: account.comp_id, months, message }),
      );
      await this.recordFold(jobKey, { fold_state: "failed", fold_error: message });
      return { alertReason: ALERT_REASON_FOLD_FAILED, mailLine: null };
    }
  }

  /** GET /cron/dtako/progress — この DO インスタンス (= 1 comp_id) の
   * `/cron/dtako` 進捗一覧。read-only (Refs #205-43)。
   *
   * **★ ここに載るのは無人実行 (`/cron/dtako`) だけ** (Refs #595)。画面 (WS) からの
   * 手動スクレイプは `recordScrapeJob` を呼ばないので 1 件も増えない — **「画面から
   * 取り直したのに progress が動かない = 効いていない」と読まれる**ので、応答自身に
   * そう書く (`handleScrapeHistory` の `note` と同じ流儀)。画面経路の結果は alc 側の
   * `GET /api/scraper/history` に載る。 */
  private async handleCronDtakoProgress(): Promise<Response> {
    try {
      const order = (await this.ctx.storage.get<string[]>(SCRAPE_JOB_ORDER_KEY)) ?? [];
      const records = await Promise.all(
        order.map((d) => this.ctx.storage.get<ScrapeJobRecord>(SCRAPE_JOB_KEY_PREFIX + d)),
      );
      const queue = records
        .filter((r): r is ScrapeJobRecord => r != null)
        .map((r) => annotateFoldStaleness(r, Date.now()));
      const counts = { pending: 0, running: 0, done: 0, failed: 0 };
      for (const r of queue) counts[r.state] += 1;
      return Response.json({
        queue,
        ...counts,
        // **fold も数える** (Refs #945)。`state` の 4 値だけを数えていたので、
        // 終端に倒れない `fold_state: "running"` が done/failed のどちらにも
        // 入らず「黙って落ちて」いた。`countFoldStates` は 0 件の状態も 0 と
        // 書くので、状態が増えても集計から消えない。
        fold_counts: countFoldStates(queue),
        max_records: MAX_SCRAPE_JOB_RECORDS,
        // **載っていない = 実行されていない、ではない。** 画面 (WS) 経路は
        // ここに 1 件も書かない (Refs #595)
        note:
          "無人実行 (/cron/dtako) の進捗だけが載ります。" +
          "画面 (WebSocket) からの手動スクレイプはここに載りません — " +
          "その結果は alc 側の GET /api/scraper/history で見てください。" +
          "fold_* は state を動かしません (fold_state: failed でも state は取り込みが決めた値のまま)。" +
          "fold の内訳は fold_counts を見てください — pending/running/done/failed の 4 件数は " +
          "取り込みのもので、fold の成否は 1 件も含みません。" +
          "fold_state: stale は running のまま取り残されて終端に倒したもの (失敗と断定はしていません)、" +
          "not_configured は設定の穴、skipped_* は意図して回さなかったもので、" +
          "なぜ回さなかったかは fold_skip_reason に書いてあります。",
      });
    } catch (err) {
      console.error(
        `DtakoScraperRelayDO handleCronDtakoProgress failed: ${describeUnknownError(err)}`,
      );
      return Response.json({ error: "進捗の読み出しに失敗しました" }, { status: 500 });
    }
  }

  /** 1 job (`runOperationZip`/`runDtakoReimportJob`/`runDtakoAlcUploadJob` の
   * 1 回の実行) の間だけ生きる、再ログイン予算とログイン実績のカウンタ。
   * `theearth-login-session.ts` の判定 (`decideRelogin`) が読む
   * `reloginAttempts` と、応答/ログに載せる `logins` を持つ。job ごとに
   * 呼び出し側 (`runOperationZip` 等) が新規に作る — DO インスタンスを跨いで
   * 持ち越さない。 */
  private makeTheearthLoginJobState(): { reloginAttempts: number; logins: Array<LoginResult & { at: number }> } {
    return { reloginAttempts: 0, logins: [] };
  }

  /** 自前ログインを実行し、`this.theearthLoginCache` を更新する。ログインの
   * たびに `kicked`/`kickedUserName` を構造化ログへ出す (issue #633-20 の
   * 「代わりに可視化する」節 — 繰り返し蹴っていることが黙って進まないように
   * するのが目的)。 */
  private async freshTheearthLoginSession(
    account: DtakoAccountRaw,
    jobState: { reloginAttempts: number; logins: Array<LoginResult & { at: number }> },
  ): Promise<LoginSessionEntry<CookieJar>> {
    const jar = createCookieJar();
    const result = await login(jar, {
      compId: account.comp_id,
      userName: account.user_name,
      userPass: account.user_pass,
    });
    const now = Date.now();
    jobState.logins.push({ ...result, at: now });
    console.log(
      JSON.stringify({
        theearth_login_session: "login",
        comp_id: account.comp_id,
        kicked: result.kicked,
        kicked_user_name: result.kickedUserName ?? null,
        logins_this_job: jobState.logins.length,
      }),
    );
    const entry: LoginSessionEntry<CookieJar> = { compId: account.comp_id, jar, loggedInAt: now, lastUsedAt: now };
    this.theearthLoginCache = entry;
    return entry;
  }

  /**
   * theearth を叩く 1 操作 (`recalculateWork`/`downloadOperationCsvZip` 等) を、
   * DO インスタンス内で使い回しているログインセッション経由で実行する
   * (Refs #633-20)。判定ロジック本体は `theearth-login-session.ts`
   * (`isEntryReusable`/`decideRelogin`) — ここは配線だけ:
   *
   * 1. 使い回せるキャッシュがあればそれを使う。無ければ新規ログイン
   * 2. `run` が成功したら `lastUsedAt` を更新して返す (idle TTL の起点)
   * 3. `VenusSessionExpiredError` を受けたらキャッシュを破棄し、
   *    `decideRelogin` (予算 + 最短寿命ガード) が許可した時だけ**1 回だけ**
   *    再ログインして**同じ操作を1回だけ**やり直す。拒否されたら
   *    理由をログに残して元の例外をそのまま投げる (呼び出し元が 401 に
   *    マップする、既存の挙動を変えない)
   *
   * **`scrapeQueue` (`enqueueScrape`) の直列化の中でしか呼ばれない** — 同一
   * comp_id への並行呼び出しは無いので、`this.theearthLoginCache` の
   * 読み書きに新しいロックは要らない。
   */
  private async withTheearthLoginSession<T>(
    account: DtakoAccountRaw,
    jobState: { reloginAttempts: number; logins: Array<LoginResult & { at: number }> },
    run: (jar: CookieJar) => Promise<T>,
  ): Promise<T> {
    const now = Date.now();
    const entry = isEntryReusable(this.theearthLoginCache, account.comp_id, now)
      ? this.theearthLoginCache!
      : await this.freshTheearthLoginSession(account, jobState);
    try {
      const result = await run(entry.jar);
      entry.lastUsedAt = Date.now();
      return result;
    } catch (err) {
      if (!(err instanceof VenusSessionExpiredError)) throw err;
      if (this.theearthLoginCache === entry) this.theearthLoginCache = null;
      const decision = decideRelogin(entry, Date.now(), jobState.reloginAttempts);
      console.error(
        JSON.stringify({
          theearth_login_session: "session_expired",
          comp_id: account.comp_id,
          relogin_allowed: decision.allow,
          relogin_reason: decision.reason ?? null,
          relogin_attempts_used: jobState.reloginAttempts,
        }),
      );
      if (!decision.allow) throw err;
      jobState.reloginAttempts++;
      const freshEntry = await this.freshTheearthLoginSession(account, jobState);
      const result = await run(freshEntry.jar);
      freshEntry.lastUsedAt = Date.now();
      return result;
    }
  }

  /**
   * POST /cron/dtako/etc-confirm — body `{comp_id, reading_date}` (Refs #1287)。ETC カード追加登録の
   * 確認段 ([`confirmEtcRunsFromZip`]) を、その読取日の zip を theearth から取り直して流し直す。
   * **alc への取り込みはしない** (日次 cron の取り込みは済んでいて、確認段だけが落ちた回の
   * やり直し用)。relay は zip を保存しないので、取り直すしか材料が無い。
   *
   * 結果は日次 cron と同じく `scrape-job:{読取日}` の `etc_confirm_*` に重ね (その読取日の記録が
   * あるときだけ)、メールも送る。応答にも同じ値を返す。`scrapeQueue` で直列化する (同一 comp_id の
   * theearth セッションロック、[`handleCronDtakoOperationZip`] と同じ)。
   */
  private async handleCronDtakoEtcConfirm(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; reading_date?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id : "";
    const readingDate = typeof body.reading_date === "string" ? body.reading_date : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(readingDate)) {
      return Response.json({ error: "reading_date は YYYY-MM-DD で渡してください" }, { status: 400 });
    }
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    return this.enqueueScrape(async () => {
      const jobState = this.makeTheearthLoginJobState();
      const range = { startDate: readingDate, endDate: readingDate };
      let zip: ArrayBuffer;
      try {
        zip = await this.withTheearthLoginSession(account, jobState, (jar) => downloadCsvZip(jar, range));
      } catch (err) {
        if (err instanceof VenusSessionExpiredError) {
          return Response.json({ error: THEEARTH_SESSION_EXPIRED_MESSAGE }, { status: 401 });
        }
        const message =
          err instanceof TheearthClientError ? err.message : `csvdata.zip の取得に失敗しました (${describeUnknownError(err)})`;
        console.error(JSON.stringify({ etc_confirm: "zip_failed", comp_id: account.comp_id, reading_date: readingDate, message }));
        return Response.json({ error: message }, { status: 502 });
      }
      const patch = await this.confirmEtcRunsFromZip(account, zip, range, scrapeJobKey(readingDate, readingDate));
      return Response.json({
        ok: true,
        comp_id: account.comp_id,
        reading_date: readingDate,
        ...patch,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      });
    });
  }

  /**
   * POST /cron/dtako/operation-zip — body {comp_id, ope_no, start_ope} (単体) か
   * {comp_id, items: [{ope_no, start_ope, recalculate?}, ...]} (バッチ、Refs
   * #633)。運行 1 件ぶんの csvdata.zip を**自前ログイン**で取る (Refs
   * ohishi-exp/rust-ichibanboshi#274, #205 の 59)。`handleReportZip`
   * (`/daily-report-api/zip`) はブラウザ由来の `TheearthSessionRecord` (別 DO
   * instance `theearth-{comp}:{userB64}`) に依存するため使えない — こちらは
   * `runCronDtakoScrape` と同じ「comp_id 単位 DO + 都度 `login()`」の型を採る。
   *
   * **単体形式の body/応答は `items` 追加前と 1 バイトも変えていない**
   * (`parseOperationZipRequest` が単体形式を解いた時は既存の
   * `runOperationZip` をそのまま呼ぶ、body の判定・正規化ロジックは
   * `cron-batch.ts` の pure 関数でテスト済み)。
   *
   * **`scrapeQueue` (`enqueueScrape`) で直列化する** — 同一 comp_id への並行
   * theearth リクエストはセッションロックで hang/500 する (`downloadCsvZip` の
   * doc comment 参照)。cron scrape (`/cron/dtako`) と同じキューを共有するため、
   * 窓の無人取り直しと本経路が同時に来ても直列に捌かれる。**取り込み
   * (`autoload` への POST) はしない** — `downloadOperationCsvZip` が返す zip を
   * 応答に載せるだけの read-only な操作。
   */
  private async handleCronDtakoOperationZip(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; ope_no?: unknown; start_ope?: unknown; recalculate?: unknown; items?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const parsed = parseOperationZipRequest(body);
    if ("error" in parsed) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }

    const account = await this.resolveAccount(parsed.compId);
    if (!account) {
      return Response.json({ error: `comp_id=${parsed.compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }

    if (!parsed.isBatch) {
      const { opeNo, startOpe, recalculate } = parsed.items[0];
      return this.enqueueScrape(() => this.runOperationZip(account, opeNo, startOpe, recalculate));
    }
    try {
      assertBatchSizeWithinLimit(parsed.items.length);
    } catch (err) {
      if (err instanceof BatchTooLargeError) return Response.json({ error: err.message }, { status: 400 });
      throw err;
    }
    return this.enqueueScrape(() => this.runOperationZipBatch(account, parsed.items));
  }

  private async runOperationZip(
    account: DtakoAccountRaw,
    opeNo: string,
    startOpe: string,
    recalculate: boolean,
  ): Promise<Response> {
    const jobState = this.makeTheearthLoginJobState();
    // recalculateBeforeFetch は成否 (ok/error) だけを畳んで返し、内側の resolved
    // value (unlocked/selfUnlocked) は捨てる — ログに出すためクロージャの外の
    // 可変オブジェクトで受け取る (jobState.logins と同じ流儀。let 変数への
    // 再代入だと closure 経由の代入を型が追い切れないため object にする、Refs #633-23)。
    const unlockInfo: { unlocked: boolean | null; selfUnlocked: boolean | null } = {
      unlocked: null,
      selfUnlocked: null,
    };
    try {
      const recalculateResult = recalculate
        ? await recalculateBeforeFetch(() =>
            this.withTheearthLoginSession(account, jobState, async (jar) => {
              // セッションに前回の運行が読み込み済みのまま残っていると、そちらが
              // 再集計される (Refs #633-23、theearth-venus skill「運行はセッションに
              // 1件だけ…」節)。処理後も解放し、他セッションを空ページ+HTTP 500 で
              // ブロックしたままにしない。
              await releaseLoadedOperation(jar);
              const result = await recalculateWorkUnattended(jar, opeNo, startOpe);
              unlockInfo.unlocked = result.unlocked;
              unlockInfo.selfUnlocked = result.selfUnlocked;
              await releaseLoadedOperation(jar);
              return result;
            }),
          )
        : null;
      if (recalculateResult && !recalculateResult.ok) {
        console.error(
          JSON.stringify({
            operation_zip: "recalculate_failed",
            comp_id: account.comp_id,
            ope_no: opeNo,
            message: recalculateResult.error,
          }),
        );
      }
      const zip = await this.withTheearthLoginSession(account, jobState, (jar) =>
        downloadOperationCsvZip(jar, { opeNo, startOpe }),
      );
      const payload = buildOperationZipPayload(zip);
      console.log(
        JSON.stringify({
          operation_zip: "ok",
          comp_id: account.comp_id,
          ope_no: opeNo,
          recalculate_ok: recalculateResult?.ok ?? null,
          bytes: payload.bytes,
          omitted: payload.omitted,
          entries: payload.entries,
          theearth_logins: jobState.logins.length,
          theearth_kicked: jobState.logins.some((l) => l.kicked),
          // btnInitialize は他ユーザーの正当なロックも解除しうるため、呼んだ
          // かどうかを必ず可視化する (#642 の theearth_kicked と同じ理由、Refs #633-23)。
          theearth_unlocked: unlockInfo.unlocked,
          theearth_self_unlocked: unlockInfo.selfUnlocked,
        }),
      );
      return Response.json({
        ok: true,
        comp_id: account.comp_id,
        ope_no: opeNo,
        start_ope: startOpe,
        recalculate: recalculateResult,
        bytes: payload.bytes,
        zip_base64: payload.zipBase64,
        omitted: payload.omitted,
        limit_bytes: payload.limitBytes,
        entries: payload.entries,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
        // 構造化ログ (上の console.log) にしか出ていなかった抜けを直す (Refs #633-24)。
        theearth_unlocked: unlockInfo.unlocked,
        theearth_self_unlocked: unlockInfo.selfUnlocked,
      });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        return Response.json({ error: THEEARTH_SESSION_EXPIRED_MESSAGE }, { status: 401 });
      }
      if (err instanceof ReportParamError) {
        return Response.json({ error: err.message }, { status: 400 });
      }
      const message =
        err instanceof TheearthClientError ? err.message : `csvdata.zip の取得に失敗しました (${describeUnknownError(err)})`;
      console.error(
        JSON.stringify({ operation_zip: "failed", comp_id: account.comp_id, ope_no: opeNo, message }),
      );
      return Response.json({ error: message }, { status: 502 });
    }
  }

  /**
   * バッチ版 `runOperationZip` (Refs #633)。`items` を 1 つの job (= 1 回の
   * `enqueueScrape`) の中で直列に処理する — ログインセッション (`jobState`) を
   * 全件で共有するので、theearth へのログインは通常 1 回で済む (#642 が既に
   * 達成済みの効果を、バッチにすることで HTTP 往復も 1 回にまとめる)。
   *
   * **`zip_base64` は載せない** (親指示5) — 20 件分の base64 で応答が膨れて
   * 転記事故を誘発するため。中身が要る運行だけ単体形式で取り直すこと。
   */
  private async runOperationZipBatch(account: DtakoAccountRaw, items: OperationZipItem[]): Promise<Response> {
    const jobState = this.makeTheearthLoginJobState();
    const batch = await runBatchSequential(items, async (item, index) => {
      const unlockInfo: { unlocked: boolean | null; selfUnlocked: boolean | null } = {
        unlocked: null,
        selfUnlocked: null,
      };
      const recalculateResult = item.recalculate
        ? await recalculateBeforeFetch(() =>
            this.withTheearthLoginSession(account, jobState, async (jar) => {
              await releaseLoadedOperation(jar);
              const result = await recalculateWorkUnattended(jar, item.opeNo, item.startOpe);
              unlockInfo.unlocked = result.unlocked;
              unlockInfo.selfUnlocked = result.selfUnlocked;
              await releaseLoadedOperation(jar);
              return result;
            }),
          )
        : null;
      if (recalculateResult && !recalculateResult.ok) {
        console.error(
          JSON.stringify({
            operation_zip_batch: "recalculate_failed",
            comp_id: account.comp_id,
            ope_no: item.opeNo,
            index,
            message: recalculateResult.error,
          }),
        );
      }
      const zip = await this.withTheearthLoginSession(account, jobState, (jar) =>
        downloadOperationCsvZip(jar, { opeNo: item.opeNo, startOpe: item.startOpe }),
      );
      const payload = buildOperationZipPayload(zip);
      console.log(
        JSON.stringify({
          operation_zip_batch: "ok",
          comp_id: account.comp_id,
          ope_no: item.opeNo,
          index,
          recalculate_ok: recalculateResult?.ok ?? null,
          bytes: payload.bytes,
          omitted: payload.omitted,
          theearth_unlocked: unlockInfo.unlocked,
          theearth_self_unlocked: unlockInfo.selfUnlocked,
        }),
      );
      return {
        ope_no: item.opeNo,
        start_ope: item.startOpe,
        recalculate: recalculateResult,
        bytes: payload.bytes,
        omitted: payload.omitted,
        entries: payload.entries,
        // 構造化ログ (上の console.log) にしか出ていなかった抜けを直す (Refs #633-24)。
        // バッチは項目ごとに値が異なりうるので、単体形式の「応答トップレベル」
        // ではなく results[i] (この item の結果オブジェクト) に載せる。
        theearth_unlocked: unlockInfo.unlocked,
        theearth_self_unlocked: unlockInfo.selfUnlocked,
      };
    });

    const successCount = batch.results.filter((r) => r.ok).length;
    console.log(
      JSON.stringify({
        operation_zip_batch: "done",
        comp_id: account.comp_id,
        item_count: items.length,
        success_count: successCount,
        failure_count: batch.results.length - successCount,
        truncated: batch.truncated,
        remaining: batch.remaining,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      }),
    );
    return Response.json({
      ok: true,
      comp_id: account.comp_id,
      results: batch.results,
      success_count: successCount,
      failure_count: batch.results.length - successCount,
      truncated: batch.truncated,
      remaining: batch.remaining,
      theearth_logins: jobState.logins.length,
      theearth_kicked: jobState.logins.some((l) => l.kicked),
    });
  }

  /**
   * POST /cron/dtako/net780-archive — body {comp_id, items: [{ope_no, start_ope},
   * ...]} (Refs #760 の 26)。運行NO の一覧ぶんの NET780 生データを**自前ログイン**で
   * 検索 → ダウンロード → R2 + D1 にアーカイブする。粗利タブの地図 (#783) が道なり
   * の軌跡を重ねられるようにするための無人経路 — 今まではブラウザの theearth
   * セッションで `/net780` 画面から 1 件ずつ「保存」するしかなかった。
   *
   * - 認証は worker 側 (`index.ts` `handleNet780Archive`、`X-Alc-Proxy-Secret`)
   * - body の解釈・件数上限は pure (`net780-archive.ts` / `cron-batch.ts`)
   * - **`scrapeQueue` (`enqueueScrape`) で直列化** — 同一 comp_id への theearth 並行
   *   アクセスは hang/500 する (`handleCronDtakoOperationZip` と同じキュー)
   * - 書き込みは R2 + D1 のアーカイブ (`saveNet780ToR2`) だけ。theearth 側は読むだけ
   */
  private async handleCronDtakoNet780Archive(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; items?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const parsed = parseNet780ArchiveRequest(body);
    if ("error" in parsed) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }
    try {
      assertBatchSizeWithinLimit(parsed.items.length);
    } catch (err) {
      if (err instanceof BatchTooLargeError) return Response.json({ error: err.message }, { status: 400 });
      throw err;
    }
    // R2 が無い環境では `saveNet780ToR2` が何も保存しない — theearth に行く前に断る
    // (「archived」と報告しながら何も残らない状態を作らない)。
    if (!this.env.DTAKO_R2) {
      return Response.json({ error: "アーカイブ先 (DTAKO_R2) が未設定です" }, { status: 503 });
    }
    const account = await this.resolveAccount(parsed.compId);
    if (!account) {
      return Response.json({ error: `comp_id=${parsed.compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    return this.enqueueScrape(() => this.runNet780ArchiveBatch(account, parsed.items));
  }

  /**
   * POST /cron/rest-start-sync — body `{comp_id, month, apply?}` (Refs ohishi-exp/rust-ichibanboshi#322)。
   *
   * theearth の拘束時間管理表は休息の直前の運転を、休息ボタンではなく速度データで最後に車が動いた時刻で終える。
   * 勤怠 Worker が管理表より拘束も実働も 1 分長い勤務だけ、勤務の中の休息 (分割休息を含む) ごとに、その運行の
   * NET780 zip の `.spd` から直前の最後の動きを出し、休息の開始の補正にする (pure 部分は `rest-start-sync.ts` / `net780-spd.ts`)。
   *
   * - 管理表は R2 の取り込み済み CSV (`run_theearth_restraint_fetch` の結果) を読む。theearth には取りに行かない
   * - NET780 はアーカイブ済みなら R2 から、無ければ theearth で 検索 → ダウンロード → R2/D1 に保存 (`searchAndArchiveNet780`)
   * - **既定は書かない** (候補と補正を返すだけ)。`apply: true` で勤怠 Worker に補正を PUT し、月を畳み直す (`foldMonth`)
   * - theearth に行くときだけ `scrapeQueue` で直列化する (同一 comp_id への並行アクセスは hang/500 する)
   */
  private async handleCronRestStartSync(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; month?: unknown; apply?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    const month = typeof body.month === "string" ? body.month : "";
    if (!compId || !/^\d{4}-\d{2}$/.test(month)) return dvrJsonError(400, "comp_id / month (YYYY-MM) は必須です");
    const apply = body.apply === true;
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const ctx = await this.buildKintaiRelayContext(compId, "rest_start_sync", true);
    if (ctx instanceof Response) return ctx;

    const [year, mon] = month.split("-").map(Number);
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const csv = await bucket.get(restraintR2Paths(prefix, compId, year, mon, "all").csvLatest);
    if (!csv) {
      return dvrJsonError(404, `拘束時間管理表の CSV が R2 にありません (${month}。run_theearth_restraint_fetch で取り込んでください)`);
    }
    const report = parseRestraintCsv(new TextDecoder("shift_jis").decode(await csv.arrayBuffer()));
    let candidates: RestStartCandidate[];
    try {
      const days = await relayKintaiDaySummaries(ctx.deps, { month });
      candidates = pickRestStartCandidates(theearthReportRows(report), kintaiRows(days));
    } catch (err) {
      return dvrJsonError(kintaiRelayFailStatus(err), `勤怠 Worker の日別サマリが読めません (${describeUnknownError(err)})`);
    }

    // 候補の勤務の中の休息 (分割休息を含む。乗務員ごとに alc-events を 1 回)
    type Found = { candidate: RestStartCandidate; rest: ShiftRest };
    const found: Found[] = [];
    const results: Record<string, unknown>[] = [];
    const alcByDriver = new Map<string, unknown>();
    for (const c of candidates) {
      try {
        if (!alcByDriver.has(c.driverCd)) {
          alcByDriver.set(c.driverCd, await relayKintaiAlcEvents(ctx.deps, { driver: c.driverCd, ...alcEventsRange(month) }));
        }
      } catch (err) {
        results.push({ ...c, status: "error", message: `alc-events が読めません (${describeUnknownError(err)})` });
        continue;
      }
      const rests = shiftRests(alcByDriver.get(c.driverCd), c.start);
      for (const rest of rests) found.push({ candidate: c, rest });
      if (!rests.length) results.push({ ...c, status: "no_rest" });
    }

    const jobState = this.makeTheearthLoginJobState();
    const overrides: RestStartOverrideItem[] = [];
    const run = async (): Promise<Response> => {
      const account = found.length ? await this.resolveAccount(compId) : null;
      // 同じ運行の休息は 1 つの zip で足りる (分割休息と締める休息は同じ運行のことが多い)
      const zips = new Map<string, ArrayBuffer>();
      for (const [index, { candidate, rest }] of found.entries()) {
        const base = { ...candidate, rest_start_at: rest.restStart, unko_no: rest.unkoNo };
        let zip = zips.get(rest.unkoNo) ?? (await this.archivedNet780Zip(rest.unkoNo));
        if (!zip) {
          if (!account) {
            results.push({ ...base, status: "error", message: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` });
            continue;
          }
          try {
            const got = await this.searchAndArchiveNet780(account, jobState, { opeNo: rest.unkoNo, startOpe: startOpeFromUnkoNo(rest.unkoNo) }, index);
            if (!got.zip) {
              results.push({ ...base, status: got.status, message: got.message });
              continue;
            }
            zip = got.zip;
          } catch (err) {
            results.push({ ...base, status: "error", message: `NET780 が取れません (${describeUnknownError(err)})` });
            continue;
          }
        }
        zips.set(rest.unkoNo, zip);
        let lastMove: string | null;
        try {
          const blocks = parseSpd(await spdFromZip(zip));
          const t = lastMovementBefore(blocks, wallSeconds(rest.restStart));
          lastMove = t === null ? null : wallString(t);
        } catch (err) {
          results.push({ ...base, status: "error", message: `.spd が読めません (${describeUnknownError(err)})` });
          continue;
        }
        const item = restStartOverride(candidate.driverCd, rest, lastMove);
        if (item) overrides.push(item);
        results.push({ ...base, status: item ? "override" : "same_minute", last_move_at: lastMove });
      }

      let written: number | null = null;
      let fold: unknown = null;
      if (apply && overrides.length) {
        const writer = await kintaiRestStartWriter(this.env, compId, await this.dtakoAccountsParsed(), (err) =>
          console.error(JSON.stringify({ rest_start_sync: "secret-error", error: describeUnknownError(err) })),
        );
        if (!writer) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);
        try {
          written = (await putKintaiRestStartOverrides(writer, overrides)).written;
          fold = await foldMonth(ctx.deps, { month, apply: true });
        } catch (err) {
          return dvrJsonError(kintaiRelayFailStatus(err), `補正の書き込み・畳み直しに失敗しました (${describeUnknownError(err)})`);
        }
      }
      const summary = {
        comp_id: compId,
        month,
        apply,
        candidates: candidates.length,
        overrides,
        written,
        fold,
        results,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      };
      console.log(JSON.stringify({ rest_start_sync: "done", comp_id: compId, month, apply, candidates: candidates.length, overrides: overrides.length, written }));
      return Response.json(summary);
    };
    // アーカイブ済みで足りれば theearth に行かない — そのときはキューに並ばない
    return found.length ? this.enqueueScrape(run) : run();
  }

  /** D1 カタログ (`dtako_uploads`) に operation_no が**単一運行として**既にあるか
   * (`/api/net780/by-operation` が 200 を返す条件と同じ。`operation_count !== 1` の
   * 旧 archive は使えないので false → 取り直す)。D1 未 binding や読み出し失敗は
   * false (= theearth から取り直す側に倒す。アーカイブは冪等なので二重取得の害は
   * R2 の dedup で吸収される)。 */
  private async isNet780Archived(operationNo: string): Promise<boolean> {
    const db = this.env.DTAKO_DB;
    if (!db) return false;
    try {
      const row = await db
        .prepare(`SELECT operation_count FROM dtako_uploads WHERE dataset = 'net780' AND operation_no = ? LIMIT 1`)
        .bind(operationNo)
        .first<{ operation_count: number | null }>();
      return isNet780CatalogRowUsable(row);
    } catch (err) {
      console.error(JSON.stringify({ net780_archive: "catalog_lookup_failed", operation_no: operationNo, error: describeUnknownError(err) }));
      return false;
    }
  }

  /**
   * 1 運行の NET780 を theearth で 検索 → ダウンロード → R2/D1 に保存する ([`runNet780ArchiveBatch`] の 2〜3)。
   * 保存できたら zip も返す (`/cron/rest-start-sync` が `.spd` を読む)。session 切れはそのまま投げる。
   */
  private async searchAndArchiveNet780(
    account: DtakoAccountRaw,
    jobState: { reloginAttempts: number; logins: Array<LoginResult & { at: number }> },
    item: Net780ArchiveItem,
    index: number,
  ): Promise<Net780ArchiveResult & { zip?: ArrayBuffer }> {
    const key = deriveNet780ArchiveSearchKey(item);
    if (!key) {
      return {
        ope_no: item.opeNo,
        status: "error",
        message: "運行NO から車輌CD を取り出せません (13〜22 桁目が 0 のみ、または 8 桁超)",
      };
    }
    let row: Net780Row | null = null;
    let lastParams: Net780SearchParams | null = null;
    let lastRowCount = 0;
    for (const params of net780ArchiveSearchPlan(key)) {
      const rows = await this.withTheearthLoginSession(account, jobState, (jar) => searchNet780(jar, params));
      lastParams = params;
      lastRowCount = rows.length;
      row = pickNet780RowForOperation(rows, item.opeNo);
      if (row) break;
    }
    let target: Net780DownloadTarget;
    let zip: ArrayBuffer;
    if (row) {
      target = net780DownloadTargetFromRow(row);
      zip = await retryNet780Download(() =>
        this.withTheearthLoginSession(account, jobState, (jar) => downloadNet780Zip(jar, [target])),
      );
    } else {
      // 一覧は読取日がおよそ 3 か月以内の運行しか出さない。古い運行は運行NO から直接選んで取る
      // (`net780DirectTarget`)。取れた zip がその運行のものか (中のフォルダ名) を確かめてから保存する
      target = net780DirectTarget(item.opeNo);
      const direct = await this.downloadNet780Direct(account, jobState, target);
      if (!direct) {
        const message = `${describeNet780NotFound(key, lastParams!, lastRowCount, NET780_SEARCH_MAX_ROWS)} (運行NO で直接選んでも取れませんでした)`;
        console.log(
          JSON.stringify({ net780_archive: "not_found", comp_id: account.comp_id, ope_no: item.opeNo, index, message }),
        );
        return { ope_no: item.opeNo, status: "not_found", message };
      }
      zip = direct;
    }
    const saved = await this.saveNet780ToR2(account.comp_id, [target], zip);
    if (!saved.ok) {
      return { ope_no: item.opeNo, status: "error", message: `アーカイブの保存に失敗しました (${saved.error})` };
    }
    console.log(
      JSON.stringify({
        net780_archive: "archived",
        comp_id: account.comp_id,
        ope_no: item.opeNo,
        index,
        bytes: zip.byteLength,
        zip_key: saved.zipKey,
        dedup: saved.dedup,
      }),
    );
    return { ope_no: item.opeNo, status: "archived", bytes: zip.byteLength, zip };
  }

  /**
   * POST /cron/net780-watch — body `{comp_id, date?}`。`scrape-queue` に積んで受理だけ返し、
   * 本体は `alarm()` から [`runNet780Watch`]。待っているか走っている間は重ねない (409)。
   * `date` (画面で日を選んだとき) があれば、その日に帰庫した運行だけを調べる。
   */
  private async handleCronNet780Watch(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as { comp_id?: unknown; date?: unknown } | null;
    const compId = typeof body?.comp_id === "string" ? body.comp_id : "";
    let date: string | null = null;
    if (body?.date) {
      const parsed = parseReadDate(body.date, new Date());
      if ("error" in parsed) return dvrJsonError(400, "日付は今日までの YYYY-MM-DD で指定してください");
      date = parsed.readDate;
    }
    const account = await this.resolveAccount(compId);
    if (!account) return dvrJsonError(400, `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません`);
    if (await hasNet780Watch(this.ctx.storage)) {
      return dvrJsonError(409, "いま調べている最中です。終わってからもう一度押してください");
    }
    const acceptedAt = new Date().toISOString();
    await pushScrapeQueueItem(this.ctx.storage, { kind: "net780_watch", jobKey: "net780-watch", compId, date, acceptedAt });
    return Response.json({ accepted: true, comp_id: compId }, { status: 202 });
  }

  /** `scrape-queue` から pop した 1 件 (`alarm()` から)。時間切れで残りがあれば、続きを積み直す。 */
  private async runQueuedNet780Watch(item: QueuedNet780WatchItem): Promise<void> {
    try {
      const account = await this.resolveAccount(item.compId);
      const reader = await this.kintaiReaderFor(item.compId);
      const db = this.env.DTAKO_DB;
      if (!account || !reader || !db) throw new Error("theearth のアカウント・勤怠 Worker・DTAKO_DB のどれかがありません");
      if (await this.runNet780Watch(account, reader, db, item)) {
        await pushScrapeQueueItem(this.ctx.storage, { ...item, resume: true });
      }
    } catch (err) {
      console.error(JSON.stringify({ net780_watch: "error", comp_id: item.compId, error: describeUnknownError(err) }));
    }
  }

  /**
   * 直近に終わった運行のうち、まだ解析していないものを新しい順に 1 件ずつ 取得 → 解析 → D1 に保存する
   * (運行の選び方は `net780-watch.ts`、判定は `net780-analysis.ts`)。
   *
   * `scrapeQueue` には **1 運行ずつ**積む — まとめて 1 つの job にすると、その間ほかの処理を待たせる。
   * 時間切れで残りがあれば true (呼び手が続きを積む)。
   */
  private async runNet780Watch(
    account: DtakoAccountRaw,
    reader: KintaiReader,
    db: D1Database,
    { date, acceptedAt, resume }: QueuedNet780WatchItem,
  ): Promise<boolean> {
    const startedMs = Date.now();
    const expired = await this.deleteExpiredNet780Zips(db, account.comp_id, new Date(startedMs).toISOString());
    // 一覧は 1 日ずつ順に読む (社内の DB に重い読みを並べない)。読めない日があっても、覚えている残りは進める
    for (const day of resume ? [] : date ? [date] : net780WatchDays(new Date(startedMs))) {
      try {
        const res = await reader.read(`/api/kintai/reading-dates?date=${day}`);
        if (!res.ok) throw new Error(`reading-dates が ${res.status} を返しました`);
        await this.rememberNet780Operations(db, account.comp_id, pickWatchOperations(await res.json(), day));
      } catch (err) {
        console.error(JSON.stringify({ net780_watch: "list_failed", comp_id: account.comp_id, day, error: describeUnknownError(err) }));
      }
    }
    const listMs = Date.now() - startedMs;
    const { results: pending } = await db
      .prepare(
        `SELECT operation_no, driver_cds, ended_at FROM net780_analyses
          WHERE comp_id = ? AND tracks IS NULL AND attempts < ? AND ended_at >= ? AND ended_at < ?
            AND (attempts = 0 OR updated_at < ?) ORDER BY ways IS NOT NULL, ended_at DESC`,
      )
      .bind(
        account.comp_id,
        // 人が日を選んだときは、回数を使い切った運行ももう一度試す
        date ? Number.MAX_SAFE_INTEGER : NET780_WATCH_MAX_ATTEMPTS,
        date ?? jstDaysAgo(new Date(startedMs), NET780_WATCH_DAYS),
        date ? `${date} 99` : "9999",
        acceptedAt, // 続きの回で、さっき失敗した運行を繰り返さない
      )
      .all<Net780PendingRow>();

    await this.fillNet780Limits(db, account.comp_id); // 道路データが新しくなった分 (道路の索引を作る前に、メモリを空けて済ませる)
    const index = buildHighwayIndex(highways);
    const jobState = this.makeTheearthLoginJobState();
    let tried = 0;
    let failed = 0;
    let sessionLost = false;
    for (const op of pending) {
      if (Date.now() - startedMs >= NET780_WATCH_BUDGET_MS) break;
      tried++;
      try {
        const zip = await this.enqueueScrape(() => this.net780ZipFor(account, jobState, op));
        const analysis = analyzeNet780(await net780FilesFromZip(zip), index);
        await this.saveNet780Analysis(db, op.operation_no, analysis, null);
      } catch (err) {
        // ログインし直しても切れた = この回は何をやっても同じ。運行のせいではないので回数に数えない
        failed++;
        sessionLost = err instanceof VenusSessionExpiredError;
        if (sessionLost) break;
        await this.saveNet780Analysis(db, op.operation_no, null, describeUnknownError(err).slice(0, 300));
      }
    }
    if (tried > failed) await this.fillNet780Limits(db, account.comp_id);
    console.log(
      JSON.stringify({
        net780_watch: "done",
        comp_id: account.comp_id,
        session_lost: sessionLost,
        date,
        expired,
        tried,
        failed,
        remaining: pending.length - tried,
        remaining_by_day: countByDay(pending.slice(tried)),
        list_ms: listMs,
        elapsed_ms: Date.now() - startedMs,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      }),
    );
    return !sessionLost && tried < pending.length;
  }

  /**
   * 1 運行の zip。アーカイブ済みなら R2 から、無ければ theearth から取って **7 日の期限つき**で保存する。
   * 運行NO は分かっているので検索はしない (そのため目録に車輌名と乗務員名は入らない)。
   */
  private async net780ZipFor(
    account: DtakoAccountRaw,
    jobState: { reloginAttempts: number; logins: Array<LoginResult & { at: number }> },
    op: Net780PendingRow,
  ): Promise<ArrayBuffer> {
    const archived = await this.archivedNet780Zip(op.operation_no);
    if (archived) return archived;
    const [driverCd1] = JSON.parse(op.driver_cds) as string[];
    const target = { ...net780DirectTarget(op.operation_no), driverCd1 };
    const zip = await this.downloadNet780Direct(account, jobState, target);
    if (!zip) throw new Error("theearth から生データを取れませんでした");
    const expiresAt = new Date(Date.now() + NET780_WATCH_ZIP_DAYS * 86_400_000).toISOString();
    const saved = await this.saveNet780ToR2(account.comp_id, [target], zip, expiresAt);
    if (!saved.ok) throw new Error(`アーカイブの保存に失敗しました (${saved.error})`);
    return zip;
  }

  /** 期限の過ぎた NET780 の zip を、R2 の本体・索引、目録の行の順に消す。途中で落ちても行が残るので次の回が続ける。 */
  private async deleteExpiredNet780Zips(db: D1Database, compId: string, now: string): Promise<number> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return 0;
    const paths = net780R2Paths(this.env.NET780_R2_PREFIX || "net780", compId);
    const { results } = await db
      .prepare("SELECT operation_no, r2_key FROM dtako_uploads WHERE dataset = 'net780' AND comp_id = ? AND expires_at < ? LIMIT 500")
      .bind(compId, now)
      .all<{ operation_no: string; r2_key: string }>();
    for (const row of results) {
      await bucket.delete([row.r2_key, paths.indexObject(row.operation_no)]);
      await db
        .prepare("DELETE FROM dtako_uploads WHERE dataset = 'net780' AND operation_no = ? AND expires_at < ?")
        .bind(row.operation_no, now)
        .run();
    }
    return results.length;
  }

  /**
   * 候補の線の各点の制限速度を、R2 の道路データから引いて D1 に入れる (まだの行と、前の版で引いた行)。
   * 道路データが無い・読めないときは何もしない (候補は「分からない」のまま人が見る)。タイルは 1 枚ずつ読んで捨てる。
   */
  private async fillNet780Limits(db: D1Database, compId: string): Promise<void> {
    try {
      const index = await this.env.DTAKO_R2?.get("road-limits/index.json");
      if (!index) return;
      const { version } = (await index.json()) as { version: string };
      const { results } = await db
        .prepare(
          `SELECT operation_no, tracks FROM net780_analyses
            WHERE comp_id = ? AND tracks IS NOT NULL AND (limits_version IS NULL OR limits_version <> ?)`,
        )
        .bind(compId, version)
        .all<{ operation_no: string; tracks: string }>();
      const rows = results.map((r) => {
        const tracks = JSON.parse(r.tracks) as WayTrack[];
        return { operationNo: r.operation_no, tracks, limits: tracks.map((t) => t.points.map((): PointLimit => null)) };
      });
      const byTile = new Map<string, Array<{ point: WayTrack["points"][number]; set: (v: PointLimit) => void }>>();
      for (const { tracks, limits } of rows) {
        tracks.forEach((t, i) =>
          t.points.forEach((point, j) => {
            const list = byTile.get(tileOf(point)) ?? [];
            list.push({ point, set: (v) => void (limits[i][j] = v) });
            byTile.set(tileOf(point), list);
          }),
        );
      }
      for (const [tile, list] of byTile) {
        const obj = await this.env.DTAKO_R2!.get(`road-limits/${tile}.json`);
        if (!obj) continue; // 海の上など、幹線の無い所
        const { roads } = (await obj.json()) as { roads: LimitRoad[] };
        matchLimits(list.map((p) => p.point), roads).forEach((v, i) => list[i].set(v));
      }
      for (const { operationNo, limits } of rows) {
        await db
          .prepare("UPDATE net780_analyses SET limits = ?, limits_version = ? WHERE operation_no = ?")
          .bind(JSON.stringify(limits), version, operationNo)
          .run();
      }
      if (rows.length) console.log(JSON.stringify({ net780_limits: "done", version, operations: rows.length, tiles: byTile.size }));
    } catch (err) {
      console.error(JSON.stringify({ net780_limits: "error", error: describeUnknownError(err) }));
    }
  }

  /** 見つけた運行を「まだ取っていない」として覚える。もう覚えている運行には触らない。 */
  private async rememberNet780Operations(db: D1Database, compId: string, ops: Net780WatchOperation[]): Promise<void> {
    for (const op of ops) {
      await db
        .prepare(
          `INSERT INTO net780_analyses (operation_no, comp_id, driver_cds, started_at, ended_at, attempts, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT (operation_no) DO NOTHING`,
        )
        .bind(op.operationNo, compId, JSON.stringify(op.driverCds), op.startedAt, op.endedAt, new Date().toISOString())
        .run();
    }
  }

  /** 失敗 (`analysis` = null) は理由だけを書き、前に済んだ判定は消さない。 */
  private async saveNet780Analysis(
    db: D1Database,
    operationNo: string,
    analysis: Net780Analysis | null,
    error: string | null,
  ): Promise<void> {
    const { ways, origin, tracks } = analysis ?? {};
    const json = (v: unknown) => (v ? JSON.stringify(v) : null);
    await db
      .prepare(
        `UPDATE net780_analyses SET ways = COALESCE(?, ways), origin = COALESCE(?, origin), tracks = ?, error = ?, attempts = attempts + 1, updated_at = ?
          WHERE operation_no = ?`,
      )
      .bind(json(ways), json(origin), json(tracks), error, new Date().toISOString(), operationNo)
      .run();
  }

  /** GET /restraint-api/net780-ways?month=YYYY-MM — その月に出庫した運行の「専用」「高速」の判定。読むだけ。 */
  private async handleNet780Ways(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const month = url.searchParams.get("month") ?? "";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "DTAKO_DB の binding がありません");
    const { results } = await db
      .prepare(
        `SELECT operation_no, driver_cds, started_at, ended_at, ways, tracks, limits, error FROM net780_analyses
          WHERE comp_id = ? AND started_at >= ? AND started_at < ? ORDER BY started_at DESC`,
      )
      .bind(record.compId, `${month}-01`, `${month}-32`)
      .all<{ operation_no: string; driver_cds: string; started_at: string; ended_at: string; ways: string | null; tracks: string | null; limits: string | null; error: string | null }>();
    const { results: reviews } = await db
      .prepare(
        `SELECT operation_no, button, start, status, note, reviewed_by, reviewed_at FROM net780_way_reviews
          WHERE comp_id = ? AND operation_no IN
            (SELECT operation_no FROM net780_analyses WHERE comp_id = ? AND started_at >= ? AND started_at < ?)`,
      )
      .bind(record.compId, record.compId, `${month}-01`, `${month}-32`)
      .all();
    const remember = await this.reviewedTracks(record.compId, "remember");
    const roads: JudgedRoads = { free: buildHighwayIndex(freeRoads), remember, falsePositive: await this.reviewedTracks(record.compId, "false_positive") };
    return Response.json({
      month,
      highway_year: highways.year,
      reviews,
      // 「要記憶」の道 (全部の月)。画面が地図に重ねる
      remembered: remember.map(({ operationNo: _, limits: _limits, driver_cds, ...road }) => ({ ...road, driver_cds: JSON.parse(driver_cds) })),
      operations: results.map(({ tracks, limits, ...r }) => ({
        ...r,
        driver_cds: JSON.parse(r.driver_cds),
        ways: r.ways && markWays(JSON.parse(r.ways), JSON.parse(tracks ?? "[]"), limits && JSON.parse(limits), roads, r.operation_no),
      })),
    });
  }

  /** 人が `status` の印を付けた候補の線 (全部の月)。 */
  private async reviewedTracks(compId: string, status: Net780Review["status"]) {
    const { results } = await this.env
      .DTAKO_DB!.prepare(
        `SELECT r.operation_no, r.button, r.start, r.note, a.driver_cds, a.tracks, a.limits FROM net780_way_reviews r
           JOIN net780_analyses a ON a.comp_id = r.comp_id AND a.operation_no = r.operation_no
          WHERE r.comp_id = ? AND r.status = ? AND a.tracks IS NOT NULL ORDER BY r.start`,
      )
      .bind(compId, status)
      .all<{ operation_no: string; button: string; start: string; note: string; driver_cds: string; tracks: string; limits: string | null }>();
    return results.flatMap(({ tracks, limits, ...r }) => {
      const all = JSON.parse(tracks) as WayTrack[];
      const i = all.findIndex((t) => t.button === r.button && t.start === r.start);
      if (i < 0) return [];
      return [{ ...r, operationNo: r.operation_no, points: all[i].points, limits: limits ? (JSON.parse(limits) as PointLimit[][])[i] : [] }];
    });
  }

  private async net780RoadsToDecide(compId: string): Promise<RoadToDecide[]> {
    const tracks: MarkedTrack[] = [];
    for (const status of ["remember", "false_positive"] as const) {
      for (const { operationNo: _, driver_cds, ...t } of await this.reviewedTracks(compId, status)) {
        tracks.push({ ...t, status, driver_cds: JSON.parse(driver_cds) });
      }
    }
    const { results } = await this.env
      .DTAKO_DB!.prepare("SELECT road, status, marks, decided_by, decided_at FROM net780_road_decisions WHERE comp_id = ? ORDER BY id")
      .bind(compId)
      .all<Omit<RoadDecision, "marks"> & { marks: string }>();
    return roadsToDecide(tracks, results.map((d) => ({ ...d, marks: JSON.parse(d.marks) })));
  }

  /**
   * GET /restraint-api/net780-ways/roads — 制限速度が書いておらず、印の付いた操作が 65km/h を超えた道の一覧。
   * `?road=名前` なら、その道の形 (制限の書いてある区間も) と、決めると取り込まれる区間 (`decided`) も返す。読むだけ。
   */
  private async handleNet780Roads(record: TheearthSessionRecord, url: URL): Promise<Response> {
    if (!this.env.DTAKO_DB) return dvrJsonError(503, "DTAKO_DB の binding がありません");
    // 定期の回を待たずに、新しい道路データで見せる (版が同じなら何もしない。読むのは R2 と D1 だけ)
    await this.fillNet780Limits(this.env.DTAKO_DB, record.compId);
    const roads = await this.net780RoadsToDecide(record.compId);
    const index = await this.env.DTAKO_R2?.get("road-limits/index.json");
    const version = index ? ((await index.json()) as { version: string }).version : null;
    const name = url.searchParams.get("road");
    if (!name) return Response.json({ version, roads });
    const road = roads.find((r) => r.road === name);
    if (!road) return dvrJsonError(404, "この道は決める必要がありません (もう道路データで決まるか、印がありません)");
    const seen = new Set<string>();
    const shapes: LimitRoad[] = [];
    for (const tile of new Set(road.marks.flatMap((m) => m.over_at.map((i) => tileOf(m.points[i]))))) {
      const obj = await this.env.DTAKO_R2!.get(`road-limits/${tile}.json`);
      for (const line of obj ? ((await obj.json()) as { roads: LimitRoad[] }).roads : []) {
        const key = line[3].join();
        if (line[2] !== name || seen.has(key)) continue; // タイルの境をまたぐ道は両方に入っている
        seen.add(key);
        shapes.push(line);
      }
    }
    const decided = decidedLines(shapes, road.marks.map((m) => m.points));
    return Response.json({ version, road, shapes: shapes.map(([kmh, source, , shape], i) => ({ kmh, source, shape, decided: decided[i] })) });
  }

  /** PUT /restraint-api/net780-ways/roads — 道ごとに「アウト」「押してよい」を決める・取り消す。 */
  private async handleNet780RoadDecision(record: TheearthSessionRecord, body: unknown): Promise<Response> {
    const decision = parseRoadDecision(body);
    if ("error" in decision) return dvrJsonError(400, decision.error);
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "DTAKO_DB の binding がありません");
    const known = (await this.net780RoadsToDecide(record.compId)).find((r) => r.road === decision.road);
    if (!known || !decision.marks.every((m) => known.marks.some((k) => sameMark(k, m)))) {
      return dvrJsonError(404, "この道に、その印はありません。一覧を読み直してください");
    }
    // 同じ印についての前の決定は消してから入れる (取り消しは消すだけ)
    const { results } = await db
      .prepare("SELECT id, marks FROM net780_road_decisions WHERE comp_id = ? AND road = ?")
      .bind(record.compId, decision.road)
      .all<{ id: number; marks: string }>();
    for (const { id, marks } of results) {
      const all = JSON.parse(marks) as MarkKey[];
      const rest = all.filter((m) => !decision.marks.some((d) => sameMark(d, m)));
      if (!rest.length) await db.prepare("DELETE FROM net780_road_decisions WHERE id = ?").bind(id).run();
      else if (rest.length < all.length) await db.prepare("UPDATE net780_road_decisions SET marks = ? WHERE id = ?").bind(JSON.stringify(rest), id).run();
    }
    if (decision.status) {
      await db
        .prepare("INSERT INTO net780_road_decisions (comp_id, road, status, marks, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(record.compId, decision.road, decision.status, JSON.stringify(decision.marks), record.viewerEmail ?? null, new Date().toISOString())
        .run();
    }
    return Response.json({ road: (await this.net780RoadsToDecide(record.compId)).find((r) => r.road === decision.road) });
  }

  /**
   * GET /restraint-api/net780-ways/edits?operation_no= — 車載器の元の記録と、社内のデジタコの今のイベントの差
   * (`net780-edits.ts`)。読むだけ。**社内の DB は重いので、この運行の日を 1 日ずつ順に読む** (並べない)。
   */
  private async handleNet780WayEdits(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const operationNo = url.searchParams.get("operation_no") ?? "";
    if (!/^\d{22}$/.test(operationNo)) return dvrJsonError(400, "operation_no は 22 桁の運行NO です");
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "DTAKO_DB の binding がありません");
    const op = await db
      .prepare("SELECT driver_cds, started_at, ended_at, origin FROM net780_analyses WHERE comp_id = ? AND operation_no = ? AND origin IS NOT NULL")
      .bind(record.compId, operationNo)
      .first<{ driver_cds: string; started_at: string; ended_at: string; origin: string }>();
    if (!op) return dvrJsonError(404, "この運行はまだ調べていません");
    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);
    const [driver] = JSON.parse(op.driver_cds) as string[];
    try {
      const events: ReturnType<typeof pickOperationEvents> = [];
      const last = op.ended_at.slice(0, 10);
      for (let day = op.started_at.slice(0, 10); day <= last; day = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10)) {
        const res = await reader.read(`/api/kintai/day-events?${new URLSearchParams({ driver, date: day })}`);
        if (!res.ok) throw new Error(`day-events が ${res.status} を返しました`);
        events.push(...pickOperationEvents(await res.json(), operationNo, day));
      }
      // 1 行も無いのは「全部消した」ではなく、乗務員の付け替えなどで見つけられていない
      if (!events.length) return dvrJsonError(404, "社内のデジタコに、この運行の行が見つかりません");
      return Response.json({ operation_no: operationNo, edits: net780Edits(JSON.parse(op.origin), events) });
    } catch (err) {
      console.error(JSON.stringify({ net780_way_edits: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "社内のデジタコの今のイベントを読めませんでした");
    }
  }

  /** POST /cron/net780-ways{,/edits,/review,/roads,/decide} — MCP から。画面と同じ処理に、body の引数を渡すだけ。 */
  private async handleCronNet780Ways(request: Request, url: URL): Promise<Response> {
    const body = (await request.json()) as Record<string, unknown> & { comp_id: string };
    const record = { compId: body.comp_id, viewerEmail: "MCP" } as TheearthSessionRecord;
    if (url.pathname.endsWith("/review")) {
      return this.handleNet780WayReview(record, new Request(url, { method: "PUT", body: JSON.stringify(body) }));
    }
    if (url.pathname.endsWith("/decide")) return this.handleNet780RoadDecision(record, body);
    if (url.pathname.endsWith("/roads")) {
      if (body.road) url.searchParams.set("road", String(body.road));
      return this.handleNet780Roads(record, url);
    }
    for (const key of ["month", "operation_no"]) url.searchParams.set(key, String(body[key] ?? ""));
    return url.pathname.endsWith("/edits") ? this.handleNet780WayEdits(record, url) : this.handleNet780Ways(record, url);
  }

  /** PUT /restraint-api/net780-ways/review — 確認候補に印 (確認済み・誤検知) とメモを付ける・直す・外す。 */
  private async handleNet780WayReview(record: TheearthSessionRecord, request: Request): Promise<Response> {
    const review = parseNet780Review(await request.json().catch(() => null));
    if ("error" in review) return dvrJsonError(400, review.error);
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "DTAKO_DB の binding がありません");
    const key = [record.compId, review.operationNo, review.button, review.start];
    if (review.status === null) {
      await db
        .prepare("DELETE FROM net780_way_reviews WHERE comp_id = ? AND operation_no = ? AND button = ? AND start = ?")
        .bind(...key)
        .run();
      return Response.json({ review: null });
    }
    const known = await db
      .prepare(
        `SELECT 1 FROM net780_analyses, json_each(ways) w WHERE comp_id = ? AND operation_no = ?
          AND json_extract(w.value, '$.button') = ? AND json_extract(w.value, '$.start') = ?`,
      )
      .bind(...key)
      .first();
    if (!known) return dvrJsonError(404, "この運行に、そのボタンの操作がありません");
    const saved = {
      status: review.status,
      note: review.note,
      reviewed_by: record.viewerEmail ?? null,
      reviewed_at: new Date().toISOString(),
    };
    await db
      .prepare(
        `INSERT INTO net780_way_reviews (comp_id, operation_no, button, start, status, note, reviewed_by, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (comp_id, operation_no, button, start) DO UPDATE SET
           status = excluded.status, note = excluded.note, reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at`,
      )
      .bind(...key, saved.status, saved.note, saved.reviewed_by, saved.reviewed_at)
      .run();
    return Response.json({ review: { operation_no: review.operationNo, button: review.button, start: review.start, ...saved } });
  }

  /** 運行NO から直接選んで (検索せずに) zip を取る。取れない・別の運行の zip なら `null`、session 切れは投げる。 */
  private async downloadNet780Direct(
    account: DtakoAccountRaw,
    jobState: { reloginAttempts: number; logins: Array<LoginResult & { at: number }> },
    target: Net780DownloadTarget,
  ): Promise<ArrayBuffer | null> {
    try {
      const zip = await retryNet780Download(() =>
        this.withTheearthLoginSession(account, jobState, (jar) => downloadNet780Zip(jar, [target])),
      );
      return net780ZipHasOperation(listZipEntryNames(zip), target.operationNo) ? zip : null;
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) throw err;
      console.log(
        JSON.stringify({ net780_archive: "direct_failed", comp_id: account.comp_id, ope_no: target.operationNo, error: describeUnknownError(err) }),
      );
      return null;
    }
  }

  /** アーカイブ済みの NET780 zip (D1 `dtako_uploads` の単一運行の行 → R2)。無い・読めないときは `null`。 */
  private async archivedNet780Zip(operationNo: string): Promise<ArrayBuffer | null> {
    const db = this.env.DTAKO_DB;
    const bucket = this.env.DTAKO_R2;
    if (!db || !bucket) return null;
    try {
      const row = await db
        .prepare(`SELECT r2_key, operation_count FROM dtako_uploads WHERE dataset = 'net780' AND operation_no = ? LIMIT 1`)
        .bind(operationNo)
        .first<{ r2_key: string | null; operation_count: number | null }>();
      if (!isNet780CatalogRowUsable(row) || !row?.r2_key) return null;
      const obj = await bucket.get(row.r2_key);
      return obj ? await obj.arrayBuffer() : null;
    } catch (err) {
      console.error(JSON.stringify({ rest_start_sync: "archived_zip_failed", operation_no: operationNo, error: describeUnknownError(err) }));
      return null;
    }
  }

  /**
   * `items` を 1 job (= 1 回の `enqueueScrape`) の中で直列に処理する。ログイン
   * セッション (`jobState`) を全件で共有するので theearth へのログインは通常 1 回。
   * 各 item は `net780-archive.ts` のヘッダコメントの手順:
   *
   * 1. D1 カタログに単一運行の行が既にあれば `already` (theearth に行かない)
   * 2. 読取日 [開始日, +2 日] + 車輌CD で `searchNet780` → `operationNo` 一致行
   *    (一致判定は operationNo だけ)。無ければ [開始日, +14 日] でもう 1 回。
   *    それでも無ければ `not_found` (`net780ArchiveSearchPlan`)
   * 3. `downloadNet780Zip` (503 が多いので `retryNet780Download`) →
   *    `saveNet780ToR2` を **`await`** (`waitUntil` だと D1 書き込みが消える実害、
   *    `saveNet780ToR2` の doc comment) → `archived` + `bytes`
   * 4. 例外は `runBatchSequential` が `error` として積んで次へ。session 切れ
   *    (`VenusSessionExpiredError`、`withTheearthLoginSession` の再ログイン予算も
   *    尽きた後) は残りを打ち切り `truncated` + `remaining`
   */
  private async runNet780ArchiveBatch(account: DtakoAccountRaw, items: Net780ArchiveItem[]): Promise<Response> {
    const jobState = this.makeTheearthLoginJobState();
    const batch = await runBatchSequential<Net780ArchiveItem, Net780ArchiveResult>(items, async (item, index) => {
      if (await this.isNet780Archived(item.opeNo)) {
        return { ope_no: item.opeNo, status: "already" };
      }
      const result = await this.searchAndArchiveNet780(account, jobState, item, index);
      delete result.zip;
      return result;
    });

    const summary = summarizeNet780ArchiveBatch(items, batch);
    console.log(
      JSON.stringify({
        net780_archive: "done",
        comp_id: account.comp_id,
        item_count: items.length,
        success_count: summary.success_count,
        failure_count: summary.failure_count,
        truncated: summary.truncated,
        remaining: summary.remaining,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      }),
    );
    return Response.json({
      ok: true,
      comp_id: account.comp_id,
      ...summary,
      theearth_logins: jobState.logins.length,
      theearth_kicked: jobState.logins.some((l) => l.kicked),
    });
  }

  /**
   * POST /cron/dtako/reimport — body {comp_id, ope_no, start_ope, unko_no,
   * reset_timecard?} (単体) か {comp_id, items: [{ope_no, start_ope, unko_no,
   * reset_timecard?}, ...]} (バッチ、Refs #633)。運行 1 件の csvdata.zip を
   * **自前ログイン**で取得し、オンプレ rust-ichibanboshi の
   * `POST /api/dtako/autoload` (Refs #205 の 58/61/63/65、**変更しない**) へ
   * そのまま push する (Refs ohishi-exp/rust-ichibanboshi#280、#205 の 67)。
   *
   * **単体形式の body/応答は `items` 追加前と 1 バイトも変えていない**
   * (`parseDtakoReimportRequest` 参照。`unko_no` は `reimport` にだけ必須 —
   * バッチでも省略できない)。
   *
   * `runOperationZip` と同じ「comp_id 単位 DO + 都度 `login()`」だが、こちらは
   * **取り込みまで実行する**破壊的操作なので、同じ `scrapeQueue` で直列化しつつも
   * 応答は同期で返す (受理しただけの 202 にしない — 呼び出し元がその場で
   * entries / 取り込み結果を見られるようにする)。
   */
  private async handleCronDtakoReimport(request: Request): Promise<Response> {
    let body: {
      comp_id?: unknown;
      ope_no?: unknown;
      start_ope?: unknown;
      unko_no?: unknown;
      reset_timecard?: unknown;
      items?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const parsed = parseDtakoReimportRequest(body);
    if ("error" in parsed) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }

    const account = await this.resolveAccount(parsed.compId);
    if (!account) {
      return Response.json({ error: `comp_id=${parsed.compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }

    // 機械経路は `dispatchRestraintApi` の 1 社判定を通らないので、ここで同じ判定をする
    if (!judgeFoldScope({ compId: parsed.compId, kintaiCompId: this.env.KINTAI_COMP_ID }).inScope) {
      return Response.json({ error: KINTAI_SINGLE_COMP_FORBIDDEN }, { status: 403 });
    }
    // ② の送り先 (勤怠 Worker、`kintaiAutoloader`)
    const autoloader = await this.kintaiAutoloaderFor(parsed.compId, "dtako_reimport", DTAKO_AUTOLOAD_PATH);
    if (!autoloader) {
      return Response.json({ error: KINTAI_AUTOLOAD_NOT_CONFIGURED }, { status: 503 });
    }

    if (!parsed.isBatch) {
      const { opeNo, startOpe, unkoNo, resetTimecard } = parsed.items[0];
      return this.enqueueScrape(() =>
        this.runDtakoReimportJob(account, { opeNo, startOpe, unkoNo, resetTimecard }, autoloader),
      );
    }
    try {
      assertBatchSizeWithinLimit(parsed.items.length);
    } catch (err) {
      if (err instanceof BatchTooLargeError) return Response.json({ error: err.message }, { status: 400 });
      throw err;
    }
    return this.enqueueScrape(() =>
      this.runDtakoReimportBatch(account, parsed.items, autoloader),
    );
  }

  private async runDtakoReimportJob(
    account: DtakoAccountRaw,
    input: { opeNo: string; startOpe: string; unkoNo: string; resetTimecard: boolean },
    autoloader: KintaiAutoloader,
  ): Promise<Response> {
    // 自前ログインセッションは再集計 (recalculateWork) と zip 取得
    // (downloadOperationCsvZip) で使い回す — DO インスタンス内キャッシュ経由
    // (`withTheearthLoginSession`、Refs #633-20)。login() はどちらの呼び出しに
    // も埋め込まない — `fetchZip` が `recalculateWork` を経由しなくても
    // (将来そういう経路ができても) ログイン済み jar を確実に使える。
    const jobState = this.makeTheearthLoginJobState();
    // deps.recalculateWork の戻り値は Promise<void> (dtako-reimport.ts の pure 側の
    // 契約) なので、ログに出す unlocked/selfUnlocked はクロージャの外の可変
    // オブジェクトで受け取る (Refs #633-23、runOperationZip と同じ理由)。
    const unlockInfo: { unlocked: boolean | null; selfUnlocked: boolean | null } = {
      unlocked: null,
      selfUnlocked: null,
    };
    const deps: DtakoReimportDeps = {
      recalculateWork: async () => {
        await this.withTheearthLoginSession(account, jobState, async (jar) => {
          // Refs #633-23 (dtako-alc-upload と同じ理由、runOperationZip のコメント参照)。
          await releaseLoadedOperation(jar);
          const result = await recalculateWorkUnattended(jar, input.opeNo, input.startOpe);
          unlockInfo.unlocked = result.unlocked;
          unlockInfo.selfUnlocked = result.selfUnlocked;
          await releaseLoadedOperation(jar);
        });
      },
      fetchZip: () =>
        this.withTheearthLoginSession(account, jobState, (jar) =>
          downloadOperationCsvZip(jar, { opeNo: input.opeNo, startOpe: input.startOpe }),
        ),
      autoload: autoloader.autoload,
    };
    try {
      const report = await runDtakoReimportPure(deps, {
        opeNo: input.opeNo,
        startOpe: input.startOpe,
        unkoNo: input.unkoNo,
        resetTimecard: input.resetTimecard,
      });
      if (!report.recalculate.ok) {
        console.error(
          JSON.stringify({
            dtako_reimport: "recalculate_failed",
            comp_id: account.comp_id,
            unko_no: input.unkoNo,
            message: report.recalculate.error,
          }),
        );
      }
      console.log(
        JSON.stringify({
          dtako_reimport: "ok",
          comp_id: account.comp_id,
          unko_no: input.unkoNo,
          recalculate_ok: report.recalculate.ok,
          bytes: report.bytes,
          entries: report.entries,
          http_status: report.http_status,
          theearth_logins: jobState.logins.length,
          theearth_kicked: jobState.logins.some((l) => l.kicked),
          theearth_unlocked: unlockInfo.unlocked,
          theearth_self_unlocked: unlockInfo.selfUnlocked,
        }),
      );
      return Response.json({
        ...report,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
        theearth_unlocked: unlockInfo.unlocked,
        theearth_self_unlocked: unlockInfo.selfUnlocked,
      });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        return Response.json({ error: THEEARTH_SESSION_EXPIRED_MESSAGE }, { status: 401 });
      }
      // **push 送信後に応答を確定できなかった場合は区別する** (親指摘
      // 2026-08-01)。取り込みは応答より前に走るため、盲目的な再実行は二重取り込み
      // になりうる — `uncertain: true` を呼び出し元 (kyuyo-mcp tool) まで伝える。
      if (err instanceof DtakoReimportPushUncertainError) {
        console.error(
          JSON.stringify({
            dtako_reimport: "push_uncertain",
            comp_id: account.comp_id,
            unko_no: input.unkoNo,
            message: err.message,
          }),
        );
        return Response.json({ error: err.message, uncertain: true }, { status: 502 });
      }
      if (err instanceof ReportParamError || err instanceof DtakoReimportError) {
        return Response.json({ error: err.message }, { status: 400 });
      }
      const message =
        err instanceof TheearthClientError ? err.message : `dtako reimport に失敗しました (${describeUnknownError(err)})`;
      console.error(
        JSON.stringify({ dtako_reimport: "failed", comp_id: account.comp_id, unko_no: input.unkoNo, message }),
      );
      return Response.json({ error: message }, { status: 502 });
    }
  }

  /**
   * バッチ版 `runDtakoReimportJob` (Refs #633)。`items` を 1 job で直列に処理し、
   * ログインセッション (`jobState`) を全件で共有する。1 件の失敗は
   * `results[i]` に理由 (`err.message`、`DtakoReimportPushUncertainError` を
   * 含む) を積んで続行し、`VenusSessionExpiredError` だけは残りを打ち切る
   * (`runBatchSequential` の契約、`cron-batch.ts` 参照)。 */
  private async runDtakoReimportBatch(
    account: DtakoAccountRaw,
    items: DtakoReimportItem[],
    autoloader: KintaiAutoloader,
  ): Promise<Response> {
    const jobState = this.makeTheearthLoginJobState();
    const batch = await runBatchSequential(items, async (item, index) => {
      const unlockInfo: { unlocked: boolean | null; selfUnlocked: boolean | null } = {
        unlocked: null,
        selfUnlocked: null,
      };
      const deps: DtakoReimportDeps = {
        recalculateWork: async () => {
          await this.withTheearthLoginSession(account, jobState, async (jar) => {
            await releaseLoadedOperation(jar);
            const result = await recalculateWorkUnattended(jar, item.opeNo, item.startOpe);
            unlockInfo.unlocked = result.unlocked;
            unlockInfo.selfUnlocked = result.selfUnlocked;
            await releaseLoadedOperation(jar);
          });
        },
        fetchZip: () =>
          this.withTheearthLoginSession(account, jobState, (jar) =>
            downloadOperationCsvZip(jar, { opeNo: item.opeNo, startOpe: item.startOpe }),
          ),
        autoload: autoloader.autoload,
      };
      const report = await runDtakoReimportPure(deps, {
        opeNo: item.opeNo,
        startOpe: item.startOpe,
        unkoNo: item.unkoNo,
        resetTimecard: item.resetTimecard,
      });
      if (!report.recalculate.ok) {
        console.error(
          JSON.stringify({
            dtako_reimport_batch: "recalculate_failed",
            comp_id: account.comp_id,
            unko_no: item.unkoNo,
            index,
            message: report.recalculate.error,
          }),
        );
      }
      console.log(
        JSON.stringify({
          dtako_reimport_batch: "ok",
          comp_id: account.comp_id,
          unko_no: item.unkoNo,
          index,
          recalculate_ok: report.recalculate.ok,
          bytes: report.bytes,
          http_status: report.http_status,
          theearth_unlocked: unlockInfo.unlocked,
          theearth_self_unlocked: unlockInfo.selfUnlocked,
        }),
      );
      // 構造化ログ (上の console.log) にしか出ていなかった抜けを直す (Refs #633-24)。
      return { ...report, theearth_unlocked: unlockInfo.unlocked, theearth_self_unlocked: unlockInfo.selfUnlocked };
    });

    const successCount = batch.results.filter((r) => r.ok).length;
    console.log(
      JSON.stringify({
        dtako_reimport_batch: "done",
        comp_id: account.comp_id,
        item_count: items.length,
        success_count: successCount,
        failure_count: batch.results.length - successCount,
        truncated: batch.truncated,
        remaining: batch.remaining,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      }),
    );
    return Response.json({
      ok: true,
      comp_id: account.comp_id,
      results: batch.results,
      success_count: successCount,
      failure_count: batch.results.length - successCount,
      truncated: batch.truncated,
      remaining: batch.remaining,
      theearth_logins: jobState.logins.length,
      theearth_kicked: jobState.logins.some((l) => l.kicked),
    });
  }

  /**
   * POST /cron/dtako/alc-upload — body {comp_id, ope_no, start_ope} (単体) か
   * {comp_id, items: [{ope_no, start_ope}, ...]} (バッチ、Refs #633)。運行 1 件の
   * csvdata.zip を**自前ログイン**で取得し、rust-alc-api の `POST /api/upload`
   * (`alc-internal-upload.ts` の `uploadDtakoZipViaAlcInternalProxy`、
   * `runCronDtakoScrape` が読取日ぶん全部で使うのと同じ経路) へ**運行1件だけ**で
   * 投入する (Refs #633-7)。
   *
   * **単体形式の body/応答は `items` 追加前と 1 バイトも変えていない**
   * (`parseDtakoAlcUploadRequest` 参照。`unko_no` はこの経路には無い —
   * `reimport` と違い、zip 内 KUDGURI.csv から読むため受け取らない)。
   *
   * `handleCronDtakoReimport` (オンプレ autoload 向け) と対になる — こちらは
   * `unko_no` が要らない (`/api/upload` は zip 内の KUDGURI.csv から unko_no を
   * 読むため URL に載せる必要が無い)。中身を先に確認したいだけなら、この口を
   * 叩く前に既存の read-only な `POST /cron/dtako/operation-zip` を使うこと
   * (`runDtakoAlcUploadPure` の module doc 参照 — この route に preview は無い)。
   */
  private async handleCronDtakoAlcUpload(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; ope_no?: unknown; start_ope?: unknown; items?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const parsed = parseDtakoAlcUploadRequest(body);
    if ("error" in parsed) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }

    const account = await this.resolveAccount(parsed.compId);
    if (!account) {
      return Response.json({ error: `comp_id=${parsed.compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }

    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) {
      return Response.json(
        { error: "INTERNAL_SHARED_SECRET 未設定のため alc へ投入できません" },
        { status: 503 },
      );
    }

    if (!parsed.isBatch) {
      const { opeNo, startOpe } = parsed.items[0];
      return this.enqueueScrape(() => this.runDtakoAlcUploadJob(account, { opeNo, startOpe }, sharedSecret));
    }
    try {
      assertBatchSizeWithinLimit(parsed.items.length);
    } catch (err) {
      if (err instanceof BatchTooLargeError) return Response.json({ error: err.message }, { status: 400 });
      throw err;
    }
    return this.enqueueScrape(() => this.runDtakoAlcUploadBatch(account, parsed.items, sharedSecret));
  }

  /**
   * POST /cron/dtako/alc-upload-driver — body `{comp_id, driver_cd, from, to}`。
   * **乗務員 1 名 × 期間**を 1 回の zip 取得で alc へ取り込み直す。
   *
   * ## 既存 2 経路との住み分け
   *
   * | 口 | 単位 | `has_kudgivt` が FALSE に戻る範囲 |
   * |---|---|---|
   * | `/cron/dtako` (日次 cron / `run_dtako_scrape`) | **読取日** | その日の**全乗務員** |
   * | `/cron/dtako/alc-upload` | **運行 1 件** | その運行だけ |
   * | ここ | **乗務員 × 期間** | **その乗務員の運行だけ** |
   *
   * **読取日 ≠ 運行日** (長距離は運行終了の数日後に読取日が付く) なので、
   * 「ある乗務員のこの期間を直したい」を読取日で表すには人が逆引きするしかなく、
   * しかも巻き込みが全乗務員に広がっていた。theearth の CSV 出力画面
   * (F-NOS3010) は **日付範囲 × 乗務員CD range** を持っているので、
   * `downloadCsvZip` に乗務員を渡すだけでこれが解ける
   * (`theearth-client.ts` の `CsvDateRange.driverCd`)。
   *
   * - **運行を列挙しない。** 1 期間 = 1 zip = 1 回の `/api/upload`。alc の
   *   `process_zip` は zip 内 KUDGURI.csv の行数ぶん `insert_operation` する
   * - **期間は `expandScrapeDateRange` の上限 (31 日) まで。** 超えたら 400 で
   *   拒否する (黙って narrow しない)。月単位で呼び直すのは呼び出し側
   * - **読取日ではなく「日付範囲」として渡す。** 画面の既定と同じく `rdoDate1`
   *   (読取日指定) で送っているので、`from`/`to` は**読取日**
   * - **スクレイプ履歴 (`recordCronScrapeHistory`) は書かない。** あれは
   *   「この読取日を全乗務員ぶん取り直した」を表す記録で、1 名だけ取り直した
   *   ことを同じ形で残すと、後から見た人が「その日は取り直し済み」と誤読する
   */
  private async handleCronDtakoAlcUploadDriver(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; driver_cd?: unknown; from?: unknown; to?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const driverCd = typeof body.driver_cd === "string" ? body.driver_cd.trim() : "";
    // theearth の乗務員CD 欄は maxLength=8。
    if (!/^\d{1,8}$/.test(driverCd)) {
      return Response.json({ error: "driver_cd は乗務員CD (数字 8 桁まで) で指定してください" }, { status: 400 });
    }
    const from = typeof body.from === "string" ? body.from : "";
    const to = typeof body.to === "string" ? body.to : "";
    const range = expandScrapeDateRange(from, to);
    if (!range) {
      return Response.json(
        { error: `from / to は YYYY-MM-DD で from <= to を指定してください: "${from}" / "${to}"` },
        { status: 400 },
      );
    }
    if (range.dropped > 0) {
      return Response.json(
        {
          error:
            `期間は最大 ${range.dates.length} 日です (${range.dates.length + range.dropped} 日を受け取りました) — ` +
            "分割して呼び直してください",
        },
        { status: 400 },
      );
    }
    const compId =
      (typeof body.comp_id === "string" && body.comp_id.trim()) || (this.env.KINTAI_COMP_ID ?? "").trim();
    if (!compId) return Response.json({ error: "comp_id が解決できません" }, { status: 503 });

    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) {
      return Response.json(
        { error: "INTERNAL_SHARED_SECRET 未設定のため alc へ投入できません" },
        { status: 503 },
      );
    }
    return this.enqueueScrape(() =>
      this.runDtakoDriverRangeUploadJob(account, { driverCd, startDate: from, endDate: to }, sharedSecret),
    );
  }

  /**
   * 乗務員 1 名 × 期間の zip を取って alc へ投入する (`handleCronDtakoAlcUploadDriver`
   * の実処理)。`runCronDtakoScrape` と同じ `scrapeViaHttp` + alc-internal-proxy の
   * 組み合わせだが、**スクレイプ履歴と畳み直し (fold) は回さない** (前者は上の
   * doc の理由、後者は取り込み後に呼び出し側が月単位で回す方が実際の運用に合う)。
   */
  private async runDtakoDriverRangeUploadJob(
    account: DtakoAccountRaw,
    input: { driverCd: string; startDate: string; endDate: string },
    sharedSecret: string,
  ): Promise<Response> {
    const logBase = {
      dtako_alc_upload_driver: "run",
      comp_id: account.comp_id,
      driver_cd: input.driverCd,
      range: `${input.startDate}..${input.endDate}`,
    };
    const timer = new PhaseTimer();
    try {
      const zip = await scrapeViaHttp(
        {
          compId: account.comp_id,
          userName: account.user_name,
          userPass: account.user_pass,
          startDate: input.startDate,
          endDate: input.endDate,
          driverCd: input.driverCd,
        },
        (step) => console.log(JSON.stringify({ ...logBase, step })),
        undefined,
        {},
        timer,
      );
      // 空 ZIP (その期間にその乗務員の運行が無い) は投入しない — alc に空を
      // 投げても has_kudgivt を落とすだけで得が無い。**0 件は正常な答え**なので
      // 200 で返し、失敗 (下の catch) と区別できる形にする。
      assertZipReadyForAlcUpload(zip);
      const uploadBody = await uploadDtakoZipViaAlcInternalProxy(
        {
          sharedSecret,
          tenantId: account.tenant_id,
          filename: "csvdata.zip",
          zipBytes: zip,
        },
        this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
      );
      const outcome = parseAlcUploadResponse(uploadBody);
      console.log(JSON.stringify({ ...logBase, status: "ok", bytes: zip.byteLength, ...timer.report() }));
      // 取り込みが終わったので「要再計算」を 1 回流す (失敗しても取り込みの成功は変えない)。
      const recalculatePending = await this.recalcPendingAfterIngest(account, sharedSecret, logBase);
      return Response.json({
        ok: true,
        comp_id: account.comp_id,
        driver_cd: input.driverCd,
        recalculate_pending: recalculatePending,
        from: input.startDate,
        to: input.endDate,
        bytes: zip.byteLength,
        upload_id: outcome.uploadId,
        operations_count: outcome.operationsCount,
        split_failed: outcome.splitFailed,
        split_confirmed: false,
        notes: {
          has_kudgivt:
            "この取り込みで対象乗務員の運行の has_kudgivt は DEFAULT FALSE に戻ります。" +
            "split (CSV分割) が成功するまで、その運行は読み取り側 (events/etags/Y時間) から一時的に消えます。",
          split:
            "split は非同期に走るため、この応答の split_failed は取り込み直後の" +
            "スナップショットでしかなく確定ではありません。",
          fold: "畳み直し (fold) はここでは回しません — 取り込み後に run_kintai_recalc を月単位で回してください。",
        },
      });
    } catch (err) {
      const message = describeUnknownError(err);
      console.error(JSON.stringify({ ...logBase, status: "error", message, ...timer.report() }));
      return Response.json({ error: message }, { status: 502 });
    }
  }

  private async runDtakoAlcUploadJob(
    account: DtakoAccountRaw,
    input: { opeNo: string; startOpe: string },
    sharedSecret: string,
  ): Promise<Response> {
    // 自前ログインセッションは再集計 (recalculateWork) と zip 取得
    // (downloadOperationCsvZip) で使い回す — DO インスタンス内キャッシュ経由
    // (`withTheearthLoginSession`、dtako-reimport と同じ理由、Refs #633-20)。
    const jobState = this.makeTheearthLoginJobState();
    // Refs #633-23 (runDtakoReimportJob と同じ理由) — deps.recalculateWork は
    // Promise<void> 契約なので、ログに出す情報はクロージャの外の可変オブジェクトで
    // 受け取る。
    const unlockInfo: { unlocked: boolean | null; selfUnlocked: boolean | null } = {
      unlocked: null,
      selfUnlocked: null,
    };
    const deps: DtakoAlcUploadDeps = {
      recalculateWork: async () => {
        await this.withTheearthLoginSession(account, jobState, async (jar) => {
          // Refs #633-23 (runOperationZip のコメント参照)。
          await releaseLoadedOperation(jar);
          const result = await recalculateWorkUnattended(jar, input.opeNo, input.startOpe);
          unlockInfo.unlocked = result.unlocked;
          unlockInfo.selfUnlocked = result.selfUnlocked;
          await releaseLoadedOperation(jar);
        });
      },
      fetchZip: () =>
        this.withTheearthLoginSession(account, jobState, (jar) =>
          downloadOperationCsvZip(jar, { opeNo: input.opeNo, startOpe: input.startOpe }),
        ),
      uploadZip: (filename, zipBytes) =>
        uploadDtakoZipViaAlcInternalProxy(
          { sharedSecret, tenantId: account.tenant_id, filename, zipBytes },
          this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
        ),
    };
    try {
      const report = await runDtakoAlcUploadPure(deps, { opeNo: input.opeNo, startOpe: input.startOpe });
      if (!report.recalculate.ok) {
        console.error(
          JSON.stringify({
            dtako_alc_upload: "recalculate_failed",
            comp_id: account.comp_id,
            ope_no: input.opeNo,
            message: report.recalculate.error,
          }),
        );
      }
      const line = {
        dtako_alc_upload: "ok" as const,
        comp_id: account.comp_id,
        ope_no: input.opeNo,
        recalculate_ok: report.recalculate.ok,
        bytes: report.bytes,
        upload_id: report.upload_id,
        split_failed: report.split_failed,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
        theearth_unlocked: unlockInfo.unlocked,
        theearth_self_unlocked: unlockInfo.selfUnlocked,
      };
      // split は非同期 — 失敗件数が既にこの応答に乗っていれば error レベルで鳴らす
      // (`runCronDtakoScrape` と同じ方針)。0/null (未確定) は info ログのみ。
      if (report.split_failed !== null && report.split_failed > 0) {
        console.error(
          JSON.stringify({
            ...line,
            status: "split_failed",
            message: `取り込みは成功したが CSV 分割が ${report.split_failed} 件失敗した (該当運行が読み取り側から消える)`,
          }),
        );
      } else {
        console.log(JSON.stringify({ ...line, status: "success" }));
      }
      // 取り込みが終わったので「要再計算」を 1 回流す (失敗しても取り込みの成功は変えない)。
      const recalculatePending = await this.recalcPendingAfterIngest(account, sharedSecret, {
        dtako_alc_upload: "recalculate_pending",
        comp_id: account.comp_id,
      });
      return Response.json({
        ...report,
        recalculate_pending: recalculatePending,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
        theearth_unlocked: unlockInfo.unlocked,
        theearth_self_unlocked: unlockInfo.selfUnlocked,
      });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        return Response.json({ error: THEEARTH_SESSION_EXPIRED_MESSAGE }, { status: 401 });
      }
      if (err instanceof ReportParamError) {
        return Response.json({ error: err.message }, { status: 400 });
      }
      if (err instanceof DtakoAlcUploadError) {
        console.error(
          JSON.stringify({
            dtako_alc_upload: "failed",
            phase: "alc_upload",
            comp_id: account.comp_id,
            ope_no: input.opeNo,
            message: err.message,
          }),
        );
        return Response.json({ error: err.message }, { status: 502 });
      }
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `dtako alc-upload に失敗しました (${describeUnknownError(err)})`;
      console.error(
        JSON.stringify({
          dtako_alc_upload: "failed",
          phase: "theearth_fetch",
          comp_id: account.comp_id,
          ope_no: input.opeNo,
          message,
        }),
      );
      return Response.json({ error: message }, { status: 502 });
    }
  }

  /**
   * バッチ版 `runDtakoAlcUploadJob` (Refs #633)。`items` を 1 job で直列に処理し、
   * ログインセッション (`jobState`) を全件で共有する。1 件の失敗は
   * `results[i]` に理由を積んで続行し、`VenusSessionExpiredError` だけは残りを
   * 打ち切る (`runBatchSequential` の契約、`cron-batch.ts` 参照)。 */
  private async runDtakoAlcUploadBatch(
    account: DtakoAccountRaw,
    items: DtakoAlcUploadItem[],
    sharedSecret: string,
  ): Promise<Response> {
    return Response.json(await this.runDtakoAlcUploadBatchBody(account, items, sharedSecret));
  }

  /** `runDtakoAlcUploadBatch` の応答の中身。`runAlcUploadRecentJob` も結末を読むためにこれを直接呼ぶ
   * (どちらも `scrapeQueue` の中。キューに積み直すと自分を待って止まる)。 */
  private async runDtakoAlcUploadBatchBody(
    account: DtakoAccountRaw,
    items: DtakoAlcUploadItem[],
    sharedSecret: string,
  ) {
    const jobState = this.makeTheearthLoginJobState();
    const batch = await runBatchSequential(items, async (item, index) => {
      const unlockInfo: { unlocked: boolean | null; selfUnlocked: boolean | null } = {
        unlocked: null,
        selfUnlocked: null,
      };
      const deps: DtakoAlcUploadDeps = {
        recalculateWork: async () => {
          await this.withTheearthLoginSession(account, jobState, async (jar) => {
            await releaseLoadedOperation(jar);
            const result = await recalculateWorkUnattended(jar, item.opeNo, item.startOpe);
            unlockInfo.unlocked = result.unlocked;
            unlockInfo.selfUnlocked = result.selfUnlocked;
            await releaseLoadedOperation(jar);
          });
        },
        fetchZip: () =>
          this.withTheearthLoginSession(account, jobState, (jar) =>
            downloadOperationCsvZip(jar, { opeNo: item.opeNo, startOpe: item.startOpe }),
          ),
        uploadZip: (filename, zipBytes) =>
          uploadDtakoZipViaAlcInternalProxy(
            { sharedSecret, tenantId: account.tenant_id, filename, zipBytes },
            this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
          ),
      };
      const report = await runDtakoAlcUploadPure(deps, { opeNo: item.opeNo, startOpe: item.startOpe });
      if (!report.recalculate.ok) {
        console.error(
          JSON.stringify({
            dtako_alc_upload_batch: "recalculate_failed",
            comp_id: account.comp_id,
            ope_no: item.opeNo,
            index,
            message: report.recalculate.error,
          }),
        );
      }
      if (report.split_failed !== null && report.split_failed > 0) {
        console.error(
          JSON.stringify({
            dtako_alc_upload_batch: "split_failed",
            comp_id: account.comp_id,
            ope_no: item.opeNo,
            index,
            split_failed: report.split_failed,
            message: `取り込みは成功したが CSV 分割が ${report.split_failed} 件失敗した (該当運行が読み取り側から消える)`,
          }),
        );
      } else {
        console.log(
          JSON.stringify({
            dtako_alc_upload_batch: "ok",
            comp_id: account.comp_id,
            ope_no: item.opeNo,
            index,
            recalculate_ok: report.recalculate.ok,
            bytes: report.bytes,
            upload_id: report.upload_id,
            theearth_unlocked: unlockInfo.unlocked,
            theearth_self_unlocked: unlockInfo.selfUnlocked,
          }),
        );
      }
      // 構造化ログ (上の console.log/error) にしか出ていなかった抜けを直す (Refs #633-24)。
      return { ...report, theearth_unlocked: unlockInfo.unlocked, theearth_self_unlocked: unlockInfo.selfUnlocked };
    });

    const successCount = batch.results.filter((r) => r.ok).length;
    // item ごとではなくループの**後に 1 回**、upload が 1 件でも成功したときだけ
    // 「要再計算」を流す。
    const recalculatePending =
      successCount > 0
        ? await this.recalcPendingAfterIngest(account, sharedSecret, {
            dtako_alc_upload_batch: "recalculate_pending",
            comp_id: account.comp_id,
          })
        : null;
    console.log(
      JSON.stringify({
        dtako_alc_upload_batch: "done",
        comp_id: account.comp_id,
        item_count: items.length,
        success_count: successCount,
        failure_count: batch.results.length - successCount,
        truncated: batch.truncated,
        remaining: batch.remaining,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      }),
    );
    return {
      ok: true,
      comp_id: account.comp_id,
      results: batch.results,
      success_count: successCount,
      failure_count: batch.results.length - successCount,
      truncated: batch.truncated,
      remaining: batch.remaining,
      recalculate_pending: recalculatePending,
      theearth_logins: jobState.logins.length,
      theearth_kicked: jobState.logins.some((l) => l.kicked),
    };
  }

  /**
   * POST /cron/dtako/alc-upload-recent — body `{comp_id, read_date}` (Refs ippoan/alc-app#1214)。
   * 読取日 `read_date` (JST の `YYYY-MM-DD`) の運行を全部、今すぐ alc へ取り込む。
   * 点呼簿の「運行を取り込む」ボタンが押すので、**キューに積んで即 202 `{queued: true}`** を返す
   * (theearth の同時ログイン制約で、取り込みは同じ会社のキューで直列。待たせない)。
   * 受けた時点で結末の 1 件を「積んだ」状態 (`started_at: null`) で置き、status から見えるようにする。
   * どの運行を取るか・覚え・数え方は `alc-upload-recent.ts`。
   */
  private async handleCronDtakoAlcUploadRecent(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; read_date?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) return Response.json({ error: "comp_id が必要です" }, { status: 400 });
    const requestedAt = new Date();
    const parsed = parseReadDate(body.read_date, requestedAt);
    if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });

    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) {
      return Response.json(
        { error: "INTERNAL_SHARED_SECRET 未設定のため alc へ投入できません" },
        { status: 503 },
      );
    }
    const queued: AlcUploadRecentLastRun = {
      comp_id: account.comp_id,
      read_date: parsed.readDate,
      requested_at: requestedAt.toISOString(),
      started_at: null,
      finished_at: null,
      listed: null,
      skipped: null,
      uploaded: 0,
      failed: 0,
    };
    await this.ctx.storage.put(ALC_UPLOAD_RECENT_LAST_RUN_KEY, queued);
    this.ctx.waitUntil(
      this.enqueueScrape(() => this.runAlcUploadRecentJob(account, queued, sharedSecret)).catch((err) => {
        console.error(
          JSON.stringify({
            dtako_alc_upload_recent: "unexpected_error",
            comp_id: account.comp_id,
            error: describeUnknownError(err),
          }),
        );
      }),
    );
    return Response.json({ queued: true }, { status: 202 });
  }

  /** 読取日 1 日ぶんの取り込みの本体 (`scrapeQueue` の直列化の中でだけ呼ばれる)。
   * 履歴 (`recordCronScrapeHistory`)・通知・fold は書かない (`alc-upload-recent.ts` の module doc)。 */
  private async runAlcUploadRecentJob(
    account: DtakoAccountRaw,
    queued: AlcUploadRecentLastRun,
    sharedSecret: string,
  ): Promise<void> {
    const startedAt = new Date();
    const running: AlcUploadRecentLastRun = { ...queued, started_at: startedAt.toISOString() };
    await this.ctx.storage.put(ALC_UPLOAD_RECENT_LAST_RUN_KEY, running);
    const jobState = this.makeTheearthLoginJobState();
    const storedMemo = await this.ctx.storage.get<AlcUploadRecentMemo>(ALC_UPLOAD_RECENT_MEMO_KEY);
    const result = await runAlcUploadRecent(
      {
        listOperations: (range) =>
          this.withTheearthLoginSession(account, jobState, (jar) => fetchReadOperations(jar, range, range, fetch)),
        uploadBatch: async (items) =>
          (await this.runDtakoAlcUploadBatchBody(account, items, sharedSecret)).results,
      },
      queued.read_date,
      startedAt,
      storedMemo,
    );
    // 覚えは取り込めた分だけ増えている (失敗は覚えない)。
    await this.ctx.storage.put(ALC_UPLOAD_RECENT_MEMO_KEY, result.memo);
    const { memo: _memo, ...counts } = result;
    const record: AlcUploadRecentLastRun = { ...running, finished_at: new Date().toISOString(), ...counts };
    await this.ctx.storage.put(ALC_UPLOAD_RECENT_LAST_RUN_KEY, record);
    // ログに運行NO は出さない (件数と文面だけ。文面は runAlcUploadRecent が伏せてある)。
    const line = JSON.stringify({
      dtako_alc_upload_recent: record.error === undefined ? "done" : "failed",
      ...record,
      theearth_logins: jobState.logins.length,
    });
    if (record.error === undefined) console.log(line);
    else console.error(line);
  }

  /**
   * POST /cron/vehicle-log-backfill — body `{comp_id, read_date, vehicle_no}` (Refs ippoan/alc-app#1214)。
   * 1 台の `read_date` (JST の `YYYY-MM-DD`) の動態履歴を取り、`dtako_logs` に**無い時刻だけ**足す。
   * 点呼簿のボタンが押すので、**キューに積んで即 202 `{queued: true}`** を返す
   * (theearth の同時ログイン制約で、同じ会社のキューで直列)。受けた時点で結末の 1 件を
   * 「積んだ」状態 (`started_at: null`) で置く。車の特定・送る行・数え方は `vehicle-log-backfill.ts`。
   */
  private async handleCronVehicleLogBackfill(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; read_date?: unknown; vehicle_no?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) return Response.json({ error: "comp_id が必要です" }, { status: 400 });
    const requestedAt = new Date();
    const parsedDate = parseReadDate(body.read_date, requestedAt);
    if ("error" in parsedDate) return Response.json({ error: parsedDate.error }, { status: 400 });
    const parsedNo = parseVehicleNo(body.vehicle_no);
    if ("error" in parsedNo) return Response.json({ error: parsedNo.error }, { status: 400 });

    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    // binding が無いのを積んだ後で黙って失敗させない (`/cron/vehicle-state` と同じ)。
    let rpc: AlcTenantDataForwarder;
    try {
      rpc = requireAlcTenantForwarder(this.env.AUTH_WORKER_RPC);
    } catch (err) {
      return Response.json({ error: describeUnknownError(err) }, { status: 503 });
    }
    const queued: VehicleLogBackfillLastRun = {
      comp_id: account.comp_id,
      read_date: parsedDate.readDate,
      vehicle_no: parsedNo.vehicleNo,
      requested_at: requestedAt.toISOString(),
      started_at: null,
      finished_at: null,
      vehicle_cd: null,
      vehicle_name: null,
      points: null,
      sent: 0,
    };
    await this.ctx.storage.put(VEHICLE_LOG_BACKFILL_LAST_RUN_KEY, queued);
    this.ctx.waitUntil(
      this.enqueueScrape(() => this.runVehicleLogBackfillJob(account, queued, rpc)).catch((err) => {
        console.error(
          JSON.stringify({
            vehicle_log_backfill: "unexpected_error",
            comp_id: account.comp_id,
            error: describeUnknownError(err),
          }),
        );
      }),
    );
    return Response.json({ queued: true }, { status: 202 });
  }

  /** 1 台の 1 日分の取り直しの本体 (`scrapeQueue` の直列化の中でだけ呼ばれる)。
   * 履歴 (`recordCronScrapeHistory`)・通知は書かない (`vehicle-log-backfill.ts` の module doc)。 */
  private async runVehicleLogBackfillJob(
    account: DtakoAccountRaw,
    queued: VehicleLogBackfillLastRun,
    rpc: AlcTenantDataForwarder,
  ): Promise<void> {
    const running: VehicleLogBackfillLastRun = { ...queued, started_at: new Date().toISOString() };
    await this.ctx.storage.put(VEHICLE_LOG_BACKFILL_LAST_RUN_KEY, running);
    const jobState = this.makeTheearthLoginJobState();
    const result = await runVehicleLogBackfill(
      {
        listVehicles: () =>
          this.withTheearthLoginSession(account, jobState, (jar) =>
            getVehicleStatesRaw(jar, VEHICLE_STATE_ALL_BRANCHES),
          ),
        fetchTrack: (vehicleCd, day) =>
          this.withTheearthLoginSession(account, jobState, (jar) => getVehicleLogTrackRaw(jar, vehicleCd, day, day)),
        rpc,
        // ★ tenant は `DTAKO_ACCOUNTS` の値 (theearth の応答・呼び出しの body から作らない)。
        tenantId: account.tenant_id,
      },
      queued.read_date,
      queued.vehicle_no,
    );
    const record: VehicleLogBackfillLastRun = { ...running, finished_at: new Date().toISOString(), ...result };
    await this.ctx.storage.put(VEHICLE_LOG_BACKFILL_LAST_RUN_KEY, record);
    const line = JSON.stringify({
      vehicle_log_backfill: record.error === undefined ? "done" : "failed",
      comp_id: record.comp_id,
      read_date: record.read_date,
      vehicle_cd: record.vehicle_cd,
      points: record.points,
      sent: record.sent,
      error: record.error,
      theearth_logins: jobState.logins.length,
    });
    if (record.error === undefined) console.log(line);
    else console.error(line);
  }

  /** POST /cron/etc — body {user_id}。credential は DO 自身が ETC_ACCOUNTS
   * から解決する (cron dispatch 側に password を運ばせない)。取得した CSV は
   * R2 (DTAKO_R2) に保存する。 */
  private async handleCronEtc(request: Request): Promise<Response> {
    let body: { user_id?: unknown; card_register?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const userId = typeof body.user_id === "string" ? body.user_id : "";
    if (!userId) {
      return Response.json({ error: "user_id が必要です" }, { status: 400 });
    }

    const account = await this.resolveEtcAccount(userId);
    if (!account) {
      return Response.json(
        { error: `user_id=${userId} が ETC_ACCOUNTS に見つかりません` },
        { status: 500 },
      );
    }
    if (!this.env.DTAKO_R2) {
      return Response.json(
        { error: "DTAKO_R2 binding が未設定のため ETC CSV を保存できません" },
        { status: 500 },
      );
    }

    this.ctx.waitUntil(this.enqueueScrape(() => this.runCronEtcScrape(account)));
    // ETC カード追加登録 (Refs #1287)。cron が 21 時 (UTC) の tick に全アカウントの DO へ印を
    // 付けてくる (`dispatchEtcAccounts`)。**CSV 取得の後に同じキューで直列に**、担当かどうかを
    // 決めてから回す — 種別は直前の CSV 取得のログインで記録済み (ログインを増やさない)、
    // 同じ etc-meisai.jp アカウントへ同時にログインしない。
    const cardRegister = body.card_register === "1";
    if (cardRegister) {
      this.ctx.waitUntil(
        this.enqueueScrape(() => this.runCronEtcCardRegisterIfAssigned(account)).catch((err) => {
          console.error(JSON.stringify({ cron: "etc-card-register", status: "error", error: describeUnknownError(err) }));
        }),
      );
    }
    return Response.json({ accepted: true, user_id: userId, card_register: cardRegister }, { status: 202 });
  }

  /** POST /internal/etc-card-register — body {id, user_id}。手動の「今すぐ登録」(index.ts の
   * `POST /etc-card/register` が担当アカウント (`pickCardRegisterAccount`) の `etc-{user_id}` DO へ
   * 転送する)。cron と同じキュー (`enqueueScrape`) に載せ、結果を待って返す。 */
  private async handleInternalEtcCardRegister(request: Request): Promise<Response> {
    let body: { id?: unknown; user_id?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const id = body.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      return Response.json({ error: "id (正の整数) が必要です" }, { status: 400 });
    }
    if (resolveCardRegisterMode(this.env.ETC_CARD_REGISTER_MODE) === "off") {
      return Response.json({ error: CARD_REGISTER_OFF_MESSAGE }, { status: 503 });
    }
    const account = typeof body.user_id === "string" ? await this.resolveEtcAccount(body.user_id) : null;
    if (!account) {
      return Response.json({ error: "user_id が ETC_ACCOUNTS に見つかりません" }, { status: 503 });
    }
    try {
      const report = await this.enqueueScrape(() => this.runEtcCardRegister(account, { kind: "one", id }));
      if (report.notFound) {
        return Response.json({ error: "対象の行がありません (id 違い、または登録できる状態でない)" }, { status: 404 });
      }
      if (report.conflict) {
        return Response.json({ error: "走行日が未確認 (次の zip 登録で確認される)" }, { status: 409 });
      }
      // カード番号は末尾 5 桁まで (メールと同じ)
      return Response.json({
        results: report.results.map((r) => ({ ...r, cardNumber: r.cardNumber ? `*${r.cardNumber.slice(-5)}` : null })),
      });
    } catch (err) {
      return Response.json({ error: describeUnknownError(err) }, { status: 500 });
    }
  }

  /**
   * POST /internal/etc-card-rescan — body {id, comp_id}。ETC カード 1 行の走行日を、この会社
   * (`scraper-comp-{comp_id}`) の theearth から運行 1 件ぶんの zip を取り直して探す (Refs #1287)。
   * 1 件の zip でも stage 2 が長く、最大 20 運行取るので **202 で受け、dtako の取り込みと同じ storage の
   * キュー (`scrape-queue`) に積んで `alarm()` で回す** (同じ会社の theearth へ同時にログインしない)。
   * **メモリ上の `waitUntil` に載せていた間は、DO の evict で完走も例外も記録されないまま消えていた**
   * (2026-11-27 本番。tail に 20 分以上 0 行)。受けた時点で行の `last_error` に「探し直し中」を書き、
   * 結果 (見つけた / 見つからなかった件数 / 失敗 / 再起動で中断) も同じ欄に書く (`rescanNoteText`)。
   * メールは送らない。
   */
  private async handleInternalEtcCardRescan(request: Request): Promise<Response> {
    let body: { id?: unknown; comp_id?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const id = body.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      return Response.json({ error: "id (正の整数) が必要です" }, { status: 400 });
    }
    if (resolveCardRegisterMode(this.env.ETC_CARD_REGISTER_MODE) === "off") {
      return Response.json({ error: CARD_REGISTER_OFF_MESSAGE }, { status: 503 });
    }
    if (!this.env.DTAKO_DB) {
      return Response.json({ error: "DTAKO_DB が未設定です" }, { status: 503 });
    }
    const account = typeof body.comp_id === "string" ? await this.resolveAccount(body.comp_id) : null;
    if (!account) {
      return Response.json({ error: "comp_id が DTAKO_ACCOUNTS に見つかりません" }, { status: 503 });
    }
    // 「探し直し中」は積む前に書く — alarm は積んだ直後に起きうるので、後に書くと結果を上書きしかねない。
    const acceptedAt = new Date();
    await this.noteEtcCardRescan(id, { kind: "queued", acceptedAt });
    await pushScrapeQueueItem(this.ctx.storage, {
      kind: "etc_card_rescan",
      jobKey: etcCardRescanJobKey(id),
      compId: account.comp_id,
      rescanId: id,
      acceptedAt: acceptedAt.toISOString(),
    });
    console.log(JSON.stringify({ cron: "etc-card-rescan", comp_id: account.comp_id, id, status: "queued" }));
    return Response.json({ accepted: true, id, comp_id: account.comp_id }, { status: 202 });
  }

  /** 探し直しの状態・結果を D1 の行に書く。**観測のための書き込みなので、失敗しても止めない** (ログだけ)。 */
  private async noteEtcCardRescan(id: number, outcome: RescanOutcome): Promise<void> {
    const now = new Date();
    const text = rescanNoteText(outcome, now);
    if (text === null) return;
    try {
      await writeRescanNote(this.env.DTAKO_DB as unknown as CardRegisterDb, id, text, now);
    } catch (err) {
      console.error(
        JSON.stringify({ cron: "etc-card-rescan", id, status: "note_failed", error: describeUnknownError(err) }),
      );
    }
  }

  /** `scrape-queue` から pop した探し直し 1 件 (`alarm()` から)。account は drain 時に引き直す。 */
  private async runQueuedEtcCardRescan(item: QueuedEtcCardRescanItem): Promise<void> {
    const logBase = { cron: "etc-card-rescan", comp_id: item.compId, id: item.rescanId };
    const account = await this.resolveAccount(item.compId);
    if (!account || !this.env.DTAKO_DB) {
      const error = new Error(!account ? `comp_id=${item.compId} が DTAKO_ACCOUNTS に見つかりません` : "DTAKO_DB が未設定です");
      console.error(JSON.stringify({ ...logBase, status: "error", error: describeUnknownError(error) }));
      if (this.env.DTAKO_DB) await this.noteEtcCardRescan(item.rescanId, { kind: "error", error });
      return;
    }
    try {
      await this.enqueueScrape(() => this.runEtcCardRescan(account, item));
    } catch (err) {
      console.error(JSON.stringify({ ...logBase, status: "error", error: describeUnknownError(err) }));
      await this.noteEtcCardRescan(item.rescanId, { kind: "error", error: err });
    }
  }

  /**
   * 「走行日を探し直す」1 行ぶん (Refs #1287)。**`enqueueScrape` の中から呼ぶこと。**
   * 判定と D1 の書き方は `etc-card-register-run.ts` の `rescanRunsForRow`。ここは配線だけ:
   * 運行の一覧は alc の内部用の口 (GET だけ)、zip は `/cron/dtako/operation-zip` と同じ
   * `downloadOperationCsvZip` (ログインは job で 1 回にまとめる)。**alc へは上げない**
   * (upload は has_kudgivt をリセットする)。
   */
  private async runEtcCardRescan(account: DtakoAccountRaw, item: QueuedEtcCardRescanItem): Promise<void> {
    const id = item.rescanId;
    const startedAt = Date.now();
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) throw new Error("INTERNAL_SHARED_SECRET が未設定です");
    const authWorker = this.env.AUTH_WORKER;
    const jobState = this.makeTheearthLoginJobState();
    const report = await rescanRunsForRow(
      {
        db: this.env.DTAKO_DB as unknown as CardRegisterDb,
        now: new Date(),
        alcGet: (tenantId, path) =>
          getViaAlcInternalProxy({ path, sharedSecret, tenantId }, authWorker.fetch.bind(authWorker)),
        fetchTollCsv: async (op) => {
          const zip = await this.withTheearthLoginSession(account, jobState, (jar) =>
            downloadOperationCsvZip(jar, { opeNo: op.opeNo22, startOpe: op.startOpe }),
          );
          const csv = await readZipFile(zip, "KUDGSIR.csv");
          return csv ? decodeCsvBytes(csv) : null;
        },
      },
      account.tenant_id,
      id,
      { progress: item.progress, shouldPause: () => Date.now() - startedAt >= RESCAN_ALARM_BUDGET_MS },
    );
    const logBase = { cron: "etc-card-rescan", comp_id: account.comp_id, id };
    await this.noteEtcCardRescan(id, { kind: "report", report });
    if (report.kind === "paused") {
      // alarm 1 回の時間を使い切る前に、ここまでの途中経過ごと積み直す (次の alarm で続きから)。
      await pushScrapeQueueItem(this.ctx.storage, { ...item, progress: report.progress });
      console.log(
        JSON.stringify({ ...logBase, status: "paused", next: report.progress.next, of: report.progress.unkoNos.length }),
      );
      return;
    }
    if (report.kind === "not_found") {
      console.log(JSON.stringify({ ...logBase, status: "not_found" }));
      return;
    }
    console.log(
      JSON.stringify({
        ...logBase,
        status: "done",
        card: maskCardNumber(report.cardNumber),
        range: `${report.from}..${report.to}`,
        operations: report.operations,
        fetched: report.fetched,
        skipped: report.skipped,
        failed: report.failed,
        ...(report.firstError !== null ? { first_error: report.firstError.slice(0, 200) } : {}),
        truncated: report.truncated,
        kind: report.result?.kind ?? "none",
        run_date: report.result?.runDate ?? null,
        theearth_logins: jobState.logins.length,
      }),
    );
  }

  /**
   * cron の 21 時 (UTC) の tick の登録段 (Refs #1287)。**`enqueueScrape` の中から、CSV 取得の後に呼ぶ。**
   * この DO のアカウントが担当 (`ETC_ACCOUNTS` の並び順で最初の法人) のときだけ登録を回す。
   * 自分の種別は直前の CSV 取得で storage に記録済み。個人なら他の DO は読まずに終わる。
   * 前のアカウントの種別が未記録なら回さない (翌日の tick で決まる)。
   */
  private async runCronEtcCardRegisterIfAssigned(account: EtcAccountEntry): Promise<void> {
    if (resolveCardRegisterMode(this.env.ETC_CARD_REGISTER_MODE) === "off") {
      console.log(JSON.stringify({ cron: "etc-card-register", status: "skipped", reason: "ETC_CARD_REGISTER_MODE=off" }));
      return;
    }
    const ownRecord = await this.readOwnEtcAccountRecord();
    const own = ownRecord.account_type;
    const userIds = (own === "corporate" ? await this.resolveEtcAccounts() : []).map((a) => a.user_id);
    // 診断ログ用にも使う読み値 (user_id は末尾 4 文字だけ)
    const checked = await readEtcAccountStates(userIds, async (userId) =>
      userId === account.user_id ? ownRecord : fetchEtcAccountRecord(this.env.RELAY, userId),
    );
    const pick = await pickFromStates(userIds, checked);
    if (pick.kind !== "found" || pick.userId !== account.user_id) {
      console.log(
        JSON.stringify({
          cron: "etc-card-register",
          status: "skipped",
          user_id: account.user_id,
          own_type: own,
          pick,
          checked,
        }),
      );
      return;
    }
    await this.runEtcCardRegister(account, { kind: "cron" });
  }

  /** この DO が ETC cron のログインで記録した種別・ログイン後パス・機能コード・最後の取得 (未記録は `null`)。 */
  private async readOwnEtcAccountRecord(): Promise<EtcAccountRecord> {
    const s = this.ctx.storage;
    return parseEtcAccountRecord({
      account_type: await s.get(ETC_ACCOUNT_TYPE_STORAGE_KEY),
      login_path: await s.get(ETC_LOGIN_PATH_STORAGE_KEY),
      menu_funccodes: await s.get(ETC_MENU_FUNCCODES_STORAGE_KEY),
      last_scrape: await s.get(ETC_LAST_SCRAPE_STORAGE_KEY),
    });
  }

  /**
   * ETC カード追加登録の登録段を 1 回回す (Refs #1287)。**`enqueueScrape` の中から呼ぶこと。**
   * 対象は確認段 (`confirmEtcRunsFromZip`) が `run_date` を書いた行。判定と D1 の書き方は
   * `etc-card-register-run.ts`。ここは配線だけ: etc-meisai.jp へのログインは要るときに 1 回、
   * 結果は取り込み失敗と同じ宛先へメール。
   */
  private async runEtcCardRegister(
    account: EtcAccountEntry,
    target: CardRegisterTarget,
  ): Promise<CardRegisterReport> {
    const db = this.env.DTAKO_DB;
    const bucket = this.env.DTAKO_R2;
    if (!db || !bucket) {
      throw new Error("DTAKO_DB / DTAKO_R2 のどちらかが未設定のため ETC カード登録を回せません");
    }
    const now = new Date();
    const mode = resolveCardRegisterMode(this.env.ETC_CARD_REGISTER_MODE);
    // 呼び出し側 (cron の登録段・手動口) が off を先に弾く。ここに来たら配線の誤り
    if (mode === "off") throw new Error("ETC_CARD_REGISTER_MODE=off のため ETC カード登録を回せません");
    const jar = createCookieJar();
    let session: EtcSession | null = null;

    const report = await runCardRegistrations(
      {
        db: db as unknown as CardRegisterDb,
        now,
        mode,
        r2Prefix: this.env.ETC_R2_PREFIX || "etc",
        register: async (fields) => {
          session ??= await etcLogin(jar, { userId: account.user_id, password: account.password });
          return registerEtcCard(jar, session, fields, mode);
        },
        putHtml: async (key, html) => {
          await bucket.put(key, html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
        },
      },
      target,
    );

    const logBase = { cron: "etc-card-register", target: target.kind, mode };
    console.log(
      JSON.stringify({
        ...logBase,
        results: report.results.map((r) => ({ id: r.id, kind: r.kind, run_date: r.runDate ?? null })),
      }),
    );
    const mail = buildCardRegisterEmail(report.results, mode, now);
    if (mail) {
      await sendScrapeAlertEmail(scrapeAlertEmailDeps(this.env), mail.subject, mail.body, logBase);
    }
    return report;
  }

  private async resolveEtcAccount(userId: string): Promise<EtcAccountEntry | null> {
    return (await this.resolveEtcAccounts()).find((a) => a.user_id === userId) ?? null;
  }

  /** `ETC_ACCOUNTS` を並び順のまま返す。未設定・壊れているときは空 (ログに出す)。 */
  private async resolveEtcAccounts(): Promise<EtcAccountEntry[]> {
    const raw = await resolveSecret(this.env.ETC_ACCOUNTS);
    if (!raw) return [];
    try {
      return parseEtcAccounts(raw);
    } catch (err) {
      console.error("DtakoScraperRelayDO: ETC_ACCOUNTS parse error:", describeUnknownError(err));
      return [];
    }
  }

  /**
   * ETC カード追加登録の**確認段** (Refs #1287)。dtako の cron が alc へ zip を登録した**後**に、
   * 手元の zip の `KUDGSIR.csv` から `waiting_run` の行の走行日を確かめて `run_date` を書く
   * (`confirmRunsFromTollCsv`)。対象は zip のアカウントの tenant の行だけ。
   *
   * **ここで何が起きても取り込み (upload) の結果は変えない** — 例外は全部ここで受け、
   * ログとメールに出すだけ。KUDGSIR.csv が無い日 (料金所を通っていない) はログ 1 行で終わる。
   */
  /**
   * ETC カード追加登録の確認段 (Refs #1287)。zip の `KUDGSIR.csv` で走行待ちのカードの走行日を確かめ、
   * **結果を `scrape-job:{jobKey}` に重ね ([`recordEtcConfirm`]、`state` は動かさない)、動いた回は
   * 成功でも何も無い日でも毎回メールする** (止めている環境 = staging・preview・D1 無しはメールしない)。
   * 例外を外へ出さない — 取り込みの結果を道連れにしない。呼び手は日次 cron (取り込み直後) と
   * 再実行の口 (`/cron/dtako/etc-confirm`)。戻り値は記録に重ねた patch。
   */
  private async confirmEtcRunsFromZip(
    account: DtakoAccountEntry,
    zip: ArrayBuffer,
    range: { startDate: string; endDate: string },
    jobKey: string,
  ): Promise<ScrapeJobEtcConfirmPatch> {
    const logBase = { cron: "etc-card-confirm", comp_id: account.comp_id, reading_date: range.startDate };
    // staging / preview (D1 を本番と共有) は確認段も止める — 本番の行に run_date を書かない。
    // D1 の binding が無い環境 (登録簿が無い) は機能ごと無い扱い
    const reason =
      resolveCardRegisterMode(this.env.ETC_CARD_REGISTER_MODE) === "off"
        ? "ETC_CARD_REGISTER_MODE=off"
        : !this.env.DTAKO_DB
          ? "DTAKO_DB 未設定"
          : null;
    if (reason !== null) {
      console.log(JSON.stringify({ ...logBase, status: "skipped", reason }));
      const patch: ScrapeJobEtcConfirmPatch = { etc_confirm_state: "skipped", etc_confirm_detail: reason };
      await recordEtcConfirm(this.ctx.storage, jobKey, patch);
      return patch;
    }
    const db = this.env.DTAKO_DB!;
    let outcome: RunConfirmOutcome;
    try {
      const csv = await readZipFile(zip, "KUDGSIR.csv");
      if (!csv) {
        console.log(JSON.stringify({ ...logBase, status: "no_kudgsir" }));
        outcome = { state: "no_kudgsir" };
      } else {
        const report = await confirmRunsFromTollCsv(
          { db: db as unknown as CardRegisterDb, now: new Date() },
          account.tenant_id,
          decodeCsvBytes(csv),
        );
        console.log(
          JSON.stringify({
            ...logBase,
            status: "confirmed",
            non_etc_rows: report.nonEtcRows,
            results: report.results.map((r) => ({ id: r.id, kind: r.kind, run_date: r.runDate ?? null })),
          }),
        );
        outcome = { state: "confirmed", results: report.results, nonEtcRows: report.nonEtcRows };
      }
    } catch (err) {
      const error = describeUnknownError(err);
      console.error(JSON.stringify({ ...logBase, status: "error", error }));
      outcome = { state: "failed", error };
    }
    const patch: ScrapeJobEtcConfirmPatch =
      outcome.state === "confirmed"
        ? {
            etc_confirm_state: "confirmed",
            etc_confirm_counts: countRunConfirmKinds(outcome.results),
            etc_confirm_non_etc_rows: outcome.nonEtcRows,
          }
        : outcome.state === "failed"
          ? { etc_confirm_state: "failed", etc_confirm_detail: outcome.error }
          : { etc_confirm_state: "no_kudgsir" };
    await recordEtcConfirm(this.ctx.storage, jobKey, patch);
    const mail = buildRunConfirmEmail(outcome, range.startDate);
    await sendScrapeAlertEmail(scrapeAlertEmailDeps(this.env), mail.subject, mail.body, logBase);
    return patch;
  }

  /** ETC スクレイプ本体 (login → 検索 → CSV) + R2 保存。cron (無人実行、waitUntil +
   * console.log のみ) と手動 WS トリガー (`/ws/scraper?kind=etc`、進捗を browser に
   * 中継しつつ同じ結果を返す) の両方から共有する。出口 (成功・0 件・エラー) はどれもここを通るので、
   * 最後の取得の時刻と成否 (`etc_last_scrape`) は 1 か所で置く (エラー本文は置かない。Refs #1287)。 */
  private async performEtcScrape(
    account: EtcAccountEntry,
    onStep: (step: string, message?: string) => void,
    now: Date = new Date(),
  ): Promise<EtcScrapeOutcome> {
    const outcome = await this.performEtcScrapeBody(account, onStep, now);
    await this.ctx.storage.put(ETC_LAST_SCRAPE_STORAGE_KEY, { at: new Date().toISOString(), status: outcome.status });
    return outcome;
  }

  private async performEtcScrapeBody(
    account: EtcAccountEntry,
    onStep: (step: string, message?: string) => void,
    now: Date,
  ): Promise<EtcScrapeOutcome> {
    const bucket = this.env.DTAKO_R2!;
    const prefix = this.env.ETC_R2_PREFIX || "etc";
    try {
      const result = await scrapeEtcCsv(
        { userId: account.user_id, password: account.password },
        onStep,
        undefined,
        undefined,
        now,
      );
      // 種別を記録する (ETC カード追加登録の担当判定、Refs #1287)。ログインは CSV 取得の 1 回だけ
      await this.ctx.storage.put(ETC_ACCOUNT_TYPE_STORAGE_KEY, result.accountType);
      await this.ctx.storage.put(ETC_LOGIN_PATH_STORAGE_KEY, result.loginPath);
      await this.ctx.storage.put(ETC_MENU_FUNCCODES_STORAGE_KEY, result.menuFuncCodes);
      console.log(
        JSON.stringify({
          etc_scrape: "account_type_stored",
          user_tail: maskUserId(account.user_id),
          outcome: "success",
          stored: result.accountType,
          login_path: result.loginPath,
          menu_funccodes: result.menuFuncCodes,
        }),
      );
      const key = etcCsvKey(prefix, account.user_id, now);
      await bucket.put(key, result.bytes, {
        httpMetadata: { contentType: "text/csv; charset=shift_jis" },
        customMetadata: { filename: result.filename, account_type: result.accountType },
      });
      return {
        status: "success",
        message: `CSV 取得成功 (${result.bytes.byteLength} bytes, ${result.filename})`,
        key,
        csvBytes: result.bytes.byteLength,
        filename: result.filename,
      };
    } catch (err) {
      if (err instanceof EtcMeisaiNoUsageError) {
        // 明細 0 件は正常系 (VPS 版の NoUsageData skip と同じ扱い)。ログインはできたので種別は記録する
        if (err.accountType) {
          await this.ctx.storage.put(ETC_ACCOUNT_TYPE_STORAGE_KEY, err.accountType);
          await this.ctx.storage.put(ETC_LOGIN_PATH_STORAGE_KEY, err.loginPath);
          await this.ctx.storage.put(ETC_MENU_FUNCCODES_STORAGE_KEY, err.menuFuncCodes);
          console.log(
            JSON.stringify({
              etc_scrape: "account_type_stored",
              user_tail: maskUserId(account.user_id),
              outcome: "no_usage",
              stored: err.accountType,
              login_path: err.loginPath,
              menu_funccodes: err.menuFuncCodes,
            }),
          );
        }
        return { status: "skipped", message: err.message };
      }
      // CSV でない応答は原因調査用に R2 の errors/ 配下へ保存する (「黙って200」対策の
      // 診断経路。ページ仕様変更 / ログイン失敗の中身をあとから確認できる)
      if (err instanceof EtcMeisaiNotCsvError) {
        const errorKey = `${prefix}-errors/${account.user_id}/${Date.now()}.bin`;
        try {
          await bucket.put(errorKey, err.responseBytes, {
            httpMetadata: { contentType: err.contentType || "application/octet-stream" },
          });
          return { status: "error", message: err.message, key: errorKey };
        } catch {
          // 保存失敗は下の共通 return に落とす
        }
      }
      const message =
        err instanceof EtcMeisaiClientError ? err.message : describeUnknownError(err);
      return { status: "error", message };
    }
  }

  private async runCronEtcScrape(account: EtcAccountEntry): Promise<void> {
    const logBase = { cron: "etc", user_id: account.user_id };
    const outcome = await this.performEtcScrape(account, (step) =>
      console.log(JSON.stringify({ ...logBase, step })),
    );
    const line = JSON.stringify({ ...logBase, ...outcome });
    if (outcome.status === "error") console.error(line);
    else console.log(line);
  }

  /** POST /ws/scraper?kind=etc&user_id=... — 認証 (introspect) 済みの WS 経由で
   * ETC アカウント単位の手動スクレイプを行う (管理タブ用、Refs #134)。DO は
   * `etc-{user_id}` で idFromName されるため、cron の無人実行と手動トリガーが
   * 同一アカウントに重なっても enqueueScrape の直列化キューで捌かれる。 */
  private async handleEtcScrapeWs(url: URL): Promise<Response> {
    const userId = url.searchParams.get("user_id");
    if (!userId) {
      return new Response("Bad Request: user_id が必須です", { status: 400 });
    }
    const now = resolveScrapeMonthAnchor(parseScrapeMonthParam(url), new Date());

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    this.ctx.waitUntil(
      this.enqueueScrape(() => this.executeEtcScrape(server, userId, now)).catch((err) => {
        console.error("DtakoScraperRelayDO handleEtcScrapeWs unexpected error:", err);
        this.sendSafely(server, { event: "error", user_id: userId, message: "予期しないエラーが発生しました" });
        this.closeSafely(server, 1011, "unexpected error");
      }),
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  private async executeEtcScrape(server: WebSocket, userId: string, now: Date): Promise<void> {
    const account = await this.resolveEtcAccount(userId);
    if (!account) {
      this.sendSafely(server, {
        event: "error",
        user_id: userId,
        message: `user_id=${userId} が ETC_ACCOUNTS に見つかりません`,
      });
      this.closeSafely(server, 1011, "account not found");
      return;
    }
    if (!this.env.DTAKO_R2) {
      this.sendSafely(server, {
        event: "error",
        user_id: userId,
        message: "DTAKO_R2 binding が未設定のため ETC CSV を保存できません",
      });
      this.closeSafely(server, 1011, "r2 not configured");
      return;
    }

    const outcome = await this.performEtcScrape(
      account,
      (step, message) => {
        this.sendSafely(server, { event: "progress", user_id: userId, step, message });
      },
      now,
    );

    const status = outcome.status === "error" ? "error" : "success";
    this.sendSafely(server, {
      event: "result",
      user_id: userId,
      step: "done",
      status,
      message: outcome.message,
      key: outcome.key,
    });
    this.sendSafely(server, { event: "done" });
    this.closeSafely(server, status === "error" ? 1011 : 1000, "done");
  }

  /** POST /ws/scraper?kind=etc-all — ETC_ACCOUNTS 登録済みの全アカウントを
   * user_id 入力無しで一括実行する (管理タブ用、Refs #134)。account ごとに
   * `etc-{user_id}` DO へ内部 fetch で処理を委譲するため、既存のアカウント単位
   * 直列化 (enqueueScrape) はそのまま保たれつつ、アカウント間は Promise.all で
   * 並列に実行される。 */
  private async handleEtcScrapeAllWs(url: URL): Promise<Response> {
    const now = resolveScrapeMonthAnchor(parseScrapeMonthParam(url), new Date());
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    this.ctx.waitUntil(
      this.executeEtcScrapeAll(server, now).catch((err) => {
        console.error("DtakoScraperRelayDO handleEtcScrapeAllWs unexpected error:", err);
        this.sendSafely(server, { event: "error", message: "予期しないエラーが発生しました" });
        this.closeSafely(server, 1011, "unexpected error");
      }),
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  private async executeEtcScrapeAll(server: WebSocket, now: Date): Promise<void> {
    const raw = await resolveSecret(this.env.ETC_ACCOUNTS);
    if (!raw) {
      this.sendSafely(server, { event: "error", message: "ETC_ACCOUNTS が未設定です" });
      this.closeSafely(server, 1011, "no accounts configured");
      return;
    }
    let accounts: EtcAccountEntry[];
    try {
      accounts = parseEtcAccounts(raw);
    } catch (err) {
      const message = err instanceof CronConfigError ? err.message : describeUnknownError(err);
      this.sendSafely(server, { event: "error", message });
      this.closeSafely(server, 1011, "invalid accounts config");
      return;
    }
    if (accounts.length === 0) {
      this.sendSafely(server, { event: "error", message: "ETC_ACCOUNTS が空です" });
      this.closeSafely(server, 1011, "no accounts configured");
      return;
    }

    this.sendSafely(server, {
      event: "progress",
      step: "start",
      message: `${accounts.length}件のアカウントを実行します (対象月: ${formatJstYearMonth(now)})`,
    });

    let hadError = false;
    await Promise.all(
      accounts.map(async (account) => {
        try {
          const stub = this.env.RELAY.get(this.env.RELAY.idFromName(`etc-${account.user_id}`));
          const res = await stub.fetch("https://relay.internal/internal/etc-scrape", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ user_id: account.user_id, now: now.toISOString() }),
          });
          const outcome = (await res.json()) as EtcScrapeOutcome;
          for (const p of outcome.progressLog ?? []) {
            this.sendSafely(server, {
              event: "progress",
              user_id: account.user_id,
              step: p.step,
              message: p.message,
            });
          }
          if (outcome.status === "error") hadError = true;
          this.sendSafely(server, {
            event: "result",
            user_id: account.user_id,
            step: "done",
            status: outcome.status === "error" ? "error" : "success",
            message: outcome.message,
            key: outcome.key,
          });
        } catch (err) {
          hadError = true;
          this.sendSafely(server, {
            event: "result",
            user_id: account.user_id,
            step: "done",
            status: "error",
            message: describeUnknownError(err),
          });
        }
      }),
    );

    this.sendSafely(server, { event: "done" });
    this.closeSafely(server, hadError ? 1011 : 1000, "done");
  }

  /** POST /internal/etc-scrape — kind=etc-all のディスパッチャ (`executeEtcScrapeAll`)
   * が各アカウント固有の DO (`etc-{user_id}`) に対して叩く、同期スクレイプ endpoint。
   * `/cron/etc` (202 accepted + waitUntil) とは異なり、結果 JSON を待って返す。 */
  private async handleInternalEtcScrape(request: Request): Promise<Response> {
    let body: { user_id?: unknown; now?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ status: "error", message: "JSON body が必要です" }, { status: 400 });
    }
    const userId = typeof body.user_id === "string" ? body.user_id : "";
    if (!userId) {
      return Response.json({ status: "error", message: "user_id が必要です" }, { status: 400 });
    }
    // `executeEtcScrapeAll` (kind=etc-all ディスパッチャ) が「今月/先月」選択を
    // 解決済みの Date を渡してくる。パース不能 (壊れた ISO 文字列等) なら
    // fail-safe で現在時刻に落とす。
    const parsedNow = typeof body.now === "string" ? new Date(body.now) : null;
    const now = parsedNow && !Number.isNaN(parsedNow.getTime()) ? parsedNow : new Date();

    const account = await this.resolveEtcAccount(userId);
    if (!account) {
      return Response.json({
        status: "error",
        message: `user_id=${userId} が ETC_ACCOUNTS に見つかりません`,
      });
    }
    if (!this.env.DTAKO_R2) {
      return Response.json({
        status: "error",
        message: "DTAKO_R2 binding が未設定のため ETC CSV を保存できません",
      });
    }

    const progressLog: { step: string; message?: string }[] = [];
    const outcome = await this.enqueueScrape(() =>
      this.performEtcScrape(
        account,
        (step, message) => {
          progressLog.push({ step, message });
        },
        now,
      ),
    );
    return Response.json({ ...outcome, progressLog });
  }

  private async executeScrape(
    server: WebSocket,
    params: { compId: string; startDate: string; endDate: string },
  ): Promise<void> {
    const account = await this.resolveAccount(params.compId);
    if (!account) {
      this.sendSafely(server, {
        event: "error",
        comp_id: params.compId,
        message: `comp_id=${params.compId} が DTAKO_ACCOUNTS に見つかりません`,
      });
      this.closeSafely(server, 1011, "account not found");
      return;
    }

    // 段階別 (login/csv_get/stage1/stage2) の所要 ms (Refs #205-52)。cron/MCP 経路
    // (runCronDtakoScrape) と同じ計測を通す — ブラウザ経路だけ観測が薄いと、
    // 「経路が違うから」という誤診の温床になる。
    const timer = new PhaseTimer();
    try {
      const zip = await scrapeViaHttp(
        {
          compId: account.comp_id,
          userName: account.user_name,
          userPass: account.user_pass,
          startDate: params.startDate,
          endDate: params.endDate,
        },
        (step, message) => {
          this.sendSafely(server, { event: "progress", comp_id: params.compId, step, message });
        },
        undefined,
        {},
        timer,
      );

      // 手動ダウンロード用に常に保存 (自動アップロードの成否に関わらず、監査/リトライ用に残す)。
      const requestId = crypto.randomUUID();
      await this.ctx.storage.put<StoredZip>(`zip:${requestId}`, {
        compId: params.compId,
        createdAt: Date.now(),
        bytes: zip,
      });
      const currentAlarm = await this.ctx.storage.getAlarm();
      if (currentAlarm === null) {
        await this.ctx.storage.setAlarm(Date.now() + ZIP_TTL_MS);
      }
      const zipUrl = `/scraper-zip/${encodeURIComponent(params.compId)}/${requestId}`;

      // rust-alc-api への自動アップロード。auth-worker `/alc-internal-proxy`
      // (shared-secret 経路、AUTH_WORKER service binding) 経由で account.tenant_id
      // (DTAKO_ACCOUNTS の comp_id -> tenant_id) を明示 X-Tenant-ID として渡す。
      // device pairing 不要、INTERNAL_SHARED_SECRET は introspect と共用。
      const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
      let resultStatus: "success" | "error" = "success";
      let resultMessage: string;
      // 取り込み応答の構造化結果。CSV 分割が失敗していても**取り込み自体は成功**
      // なので resultStatus は success のまま separate に運ぶ (Refs #205-40)。
      // ブラウザ側 (scraper.vue) が split_failed > 0 を見て
      // `POST /api/proxy/api/split-csv/{upload_id}` を自動で叩き直す。
      let uploadOutcome: AlcUploadOutcome | null = null;
      if (sharedSecret) {
        this.sendSafely(server, { event: "progress", comp_id: params.compId, step: "upload" });
        try {
          const uploadBody = await uploadDtakoZipViaAlcInternalProxy(
            { sharedSecret, tenantId: account.tenant_id, filename: "csvdata.zip", zipBytes: zip },
            this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
          );
          uploadOutcome = parseAlcUploadResponse(uploadBody);
          resultMessage = `アップロード完了: ${uploadBody.slice(0, 300)}`;
        } catch (err) {
          resultStatus = "error";
          resultMessage = `zip取得は成功しましたが自動アップロードに失敗しました: ${
            err instanceof Error ? err.message : "unknown error"
          }`;
        }
      } else {
        resultMessage = `${zip.byteLength} bytes (INTERNAL_SHARED_SECRET 未設定のため自動アップロードはスキップ、手動ダウンロードのみ)`;
      }

      // 値が取れたフィールドだけ載せる — 欠落 (旧 alc / アップロード未実施) を 0 に
      // 丸めて送ると、front が「分割は成功した」と誤って表示してしまう。
      const uploadFields: Record<string, unknown> = {};
      if (uploadOutcome) {
        if (uploadOutcome.uploadId) uploadFields.upload_id = uploadOutcome.uploadId;
        if (uploadOutcome.operationsCount !== null) {
          uploadFields.operations_count = uploadOutcome.operationsCount;
        }
        if (uploadOutcome.splitFailed !== null) {
          uploadFields.split_failed = uploadOutcome.splitFailed;
        }
      }

      // 取り込み (アップロード) の結果は上の resultStatus/resultMessage で確定
      // 済み。fold はこの先で何をしようと WS の応答内容を変えない (条件4: 取り込み
      // の挙動を変えない)。**await しない** — WS を待たせず即座に "done" を返し、
      // fold は別の ctx.waitUntil で独立して走らせる (ブラウザの接続を fold の
      // 所要時間 [ページング込みで数分かかりうる] だけ引き延ばさないため)。
      const jobKey = scrapeJobKey(params.startDate, params.endDate);
      //
      // **fold の前に「要再計算」を 1 回流す** (upload が成功したときだけ)。fold と同じ
      // waitUntil の中で直列にするので、WS の応答は待たせない。
      const recalcPending =
        uploadOutcome && sharedSecret
          ? () =>
              this.recalcPendingAfterIngest(account, sharedSecret, {
                scraper_ws: "dtako",
                comp_id: params.compId,
              })
          : async () => null;
      this.ctx.waitUntil(
        // pending が万一 throw しても fold は必ず走らせる (先に `.catch` で受ける)。
        recalcPending()
          .catch(() => {})
          .then(() => this.foldAfterIngest(account, params, jobKey, uploadOutcome))
          .catch(() => {}),
      );

      this.sendSafely(server, {
        event: "result",
        comp_id: params.compId,
        step: "done",
        status: resultStatus,
        message: resultMessage,
        zip_url: zipUrl,
        ...uploadFields,
      });
      this.sendSafely(server, { event: "done" });
      this.closeSafely(server, 1000, "done");
    } catch (err) {
      const message = err instanceof TheearthClientError ? err.message : "スクレイプに失敗しました";
      // WS 越しの browser にはあえて短い message だけ送る。証拠一式 (status/
      // content-type/本文抜粋/経過ms) は console.error (Tail Worker) 側にだけ出す
      // (Refs #205-52) — cron/MCP 経路と同じ診断面に揃える。
      const { message: diagMessage, evidence } = describeScrapeFailure(err);
      console.error(
        JSON.stringify({
          scraper_ws: "dtako",
          comp_id: params.compId,
          status: "error",
          message: diagMessage,
          ...(evidence ? { evidence } : {}),
        }),
      );
      // ZIP でない応答 (HTML エラーページ / ログインページ等) も原因調査用にダウンロード
      // できるよう保存し、download URL を result に載せる (「でもダウンロードさせろ」対応)。
      let zipUrl: string | undefined;
      if (err instanceof TheearthNotZipError) {
        const requestId = crypto.randomUUID();
        const isHtml = err.contentType.includes("html");
        await this.ctx.storage.put<StoredZip>(`zip:${requestId}`, {
          compId: params.compId,
          createdAt: Date.now(),
          bytes: err.responseBytes,
          contentType: err.contentType || "application/octet-stream",
          filename: `theearth-response-${params.compId}.${isHtml ? "html" : "bin"}`,
        });
        const currentAlarm = await this.ctx.storage.getAlarm();
        if (currentAlarm === null) {
          await this.ctx.storage.setAlarm(Date.now() + ZIP_TTL_MS);
        }
        zipUrl = `/scraper-zip/${encodeURIComponent(params.compId)}/${requestId}`;
      }
      this.sendSafely(server, {
        event: "result",
        comp_id: params.compId,
        step: "done",
        status: "error",
        message,
        zip_url: zipUrl,
      });
      this.sendSafely(server, { event: "done" });
      this.closeSafely(server, 1011, "scrape failed");
    } finally {
      const { phases, totalMs } = timer.report();
      console.log(
        JSON.stringify({ scraper_ws: "dtako", comp_id: params.compId, scrape_phase_timing: phases, total_ms: totalMs }),
      );
    }
  }

  /**
   * 無人スクレイプ (日次 cron / `run_dtako_scrape`) の結果を **alc の履歴に載せる**
   * (Refs #931)。行の組み立ては `scrape-history-record.ts`、送信は auth-worker の
   * **RPC entrypoint** 越し (`alc-tenant-rpc.ts` / `scrape-dispatch.ts`、Refs #950)。
   *
   * ## ★ 絶対に throw しない
   *
   * これは**診断のための書き込み**で、取り込み本体の成否とは関係が無い。ここで
   * throw すると `runCronDtakoScrape` の catch に落ち、**取り込みは成功している
   * のに `state: "failed"` で上書きされる** (#205-43 条件3 と同じ事故)。
   * `saveScrapeErrorArtifact` / `recordScrapeJob` と同じ流儀。
   *
   * **ただし黙らない。** 書けなかった理由は全て `console.error` に出す
   * (Tail Worker 経由で Workers Logs に載る)。
   */
  private async recordCronScrapeHistory(
    account: DtakoAccountRaw,
    range: { startDate: string; endDate: string },
    outcome: CronScrapeOutcome,
  ): Promise<void> {
    const base = { scrape_history: "", comp_id: account.comp_id };
    try {
      const { entries, dropped } = buildScrapeHistoryEntries({
        compId: account.comp_id,
        startDate: range.startDate,
        endDate: range.endDate,
        outcome,
      });
      if (dropped > 0) {
        console.error(JSON.stringify({ ...base, scrape_history: "dates_truncated", dropped }));
      }
      if (entries.length === 0) {
        console.error(
          JSON.stringify({
            ...base,
            scrape_history: "no_entries",
            range: `${range.startDate}..${range.endDate}`,
            detail: "読取日が YYYY-MM-DD として読めないため履歴を書きません",
          }),
        );
        return;
      }
      // 履歴は alc の tenant (data) 経路。`alc-internal-proxy` では 403 なので
      // auth-worker の RPC entrypoint を通す (Refs #933 / #950)。**名前付きメソッドは
      // service binding からしか呼べない**ので credential は要らない。
      //
      // **★ binding 未設定は専用のキーで名指しする** (撤去した `no_credential` の
      // 置き換え)。`unexpected_error` に混ぜない — **宣言漏れは「想定外」ではなく
      // 診断可能な設定ミス**で、`wrangler.toml` の 3 か所 (top-level /
      // env.staging / env.preview) は top-level 非継承なので**まさにここで事故る**。
      // 「設定したのに効いていない」を「設定していない」と同じ静かさで扱わない。
      const rpc = this.env.AUTH_WORKER_RPC;
      if (!rpc) {
        console.error(
          JSON.stringify({ ...base, scrape_history: "no_rpc_binding", detail: ALC_TENANT_RPC_MISSING }),
        );
        return;
      }

      // ★ 書き先の tenant は **スクレイプ対象の comp のものではない** (Refs #931)。
      // 読み手が `KINTAI_COMP_ID` 1 社の tenant しか見ないので、そこへ揃える
      // (理由は `resolveHistoryTenantId` の docs)。会社の区別は行の `comp_id` が持つ。
      // **`account.tenant_id` を使う他の経路 (取り込み本体) は触らない。**
      const historyTenantId = resolveHistoryTenantId(
        await this.dtakoAccountsParsed(),
        this.env.KINTAI_COMP_ID,
      );
      if (!historyTenantId) {
        // **「読めなかった」と「書かなかった」を同じ見た目にしない** — 専用の理由で出す。
        // staging は `KINTAI_COMP_ID` を意図的に置いていないので、ここに来るのが正しい。
        console.error(
          JSON.stringify({
            ...base,
            scrape_history: "no_tenant",
            detail:
              "KINTAI_COMP_ID から履歴の書き先 tenant を解決できないため書きません " +
              "(staging は意図的に未設定。本番で出たら dtako_accounts と KINTAI_COMP_ID を確認)",
          }),
        );
        return;
      }

      const report = await recordScrapeHistoryLoud(
        entries,
        (entry) => postScrapeHistory(entry, historyTenantId, rpc),
        (line) => console.error(line),
      );
      console.log(JSON.stringify({ ...base, scrape_history: "saved", ...report }));
    } catch (err) {
      console.error(
        JSON.stringify({
          ...base,
          scrape_history: "unexpected_error",
          error: describeUnknownError(err),
        }),
      );
    }
  }

  /**
   * scrape 経路の comp_id → theearth 認証情報の解決。
   *
   * **参照先は `dtakoAccountsRaw()` に統一する** (= KV `dtako-relay-config` の
   * `dtako_accounts` が正、無ければ binding に fallback)。以前はここだけ
   * `env.DTAKO_ACCOUNTS` binding を直読みしていたため、規範どおり KV に投入して
   * あっても WS 経由の手動リランからは見えず、`comp_id=... が DTAKO_ACCOUNTS に
   * 見つかりません` になっていた (2026-07-30、comp_id 27324455 / 75700192)。
   * cron 経路 (`resolveDtakoAccounts`) と viewer 認可は既に KV を見ていたので、
   * この関数だけが 2026-07-25 の KV 移行から取り残されていた。
   */
  private async resolveAccount(compId: string): Promise<DtakoAccountRaw | null> {
    const raw = await this.dtakoAccountsRaw();
    if (!raw) return null;
    let accounts: DtakoAccountRaw[];
    try {
      accounts = JSON.parse(raw);
    } catch {
      console.error("DtakoScraperRelayDO: DTAKO_ACCOUNTS is not valid JSON");
      return null;
    }
    return accounts.find((a) => a.comp_id === compId) ?? null;
  }

  // -------------------------------------------------------------------------
  // /dvr-api/* — DVR viewer (Refs #90)。credential pass-through 設計:
  // password はログイン 1 リクエストの body にだけ現れ、保存も log 出力もしない。
  // DO storage に残るのは theearth session cookie + ランダム token のみ。
  // -------------------------------------------------------------------------

  private async handleDvrApi(request: Request, url: URL): Promise<Response> {
    const routing = resolveTheearthRouting(request.headers);
    if (!routing) {
      return dvrJsonError(400, "X-Theearth-Comp-Id / X-Theearth-User-B64 ヘッダが不正です");
    }
    // record の read → theearth への実 HTTP コール → write を丸ごとキューで直列化
    // する (Refs #237)。login/logout も同じキューに乗せ、cookie の lost update を防ぐ。
    return this.theearthQueue.enqueue(() => this.dispatchDvrApi(request, url, routing));
  }

  private async dispatchDvrApi(request: Request, url: URL, routing: TheearthRouting): Promise<Response> {
    if (url.pathname === "/dvr-api/login" && request.method === "POST") {
      return this.handleTheearthLogin(request, routing);
    }

    const record = await this.ctx.storage.get<TheearthSessionRecord>(THEEARTH_SESSION_KEY);
    const token = extractBearerToken(request.headers);
    if (!isTheearthSessionValid(record, token, routing, Date.now())) {
      return dvrJsonError(401, "セッションが無効か期限切れです。再ログインしてください");
    }

    if (url.pathname === "/dvr-api/logout" && request.method === "POST") {
      await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/dvr-api/notifications" && request.method === "GET") {
      return this.handleDvrNotifications(record!);
    }
    if (url.pathname === "/dvr-api/masters" && request.method === "GET") {
      return this.handleDvrMasters(record!);
    }
    if (url.pathname === "/dvr-api/search" && request.method === "POST") {
      return this.handleDvrSearch(record!, request);
    }
    if (url.pathname === "/dvr-api/vehicle-states" && request.method === "GET") {
      return this.handleDvrVehicleStates(record!, url);
    }
    if (url.pathname === "/dvr-api/log-track" && request.method === "GET") {
      return this.handleDvrLogTrack(record!, url);
    }
    if (url.pathname === "/dvr-api/transfer" && request.method === "POST") {
      return this.handleDvrTransfer(record!, request);
    }
    if (url.pathname === "/dvr-api/file" && request.method === "GET") {
      return this.handleDvrFile(record!, url);
    }
    return dvrJsonError(404, "Not Found");
  }

  /** POST /dvr-api/login・/daily-report-api/login (共通、Refs #233) — theearth に
   * その場でログインし、成功したら session cookie + token を保存して token を返す。
   * credential はこのメソッドのスコープ外に出さない。 */
  private async handleTheearthLogin(request: Request, routing: TheearthRouting): Promise<Response> {
    let body: { user_pass?: unknown };
    try {
      body = (await request.json()) as { user_pass?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const userPass = typeof body.user_pass === "string" ? body.user_pass : "";
    if (!userPass) {
      return dvrJsonError(400, "user_pass が必要です");
    }

    const jar = createCookieJar();
    let loginResult: LoginResult;
    try {
      loginResult = await login(jar, {
        compId: routing.compId,
        userName: routing.userName,
        userPass,
      });
    } catch (err) {
      // TheearthClientError の message は自前クライアントの説明文 (credential は含まない)。
      console.error("theearth login error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `theearth へのログインに失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(401, message);
    }

    const now = Date.now();
    const record: TheearthSessionRecord = {
      token: generateSessionToken(),
      compId: routing.compId,
      userName: routing.userName,
      cookies: Array.from(jar.cookies.entries()),
      createdAt: now,
      expiresAt: now + THEEARTH_SESSION_TTL_MS,
    };
    await this.ctx.storage.put(THEEARTH_SESSION_KEY, record);
    // フロント (TheearthSessionHeader.vue) がライセンス超過の自動 kick を表示できるよう返す (Refs #169)。
    return Response.json({
      token: record.token,
      expires_at: record.expiresAt,
      kicked: loginResult.kicked,
      ...(loginResult.kickedUserName ? { kicked_user_name: loginResult.kickedUserName } : {}),
    });
  }

  /** GET /dvr-api/notifications — VenusBridge の DVR 動画通知一覧。 */
  private async handleDvrNotifications(record: TheearthSessionRecord): Promise<Response> {
    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const notifications = await getDvrNotifications(jar);
      // theearth 側が cookie を更新した場合に備えて書き戻す (セッション延命)。
      await this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
        ...record,
        cookies: Array.from(jar.cookies.entries()),
      });
      return Response.json({ notifications });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      console.error("DVR notifications error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `DVR 動画通知の取得に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** GET /dvr-api/masters — 映像検索フォーム用の 事業所/車輌/乗務員 マスタ
   * (Request_NetDvrFuncInitValue、Refs #90 実 API 検証済み)。 */
  private async handleDvrMasters(record: TheearthSessionRecord): Promise<Response> {
    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const masters = await getDvrMasters(jar);
      await this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
        ...record,
        cookies: Array.from(jar.cookies.entries()),
      });
      return Response.json(masters);
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      console.error("DVR masters error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `車輌・乗務員マスタの取得に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** POST /dvr-api/search — 映像検索 (Request_DvrDataList)。body は DvrSearchParams。
   * パラメータ不正 (必須条件未達等) は 400、theearth セッション切れは 401。 */
  private async handleDvrSearch(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let params: DvrSearchParams;
    try {
      params = (await request.json()) as DvrSearchParams;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }

    let key: string[];
    try {
      key = buildDvrSearchKey(params);
    } catch (err) {
      if (err instanceof DvrSearchParamError) {
        return dvrJsonError(400, err.message);
      }
      throw err;
    }

    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const rows = await searchDvrData(jar, key);
      await this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
        ...record,
        cookies: Array.from(jar.cookies.entries()),
      });
      return Response.json({ rows });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      console.error("DVR search error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `映像検索に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** venus API 呼び出しの共通ラッパ: cookie 書き戻し + セッション切れ 401 /
   * パラメータ不正 400 / その他 502 のマッピング (新規 GET endpoint 用)。 */
  private async callDvrVenus<T>(
    record: TheearthSessionRecord,
    errorLabel: string,
    fn: (jar: CookieJar) => Promise<T>,
  ): Promise<Response> {
    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const result = await fn(jar);
      await this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
        ...record,
        cookies: Array.from(jar.cookies.entries()),
      });
      return Response.json(result);
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      if (err instanceof DvrSearchParamError) {
        return dvrJsonError(400, err.message);
      }
      console.error(`DVR ${errorLabel} error:`, err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `${errorLabel}に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** GET /dvr-api/vehicle-states?branch=<事業所code> — 車輌現在地一覧
   * (VehicleStateTableForBranchEx、位置情報ページ用)。 */
  private handleDvrVehicleStates(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const branch = url.searchParams.get("branch") ?? "";
    return this.callDvrVenus(record, "車輌現在地の取得", async jar => ({
      vehicles: await getVehicleStates(jar, branch),
    }));
  }

  /** GET /dvr-api/log-track?vehicle=<CD>&start=YYYY/MM/DD&end=YYYY/MM/DD —
   * 車輌 1 台の動態履歴 GPS 軌跡 (VehicleStateTable)。 */
  private handleDvrLogTrack(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const vehicle = url.searchParams.get("vehicle") ?? "";
    const start = url.searchParams.get("start") ?? "";
    const end = url.searchParams.get("end") ?? "";
    return this.callDvrVenus(record, "動態履歴の取得", async jar => ({
      points: await getVehicleLogTrack(jar, vehicle, start, end),
    }));
  }

  /** POST /dvr-api/transfer — 車両 (車載機) に映像ファイルの転送を要求する
   * (「車両から取得」の 1 段目)。転送は非同期なので即 200 を返し、完了は一覧の
   * receiveState 変化で観測する。body は 2 形式:
   * - {serial, filename} — 通知一覧からの単一要求 (Request_DvrFileTransfer_target)
   * - {serials: [], filenames: []} — 映像検索からの一括要求
   *   (Request_DvrFileTransfer_MultiTarget。実ページは車輌絞込検索時の単一行要求にも
   *   MultiTarget を使うため、検索由来はこちらに寄せる) */
  private async handleDvrTransfer(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { serial?: unknown; filename?: unknown; serials?: unknown; filenames?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }

    const isStringArray = (v: unknown): v is string[] =>
      Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x !== "");
    const multi =
      isStringArray(body.serials)
      && isStringArray(body.filenames)
      && body.serials.length === body.filenames.length;
    const serial = typeof body.serial === "string" ? body.serial : "";
    const filename = typeof body.filename === "string" ? body.filename : "";
    if (!multi && (!serial || !filename)) {
      return dvrJsonError(400, "serial / filename (または同数の serials / filenames) が必要です");
    }

    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const result = multi
        ? await requestDvrFileTransferMulti(jar, body.serials as string[], body.filenames as string[])
        : await requestDvrFileTransfer(jar, serial, filename);
      await this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
        ...record,
        cookies: Array.from(jar.cookies.entries()),
      });
      // code<=0 は要求が受理されなかったケース (既に転送中 / 対象外等)。UI で判別できるよう
      // accepted フラグを載せる (エラーにはしない — 状態は通知一覧で再確認する)。
      return Response.json({ accepted: result.code > 0, code: result.code });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      console.error("DVR transfer error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `映像ファイルの転送要求に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** GET /dvr-api/file?serial=&filename= — `.vdf` をマジックバイト検証付きで browser に
   * ストリーム素通しする (数十 MB になり得るため buffer しない)。
   *
   * ダウンロードは 2 段 (Refs #90 実ページ検証済み): Request_DvrFileDownload で
   * サーバー生成の実相対パスを解決 → `/dvrData/{path}` を GET。決定論パスは組み立て
   * られない (実データで 404)。未転送 (receiveState != ready) の場合は
   * Request_DvrFileDownload が code<=0 を返し、requestDvrDownloadPath が「受信してから」
   * を促す TheearthClientError を投げる。 */
  private async handleDvrFile(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const serial = url.searchParams.get("serial");
    const filename = url.searchParams.get("filename");
    if (!serial || !filename) {
      return dvrJsonError(400, "serial / filename が必要です");
    }

    // 10 分おきの DVR cron が R2 に置いた物があれば、theearth に行かずにそれを返す。
    const stored = await this.openStoredDvrFile(record.compId, serial, filename);
    if (stored) {
      return new Response(stored, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${filename}"`,
          "cache-control": "no-store",
          "x-dvr-source": "r2",
        },
      });
    }

    const jar: CookieJar = { cookies: new Map(record.cookies) };
    const startedAt = Date.now();
    try {
      // theearth が応答しないと、この呼び出しが theearthQueue を塞いで後続の /dvr-api/*
      // (一覧の再読込も) が全部止まる。応答ヘッダまでに上限を掛けて loud fail にする。
      const target = await requestDvrDownloadPath(
        jar,
        serial,
        filename,
        fetch,
        DEFAULT_REQUEST_TIMEOUT_MS,
      );
      const resolvedAt = Date.now();
      const stream = await openDvrFileStream(
        jar,
        dvrDataUrl(target.path),
        fetch,
        DEFAULT_REQUEST_TIMEOUT_MS,
      );
      console.log(
        JSON.stringify({
          dvr_file: "theearth",
          comp_id: record.compId,
          resolve_ms: resolvedAt - startedAt,
          headers_ms: Date.now() - resolvedAt,
        }),
      );
      // cookie 更新を書き戻す (セッション延命)。stream 開始後なので await はしない
      // (ヘッダ送出をブロックしない) — 失敗しても致命的でない。
      this.ctx.waitUntil(
        this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
          ...record,
          cookies: Array.from(jar.cookies.entries()),
        }),
      );
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${target.filename}"`,
          "cache-control": "no-store",
          "x-dvr-source": "theearth",
        },
      });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      console.error("DVR file error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `DVR 動画ファイルの取得に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** DVR cron が R2 に置いた `.vdf` を alc-dtako から読む。**置いていない・読めない時は
   * null** (呼び出し側は theearth へ落とす — R2 は速くするための近道で、無くても動く)。
   * テナントは**セッションの comp_id から DTAKO_ACCOUNTS で引く** (cron が書いた key と
   * 同じテナント。ブラウザの申告は使わない)。DTAKO_ACCOUNTS に無い会社・secret 未設定は
   * 近道を使わないだけ。 */
  private async openStoredDvrFile(
    compId: string,
    serialNo: string,
    fileName: string,
  ): Promise<ReadableStream<Uint8Array> | null> {
    const startedAt = Date.now();
    try {
      const account = await this.resolveAccount(compId);
      const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
      if (!account?.tenant_id || !sharedSecret || !this.env.AUTH_WORKER) return null;
      const stream = await getStoredDvrFile(
        { sharedSecret, tenantId: account.tenant_id, serialNo, fileName },
        this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
      );
      console.log(
        JSON.stringify({
          dvr_file: stream ? "r2" : "r2_miss",
          comp_id: compId,
          ms: Date.now() - startedAt,
        }),
      );
      return stream;
    } catch (err) {
      console.warn(
        JSON.stringify({
          dvr_file: "r2_failed",
          comp_id: compId,
          ms: Date.now() - startedAt,
          error: describeUnknownError(err),
        }),
      );
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // /daily-report-api/* — 日報編集 (Refs #169)。credential pass-through 設計は
  // /dvr-api/* と同じ (password はログイン 1 リクエストの body にだけ現れ、
  // 保存も log 出力もしない)。theearth ログインセッションは DVR viewer と共有する
  // (同一 DO instance `theearth-{comp}:{userB64}` + 同一レコード、Refs #233)。
  // -------------------------------------------------------------------------

  private async handleReportApi(request: Request, url: URL): Promise<Response> {
    const routing = resolveTheearthRouting(request.headers);
    if (!routing) {
      return dvrJsonError(400, "X-Theearth-Comp-Id / X-Theearth-User-B64 ヘッダが不正です");
    }
    // record の read → theearth への実 HTTP コール → write を丸ごとキューで直列化
    // する (Refs #237)。dvr-api と同じ DO 内 theearthQueue を共有するため、
    // dvr-api / daily-report-api をまたいだ並行アクセスも直列化される。
    return this.theearthQueue.enqueue(() => this.dispatchReportApi(request, url, routing));
  }

  private async dispatchReportApi(request: Request, url: URL, routing: TheearthRouting): Promise<Response> {
    if (url.pathname === "/daily-report-api/login" && request.method === "POST") {
      return this.handleTheearthLogin(request, routing);
    }

    const record = await this.ctx.storage.get<TheearthSessionRecord>(THEEARTH_SESSION_KEY);
    const token = extractBearerToken(request.headers);
    if (!isTheearthSessionValid(record, token, routing, Date.now())) {
      return dvrJsonError(401, "セッションが無効か期限切れです。再ログインしてください");
    }

    if (url.pathname === "/daily-report-api/logout" && request.method === "POST") {
      await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/daily-report-api/list" && request.method === "GET") {
      return this.handleReportList(record!, url);
    }
    if (url.pathname === "/daily-report-api/expense" && request.method === "GET") {
      return this.handleReportExpenseForm(record!, url);
    }
    if (url.pathname === "/daily-report-api/expense/save" && request.method === "POST") {
      return this.handleReportExpenseSave(record!, request);
    }
    if (url.pathname === "/daily-report-api/expense/add" && request.method === "POST") {
      return this.handleReportExpenseAdd(record!, request);
    }
    if (url.pathname === "/daily-report-api/expense/delete" && request.method === "POST") {
      return this.handleReportExpenseDelete(record!, request);
    }
    if (url.pathname === "/daily-report-api/expense/recalculate" && request.method === "POST") {
      return this.handleReportExpenseRecalculate(record!, request);
    }
    if (url.pathname === "/daily-report-api/expense/link-sys" && request.method === "POST") {
      return this.handleReportSystemLink(record!, request);
    }
    if (url.pathname === "/daily-report-api/zip" && request.method === "GET") {
      return this.handleReportZip(record!, url);
    }
    if (url.pathname === "/daily-report-api/unlock" && request.method === "POST") {
      return this.handleReportUnlock(record!, request);
    }
    if (url.pathname === "/daily-report-api/work" && request.method === "GET") {
      return this.handleReportWorkForm(record!, url);
    }
    if (url.pathname === "/daily-report-api/work/edit-start" && request.method === "POST") {
      return this.handleReportWorkEditStart(record!, request);
    }
    if (url.pathname === "/daily-report-api/work/save" && request.method === "POST") {
      return this.handleReportWorkSave(record!, request);
    }
    if (url.pathname === "/daily-report-api/work/recalculate" && request.method === "POST") {
      return this.handleReportWorkRecalculate(record!, request);
    }
    if (url.pathname === "/daily-report-api/second-driver" && request.method === "GET") {
      return this.handleReportSecondDriver(record!, url);
    }
    if (url.pathname === "/daily-report-api/revise" && request.method === "GET") {
      return this.handleReportReviseForm(record!, url);
    }
    if (url.pathname === "/daily-report-api/revise/save" && request.method === "POST") {
      return this.handleReportReviseSave(record!, request);
    }
    if (url.pathname === "/daily-report-api/masters" && request.method === "GET") {
      return this.handleReportMasters(record!);
    }
    return dvrJsonError(404, "Not Found");
  }

  // -------------------------------------------------------------------------
  // /restraint-api/* — 拘束時間管理表 CSV 取得 (F-ERS2010、Refs #241)。
  // credential pass-through / theearth セッション共有は daily-report-api と同じ。
  // 実機確定知見は ./theearth-restraint-client.ts のヘッダコメント参照。
  // -------------------------------------------------------------------------

  private async handleRestraintApi(request: Request, url: URL): Promise<Response> {
    // 会社が決まる前に呼ぶ口なので routing ヘッダを要求しない
    if (url.pathname === VIEWER_COMPS_PATH && request.method === "GET") {
      return this.handleViewerComps(request, url);
    }
    const routing = resolveTheearthRouting(request.headers);
    if (!routing) {
      return dvrJsonError(400, "X-Theearth-Comp-Id / X-Theearth-User-B64 ヘッダが不正です");
    }
    // theearth の cookie を read→HTTP→write するルートだけ直列化する (Refs #237/#507)。
    // dvr-api / daily-report-api と同じキューなので、ページをまたいだ並行アクセス
    // も直列化される (同一 ASP.NET セッションへの並行リクエストは hang/500 する)。
    // theearth に触らないルート (wage-report / kosoku-daily 中継 / D1 / R2 系) は
    // キューを通さない — 全ルートを直列化していた時は、タブを開いた時の同時
    // リクエストが 1 本ずつ処理され、D1 のみの employee-master が CPU 0ms のまま
    // p95 31 秒になっていた (本番実測 2026-07-29)。キュー外ルートはセッション
    // record を読むだけで書かないので、並行しても theearth セッションは壊れない。
    if (needsTheearthQueue(url.pathname)) {
      return this.theearthQueue.enqueue(() => this.dispatchRestraintApi(request, url, routing));
    }
    return this.dispatchRestraintApi(request, url, routing);
  }

  /** URL query から RestraintCsvParams を組み立てる。検証は呼び出し側で
   * validateRestraintParams (RestraintParamError → 400)。 */
  private parseRestraintQuery(url: URL): RestraintCsvParams {
    return {
      year: Number(url.searchParams.get("year") ?? ""),
      month: Number(url.searchParams.get("month") ?? ""),
      driverFrom: url.searchParams.get("driverFrom") ?? "",
      driverTo: url.searchParams.get("driverTo") ?? "",
    };
  }

  /**
   * `POST /restraint-api/litigation/alc-upload-driver` — body `{driver_cd, from, to}`
   * (Refs #1133 c1133-5)。訴訟準備のエラータブで「alc に運行が 0 件の月」を theearth から
   * 取り込み直すボタンの口。実処理は既存の `/cron/dtako/alc-upload-driver`
   * (`handleCronDtakoAlcUploadDriver`、乗務員 1 名 × 期間) をそのまま呼ぶ。
   *
   * - **認可は毎回 introspect** (`authorizeRestraintViewer`)。保存済みの theearth セッション
   *   があっても使わない (呼び出し側の分岐のコメント参照)。
   * - **role が admin / payroll のときだけ転送する** (`canRunLitigationUpload`)。運行を消して
   *   入れ直す書き込みなので、front の書き込み口 (`server/utils/require-role.ts`) と同じ線に
   *   揃える。それ以外・undefined (dev の短絡 `RESTRAINT_DEV_VIEWER_COMP` も) は 403。
   * - **comp は認可済みの `record.compId` だけ**。body の `comp_id` は受け取らない
   *   (`driver_cd` / `from` / `to` だけを拾い直して渡す)。
   * - 検証 (乗務員CD の形・期間 31 日上限) は転送先に任せ、応答はそのまま返す。
   *   転送先は `scrapeQueue` で直列化するので、ここではキューに載せない。
   */
  private async handleLitigationAlcUploadDriver(
    request: Request,
    url: URL,
    routing: TheearthRouting,
  ): Promise<Response> {
    const viewer = await this.authorizeRestraintViewer(extractBearerToken(request.headers), routing, url);
    if (!viewer) {
      return dvrJsonError(401, "セッションが無効か期限切れです。再ログインしてください");
    }
    if (!canRunLitigationUpload(viewer.viewerRole)) {
      return dvrJsonError(403, "取り込みは admin / payroll のみ実行できます");
    }
    let body: { driver_cd?: unknown; from?: unknown; to?: unknown } | null;
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const stub = this.env.RELAY.get(this.env.RELAY.idFromName(`scraper-comp-${viewer.compId}`));
    const res = await stub.fetch("https://relay.internal/cron/dtako/alc-upload-driver", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        driver_cd: body?.driver_cd,
        from: body?.from,
        to: body?.to,
        comp_id: viewer.compId,
      }),
    });
    return new Response(res.body, {
      status: res.status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  /**
   * R2-only ルートの viewer 認可 (Refs #272): auth-worker introspect で JWT を検証し、
   * DTAKO_ACCOUNTS (comp_id→tenant_id) の逆引きで routing の compId がその tenant の
   * ものだと確認できた時だけ、閲覧用の合成レコードを返す。合成レコードは cookies を
   * 持たない — R2-only ハンドラは record.compId しか参照しないため十分。
   * DTAKO_ACCOUNTS 未設定/不正・introspect 不成立は null (fail-closed)。
   */
  private async authorizeRestraintViewer(
    token: string | null,
    routing: TheearthRouting,
    url: URL,
  ): Promise<TheearthSessionRecord | null> {
    const access = await this.resolveViewerAccess(token, url);
    if (!access?.comps.has(routing.compId)) return null;
    return {
      viewerRole: access.role,
      viewerEmail: access.email,
      viewerOrgWide: access.orgWide,
      token: token ?? "viewer",
      compId: routing.compId,
      userName: routing.userName,
      cookies: [],
      createdAt: Date.now(),
      expiresAt: Date.now(),
    };
  }

  /**
   * viewer 経路でこの呼び手が触れる会社の集合 (と閲覧用レコードに載せる身元)。
   * **認可 (`authorizeRestraintViewer`) と一覧 (`GET /restraint-api/viewer-comps`) が
   * 同じここを通る** — 一覧に出る会社 = 通る会社、を構造で揃えるため。
   * DTAKO_ACCOUNTS 未設定/不正・introspect 不成立は null (fail-closed)。
   */
  private async resolveViewerAccess(
    token: string | null,
    url: URL,
  ): Promise<{ comps: Set<string>; role?: string; email?: string; orgWide?: boolean } | null> {
    // ローカル開発専用の短絡 (Env.RESTRAINT_DEV_VIEWER_COMP のコメント参照)。
    // nuxt dev は stagingTenantId バイパスで auth セッションを持たないため、
    // JWT 無しでも許可する (token 必須チェックより先に判定)。
    if (this.env.RESTRAINT_DEV_VIEWER_COMP) {
      // 全社許可は与えない (orgWide を載せない) — dev で触れる会社は
      // RESTRAINT_DEV_VIEWER_COMP が明示した comp だけ、が短絡の意図。
      return {
        comps: devViewerCompIds(this.env.RESTRAINT_DEV_VIEWER_COMP),
        email: this.env.RESTRAINT_DEV_VIEWER_EMAIL,
      };
    }
    if (!token) return null;
    const result = await this.introspect(token, `https://${url.host}`);
    if (!result.active || !result.tenant_id) return null;
    let accounts: DtakoAccountEntry[];
    try {
      accounts = parseDtakoAccounts((await this.dtakoAccountsRaw()) || undefined);
    } catch {
      return null; // DTAKO_ACCOUNTS 不正は fail-closed (viewer 経路のみ閉じる)
    }
    // 全社を見られるのは introspect の org_wide が true の viewer だけ
    // (= auth-worker の USER_ACL、Refs #1049)。それ以外は自 tenant の会社のみ。
    // **role は見ない** — 理由は restraint-viewer-auth.ts の module docs
    // 「会社の軸が role を見るのをやめた理由」。org_wide 欠落・型崩れは
    // fail-closed (isAllCompsViewer が真の boolean の true だけを通す)。
    return {
      comps: allowedViewerComps(accounts, result.tenant_id, result.org_wide),
      role: result.role,
      email: result.email,
      orgWide: result.org_wide,
    };
  }

  /** `GET /restraint-api/viewer-comps` — 会社を選ぶ前に「見られる会社」を返す。
   * 返すのは comp_id だけ (DTAKO_ACCOUNTS の資格情報は出さない)。 */
  private async handleViewerComps(request: Request, url: URL): Promise<Response> {
    const access = await this.resolveViewerAccess(extractBearerToken(request.headers), url);
    if (!access) return dvrJsonError(401, "セッションが無効か期限切れです。再ログインしてください");
    return Response.json({ comps: [...access.comps].sort() }, { headers: { "Cache-Control": "no-store" } });
  }

  private async dispatchRestraintApi(request: Request, url: URL, routing: TheearthRouting): Promise<Response> {
    if (url.pathname === "/restraint-api/login" && request.method === "POST") {
      return this.handleTheearthLogin(request, routing);
    }
    // 訴訟準備の取り込み (Refs #1133 c1133-5)。**下の保存済み theearth セッションを使わない**
    // ので、その読み出しより前で分ける — 保存済みセッション由来の record は viewerRole が
    // undefined で、role を見るこの口では admin でも黙って 403 になるため。
    if (url.pathname === "/restraint-api/litigation/alc-upload-driver" && request.method === "POST") {
      return this.handleLitigationAlcUploadDriver(request, url, routing);
    }
    // 案件の削除・復活と、出力の版 (Refs #1133 c1133-32)。上と同じ理由で、保存済み theearth
    // セッションの読み出しより前で分ける (role を見る口)。
    if (isLitigationAdminRoute(request.method, url.pathname)) {
      return this.dispatchLitigationAdmin(request, url, routing);
    }

    const stored = await this.ctx.storage.get<TheearthSessionRecord>(THEEARTH_SESSION_KEY);
    const token = extractBearerToken(request.headers);
    let record: TheearthSessionRecord | null = isTheearthSessionValid(stored, token, routing, Date.now())
      ? stored!
      : null;
    // R2-only ルート (賃金マスタ・アーカイブ閲覧・wage-report 等) は theearth
    // セッションが無くても auth-worker JWT (viewer 経路) で認可する (Refs #272)。
    // theearth を実際に触る login/logout/report/csv は従来どおりセッション必須。
    if (!record && isR2OnlyRestraintPath(url.pathname)) {
      record = await this.authorizeRestraintViewer(token, routing, url);
    }
    if (!record) {
      return dvrJsonError(401, "セッションが無効か期限切れです。再ログインしてください");
    }
    // 集合の口だけ KINTAI_COMP_IDS を渡す (渡さなければ KINTAI_COMP_ID の 1 社の判定)
    const kintaiComps = KINTAI_COMPS_PATHS.has(url.pathname);
    if (
      (kintaiComps || KINTAI_SINGLE_COMP_PATHS.has(url.pathname)) &&
      !judgeFoldScope({
        compId: record.compId,
        kintaiCompId: this.env.KINTAI_COMP_ID,
        kintaiCompIds: kintaiComps ? this.env.KINTAI_COMP_IDS : undefined,
      }).inScope
    ) {
      return dvrJsonError(403, KINTAI_SINGLE_COMP_FORBIDDEN);
    }

    if (url.pathname === "/restraint-api/logout" && request.method === "POST") {
      await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/restraint-api/report" && request.method === "GET") {
      return this.handleRestraintReport(record!, url);
    }
    if (url.pathname === "/restraint-api/csv" && request.method === "GET") {
      return this.handleRestraintCsv(record!, url);
    }
    // ---- 賃金マスタ / 計算設定 (R2、theearth には触らない。Refs #244) ----
    if (url.pathname === "/restraint-api/wage-master") {
      return this.handleWageMasterRoute(record!, request, "wage-master", (raw) => normalizeWageMaster(raw));
    }
    if (url.pathname === "/restraint-api/min-wage") {
      return this.handleWageMasterRoute(record!, request, "min-wage", (raw) => normalizeMinWageMaster(raw));
    }
    if (url.pathname === "/restraint-api/min-wage/import-mhlw" && request.method === "POST") {
      return this.handleMinWageImport(record!, request);
    }
    if (url.pathname === "/restraint-api/min-wage/branches" && request.method === "GET") {
      return this.handleMinWageBranches(record!);
    }
    if (url.pathname === "/restraint-api/min-wage/apply-to-wage-master" && request.method === "POST") {
      return this.handleApplyMinWageToWageMaster(record!, request);
    }
    if (url.pathname === "/restraint-api/wage-config") {
      return this.handleWageMasterRoute(record!, request, "wage-config", (raw) => normalizeWageConfig(raw));
    }
    // 給与明細 CSV 比較の支給項目区分 (Refs #253)。CSV 本文は保存しない —
    // 保存対象はこの区分設定 JSON だけ (比較はブラウザ内で完結する)。
    if (url.pathname === "/restraint-api/salary-item-config") {
      return this.handleWageMasterRoute(record!, request, "salary-item-config", (raw) => normalizeSalaryItemConfig(raw));
    }
    // 運行手当マスタ (Refs #805)。他 4 マスタと同じ経路だが、給与の基準額なので
    // 旧版を prune せず、誰がいつ変えたかを history.jsonl に残す
    // (isAuditedWageMaster、handleWageMasterRoute 内で分岐)。
    if (url.pathname === "/restraint-api/allowance-rate") {
      return this.handleWageMasterRoute(record!, request, "allowance-rate", (raw) => normalizeAllowanceRateMaster(raw));
    }
    if (url.pathname === "/restraint-api/wage-master/csv" && request.method === "POST") {
      return this.handleWageMasterCsvImport(record!, request);
    }
    // ---- 週 1 の車両点検メール (通信 2 か月以上なし かつ 車検切れ) の画面。comp は viewer 認可の record.compId だけ ----
    // 一覧を見るだけ (送らない)。alc を 2 本 GET で読むだけで theearth には触らない。
    if (url.pathname === "/restraint-api/vehicle-health" && request.method === "GET") {
      return this.runVehicleHealth(record!.compId, false);
    }
    // 毎週月曜 7:00 と同じ 1 通を今すぐ送る。宛先は KV scrape_alert_email 固定で、画面から宛先は選べない。
    if (url.pathname === "/restraint-api/vehicle-health/notify" && request.method === "POST") {
      return this.runVehicleHealth(record!.compId, true);
    }
    // ---- 免許証の有効期限 (期限切れ・1 か月以内)。comp は viewer 認可の record.compId だけ ----
    // 一覧は乗務員マスタ同期 (scraper-comp DO) が残すので、そちらへ転送する。GET は見るだけ (theearth に触らない)、
    // notify は同期を 1 回走らせて毎朝 7 時と同じ 1 通を今すぐ送る。宛先は KV scrape_alert_email 固定。
    // refresh は同期を 1 回走らせて一覧を読み直すだけ (メールは送らない。ユーザー指示 2026-12-12)。
    if (
      (url.pathname === "/restraint-api/license-expiry" && request.method === "GET")
      || (url.pathname === "/restraint-api/license-expiry/notify" && request.method === "POST")
      || (url.pathname === "/restraint-api/license-expiry/refresh" && request.method === "POST")
    ) {
      const stub = this.env.RELAY.get(this.env.RELAY.idFromName(`scraper-comp-${record!.compId}`));
      const res = await stub.fetch("https://relay.internal/cron/license-expiry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          comp_id: record!.compId,
          ...(url.pathname.endsWith("/notify") ? { send: "1" } : {}),
          ...(url.pathname.endsWith("/refresh") ? { refresh: "1" } : {}),
          // 任意の期限 (?until=YYYY-MM-DD)。検証は転送先の DO が持つ
          ...(url.searchParams.get("until") ? { until: url.searchParams.get("until") } : {}),
        }),
      });
      return new Response(res.body, {
        status: res.status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    // ---- 監視対象車両の帰着予定 (D1)。comp は viewer 認可で決まった record.compId だけ ----
    // 毎朝 8:00 の一覧と同じ 1 通を今すぐ送る (宛先の確認・臨時の共有用)。宛先は RETURN_ETA_TARGET 固定で、
    // 画面から宛先は選べない。comp は viewer 認可の record.compId だけ。
    if (url.pathname === "/restraint-api/return-watch/notify" && request.method === "POST") {
      return this.sendReturnEtaDaily(record!.compId, "manual");
    }
    // 監視 1 台ぶんの一番星の行 (画面のモーダル)。読むだけ。comp は viewer 認可の record.compId だけ。
    if (url.pathname === "/restraint-api/return-watch/trips" && request.method === "GET") {
      if (!this.env.DTAKO_DB) return dvrJsonError(503, "DTAKO_DB が未設定です");
      const out = await loadWatchTrips(
        this.env.DTAKO_DB as unknown as ReturnWatchDb,
        record!.compId,
        url,
        new Date(),
        (path) => this.fetchIchibanJson(path),
      );
      return Response.json(out.body, { status: out.status });
    }
    if (url.pathname === "/restraint-api/return-watch") {
      if (!this.env.DTAKO_DB) return dvrJsonError(503, "DTAKO_DB が未設定です");
      const out = await handleReturnWatchRoute(
        this.env.DTAKO_DB as unknown as ReturnWatchDb,
        record!.compId,
        request.method,
        url,
        () => request.json(),
        new Date(),
      );
      return Response.json(out.body, { status: out.status });
    }
    // ---- 社員マスタ (D1、金額は持たない。Refs #367) ----
    if (url.pathname === "/restraint-api/employee-master" && request.method === "GET") {
      return this.handleEmployeeMasterGet(record!);
    }
    if (url.pathname === "/restraint-api/employee-master" && request.method === "PUT") {
      return this.handleEmployeeMasterPut(request, record!);
    }
    if (url.pathname === "/restraint-api/comp-map" && request.method === "GET") {
      return this.handleCompMap(record!);
    }
    // ---- 所定労働時間マスタ / 休日出勤の承認簿 (Refs #424 PR-C) ----
    if (url.pathname === "/restraint-api/work-schedule" && request.method === "GET") {
      return this.handleWorkScheduleGet(record!);
    }
    if (url.pathname === "/restraint-api/work-schedule" && request.method === "PUT") {
      return this.handleWorkSchedulePut(request, record!);
    }
    if (url.pathname === "/restraint-api/holiday-work" && request.method === "GET") {
      return this.handleHolidayWorkGet(record!, url);
    }
    if (url.pathname === "/restraint-api/holiday-work" && request.method === "PUT") {
      return this.handleHolidayWorkPut(request, record!);
    }
    if (url.pathname === "/restraint-api/night-shift" && request.method === "GET") {
      return this.handleNightShiftGet(record!);
    }
    if (url.pathname === "/restraint-api/night-shift" && request.method === "PUT") {
      return this.handleNightShiftPut(request, record!);
    }
    // ---- 訴訟用の準備ページの案件 (D1、Refs #1133 c1133-1) ----
    if (url.pathname === "/restraint-api/litigation-cases" && request.method === "GET") {
      return this.handleLitigationCasesGet(record!);
    }
    if (url.pathname === "/restraint-api/litigation-cases" && request.method === "PUT") {
      return this.handleLitigationCasesPut(request, record!);
    }
    // ---- 訴訟用の準備ページのエラータブの検知結果 (D1、Refs #1133) ----
    if (url.pathname === "/restraint-api/litigation-checks" && request.method === "GET") {
      return this.handleLitigationChecksGet(record!, url);
    }
    if (url.pathname === "/restraint-api/litigation-checks" && request.method === "PUT") {
      return this.handleLitigationChecksPut(request, record!);
    }
    // ---- 勤怠 (タイムカード) の取得とアーカイブ (Refs #424 PR-A) ----
    if (url.pathname === "/restraint-api/kintai/fetch" && request.method === "POST") {
      return this.handleKintaiFetch(record!, url);
    }
    if (url.pathname === "/restraint-api/kintai/archive" && request.method === "GET") {
      return this.handleKintaiArchive(record!, url);
    }
    // ---- 打刻基準の日別サマリ (ドライバーの拘束・深夜。Refs #472 PR-A) ----
    if (url.pathname === "/restraint-api/kintai/pdf-json" && request.method === "GET") {
      return this.handleKintaiPdfJson(record!, url);
    }
    if (url.pathname === "/restraint-api/timecard-compare" && request.method === "GET") {
      return this.handleTimecardCompare(record!, url);
    }
    if (url.pathname === "/restraint-api/kintai/kosoku-daily" && request.method === "GET") {
      return this.handleKintaiKosokuDaily(record!, url, request.headers.get("if-none-match"));
    }
    // 手動キャッシュ warm (Refs #554)。上流デプロイで版が動いた後に押しておく口
    if (url.pathname === "/restraint-api/kintai/warm" && request.method === "POST") {
      return this.handleKintaiWarm(record!, url);
    }
    // ---- オンプレ vs GCP 比較 + 取り直し3口 (viewer 認可、既定 dry-run。Refs #615-4) ----
    if (url.pathname === "/restraint-api/kintai/diff" && request.method === "GET") {
      return this.handleKintaiDiff(record!, url);
    }
    // フル突合 (kintai/diff、約50秒) の結果を保存分だけ読む軽い口 (Refs #620-3)。
    // 突合は実行しない — 「未確認/読めなかった/差0件」を区別して返すだけ。
    if (url.pathname === "/restraint-api/kintai/diff-cache" && request.method === "GET") {
      return this.handleKintaiDiffCache(record!, url);
    }
    // 月タブの「畳み直しが要る月」丸 (viewer 認可、Refs #620)。フル突合
    // (kintai/diff、約50秒) とは別の軽い口 — 月タブ描画のたびに叩いても壊れない
    if (url.pathname === "/restraint-api/kintai/stale-months" && request.method === "GET") {
      return this.handleKintaiStaleMonths(record!, url);
    }
    // 取り込み漏れ候補の運行NO一覧 (viewer 認可、Refs #623-2)。★ 遅い口 —
    // ページ描画のたびに叩かない (呼び出し側の責務)。読むだけ、POSTは無い
    if (url.pathname === "/restraint-api/kintai/unko-gaps" && request.method === "GET") {
      return this.handleKintaiUnkoGaps(record!, url);
    }
    // 打刻の変更記録 (訴訟準備「変更記録」タブ、Refs #1133 c1133-6)。会社の判定は上の
    // KINTAI_COMPS_PATHS、テナントは buildKintaiRelayContext (kintaiWorkerFor) が付ける。
    if (url.pathname === "/restraint-api/kintai/change-log" && request.method === "GET") {
      return this.handleKintaiChangeLog(record!, url);
    }
    if (url.pathname === "/restraint-api/kintai/refresh/timecard" && request.method === "POST") {
      return this.handleKintaiRefreshTimecard(record!, url);
    }
    if (url.pathname === "/restraint-api/kintai/refresh/fold" && request.method === "POST") {
      return this.handleKintaiRefreshFold(record!, url);
    }
    if (url.pathname === "/restraint-api/kintai/refresh/mysql" && request.method === "POST") {
      return this.handleKintaiRefreshMysql(record!, request);
    }
    // インタンク画面の「取り込み口の CSV を取り込む」。会社の判定は上の KINTAI_SINGLE_COMP_PATHS
    if (url.pathname === "/restraint-api/kintai/autoload-pending" && request.method === "POST") {
      return this.handleKintaiAutoloadPending(record!);
    }
    if (url.pathname === "/restraint-api/kintai/vehicle-master" && request.method === "POST") {
      return this.handleVehicleMaster(record!);
    }
    // 社内 CakePHP の一番星×デジタコ突合と CSV の書き出し。会社の判定は上の KINTAI_SINGLE_COMP_PATHS
    if (url.pathname === "/restraint-api/kintai/ichiban-check" && request.method === "GET") {
      return this.handleKintaiIchibanCheck(record!, url);
    }
    if (url.pathname === "/restraint-api/kintai/ichiban-makecsv" && request.method === "POST") {
      return this.handleKintaiIchibanMakecsv(record!, request);
    }
    // ②(取り込み)の後、オンプレから実物の23桁 unko_no を引く (viewer 認可、
    // 読むだけ・②を実行しない。Refs #625)
    if (url.pathname === "/restraint-api/kintai/day-events-lookup" && request.method === "GET") {
      return this.handleKintaiDayEventsLookup(record!, url);
    }
    // 突合明細から運行1件をalcへ上げ直す導線 (viewer 認可、Refs #633-17)。
    // day-operations は読むだけ、alc-upload は既存 /cron/dtako/alc-upload の
    // 内部経路 (runDtakoAlcUploadJob) をそのまま呼ぶ (ロジックの複製をしない)。
    if (url.pathname === "/restraint-api/kintai/day-operations" && request.method === "GET") {
      return this.handleKintaiDayOperationsList(record!, url);
    }
    if (url.pathname === "/restraint-api/net780-ways" && request.method === "GET") {
      return this.handleNet780Ways(record!, url);
    }
    if (url.pathname === "/restraint-api/net780-ways/edits" && request.method === "GET") {
      return this.handleNet780WayEdits(record!, url);
    }
    if (url.pathname === "/restraint-api/net780-ways/review" && request.method === "PUT") {
      return this.handleNet780WayReview(record!, request);
    }
    if (url.pathname === "/restraint-api/net780-ways/roads" && request.method === "GET") {
      return this.handleNet780Roads(record!, url);
    }
    if (url.pathname === "/restraint-api/net780-ways/roads" && request.method === "PUT") {
      return this.handleNet780RoadDecision(record!, await request.json().catch(() => null));
    }
    if (url.pathname === "/restraint-api/net780-ways/run" && request.method === "POST") {
      // 画面の「今すぐ調べる」。theearth のログインを持つ会社の DO へ渡す (会社はセッションから。本文の値は使わない)
      const body = (await request.json().catch(() => null)) as { date?: unknown } | null;
      const stub = this.env.RELAY.get(this.env.RELAY.idFromName(`scraper-comp-${record!.compId}`));
      const res = await stub.fetch("https://relay.internal/cron/net780-watch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comp_id: record!.compId, date: body?.date }),
      });
      return new Response(res.body, { status: res.status, headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === "/restraint-api/kintai/onprem-month-operations" && request.method === "GET") {
      return this.handleKintaiOnpremMonthOperations(record!, url);
    }
    if (url.pathname === "/restraint-api/kintai/alc-upload" && request.method === "POST") {
      return this.handleKintaiAlcUpload(record!, request);
    }
    // ---- アーカイブ閲覧 (R2 読み出しのみ。Refs #244) ----
    if (url.pathname === "/restraint-api/archive/summaries" && request.method === "GET") {
      return this.handleArchiveSummaries(record!, url);
    }
    if (url.pathname === "/restraint-api/archive/csv-list" && request.method === "GET") {
      return this.handleArchiveCsvList(record!, url);
    }
    if (url.pathname === "/restraint-api/archive/csv" && request.method === "GET") {
      return this.handleArchiveCsvDownload(record!, url);
    }
    if (url.pathname === "/restraint-api/archive/history" && request.method === "GET") {
      return this.handleArchiveHistory(record!, url);
    }
    if (url.pathname === "/restraint-api/archive/resummarize" && request.method === "POST") {
      return this.handleArchiveResummarize(record!, url);
    }
    if (url.pathname === "/restraint-api/archive/months" && request.method === "GET") {
      return this.handleArchiveMonths(record!);
    }
    // ---- 賃金計算 (月指定、R2 summary + マスタから。Refs #244) ----
    if (url.pathname === "/restraint-api/wage-report" && request.method === "GET") {
      return this.handleWageReport(record!, url, request.headers.get("if-none-match"));
    }
    // ---- 賃金確定値のスナップショット (GCP の Supabase へ中継、#677) ----
    if (url.pathname === "/restraint-api/wage-snapshot" && request.method === "POST") {
      return this.handleWageSnapshotPut(record!, request);
    }
    if (url.pathname === "/restraint-api/wage-range" && request.method === "GET") {
      return this.handleWageRange(record!, url, request);
    }
    if (url.pathname === "/restraint-api/min-wage-annual-report" && request.method === "GET") {
      return this.handleMinWageAnnualReport(record!, url, request);
    }
    return dvrJsonError(404, "Not Found");
  }

  // -------------------------------------------------------------------------
  // /restraint-api の賃金マスタ・アーカイブ閲覧・賃金計算 (Refs #244)
  // いずれも theearth には触らず R2 だけを読み書きする。
  // -------------------------------------------------------------------------

  /** マスタ類の R2 配置 (comp 単位、月に依らない)。 */
  private wageMasterR2Paths(compId: string, name: WageMasterName) {
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const dir = `${prefix}/${compId}/${name}`;
    return {
      dir,
      latest: `${dir}/latest.json`,
      version: (ts: string) => `${dir}/v-${ts}.json`,
      // 保存履歴 (誰がいつ変えたか)。isAuditedWageMaster が true のマスタだけ書く。
      history: `${dir}/history.jsonl`,
    };
  }

  /** R2 list を cursor で全件回す (versions が増えると 1 回の list に収まらないため)。 */
  private async listAllR2(bucket: R2Bucket, prefix: string): Promise<R2Object[]> {
    const out: R2Object[] = [];
    let cursor: string | undefined;
    do {
      // `include` はランタイムでは実装済みだが、この workers-types バージョンの
      // R2ListOptions に型が無いため cast する (customMetadata を list 結果に含める)。
      const res: R2Objects = await bucket.list({
        prefix,
        cursor,
        include: ["customMetadata"],
      } as unknown as R2ListOptions);
      out.push(...res.objects);
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    return out;
  }

  /** GET/PUT /restraint-api/{wage-master|min-wage|wage-config} — マスタ JSON の
   * 読み書き。PUT は normalize (構造検証) 後に putVersionedR2 で版管理保存する
   * (一括変更 = PUT 1 回 = 1 版)。
   *
   * 楽観排他 (Refs #253): GET は latest の sha256 を `version` として返す。PUT の
   * body に `baseVersion` (GET で受け取った version) があれば、保存直前の
   * latest.sha256 と突き合わせる。不一致 = 自分が読んだ後に他の保存が入った ⇒
   * 409 + 現在のサーバ内容を返す (上書きせず、クライアント側でマージしてから
   * 再送させる)。baseVersion 省略時は従来通り無条件保存 (他マスタとの後方互換)。 */
  private async handleWageMasterRoute(
    record: TheearthSessionRecord,
    request: Request,
    name: WageMasterName,
    normalize: (raw: unknown) => unknown,
  ): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定のためマスタを保存できません");
    const paths = this.wageMasterR2Paths(record.compId, name);
    if (request.method === "GET") {
      const obj = await bucket.get(paths.latest);
      if (!obj) return Response.json({ exists: false, data: null, version: null });
      try {
        const data = normalize(JSON.parse(await obj.text()));
        return Response.json({
          exists: true,
          data,
          updated_at: obj.customMetadata?.fetchedAt ?? null,
          version: obj.customMetadata?.sha256 ?? null,
        });
      } catch (err) {
        console.error(`wage master ${name} read error:`, err);
        return dvrJsonError(502, `${name} の保存データが壊れています (${describeUnknownError(err)})`);
      }
    }
    if (request.method === "PUT") {
      let raw: unknown;
      try {
        raw = await request.json();
      } catch {
        return dvrJsonError(400, "JSON body が必要です");
      }
      const baseVersion =
        raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { baseVersion?: unknown }).baseVersion : undefined;
      if (baseVersion !== undefined && typeof baseVersion !== "string") {
        return dvrJsonError(400, "baseVersion は文字列が必要です");
      }
      let normalized: unknown;
      try {
        normalized = normalize(raw);
      } catch (err) {
        if (err instanceof WageMasterError) return dvrJsonError(400, err.message);
        throw err;
      }
      if (typeof baseVersion === "string") {
        const currentHead = await bucket.head(paths.latest);
        const currentSha = currentHead?.customMetadata?.sha256 ?? null;
        if (currentSha !== null && currentSha !== baseVersion) {
          const currentObj = await bucket.get(paths.latest);
          let currentData: unknown = null;
          try {
            currentData = currentObj ? normalize(JSON.parse(await currentObj.text())) : null;
          } catch {
            currentData = null;
          }
          return Response.json(
            { error: "conflict", current: { data: currentData, version: currentSha } },
            { status: 409 },
          );
        }
      }
      const ts = restraintVersionTimestamp(new Date());
      const body = JSON.stringify(normalized);
      const result = await this.putVersionedR2(bucket, paths.latest, paths.version(ts), body, "application/json", ts);
      const audited = isAuditedWageMaster(name);
      // 監査対象マスタは旧版を消さない (Refs #805)。既存 4 マスタは従来どおり
      // 7 日で prune する — 挙動を変える判断はここではしない。
      if (result.changed && !audited) await this.pruneRestraintVersions(bucket, paths.dir);
      if (audited) {
        await this.appendRestraintHistory(
          bucket,
          paths.history,
          restraintHistoryLine(
            ts,
            result.changed ? "new-version" : "unchanged",
            result.sha256,
            new TextEncoder().encode(body).byteLength,
            record.viewerEmail ?? null,
          ),
        );
      }
      return Response.json({ saved: true, changed: result.changed, data: normalized, version: result.sha256 });
    }
    return dvrJsonError(405, "Method Not Allowed");
  }

  /**
   * POST /restraint-api/min-wage/import-mhlw — 厚労省「地域別最低賃金の全国一覧」
   * を取り込んで min-wage マスタへマージする。
   *
   * body に `{ html }` があればそれを使い、無ければ厚労省サイトを fetch する。
   * 貼り付け経路を残しているのは、Workers からの外向き fetch が先方に弾かれた
   * 時の逃げ道 — パーサは同じものを通るので結果は変わらない。
   *
   * **47 件揃わなければ何も書かない** (parseMhlwNationalList が throw する)。
   * 部分結果でマスタを更新すると、欠けた県が「最低賃金なし」に化けて最低賃金
   * 割れを見逃す。
   */
  private async handleMinWageImport(
    record: TheearthSessionRecord,
    request: Request,
  ): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定のためマスタを保存できません");

    let pastedHtml: string | null = null;
    let history = false;
    if ((request.headers.get("content-type") ?? "").includes("application/json")) {
      try {
        const body = (await request.json()) as { html?: unknown; source?: unknown };
        if (typeof body?.html === "string" && body.html.trim() !== "") pastedHtml = body.html;
        if (body?.source !== undefined && body.source !== "history") {
          return dvrJsonError(400, `source は "history" のみ指定できます`);
        }
        history = body?.source === "history";
      } catch {
        return dvrJsonError(400, "JSON body が不正です");
      }
    }
    if (history && pastedHtml !== null) {
      return dvrJsonError(400, "source と html は同時に指定できません");
    }

    let rows: MinWageImportRow[];
    let source: string;
    let years: { from: string; to: string } | undefined;
    if (history) {
      const fetched = await this.fetchMhlwRevisionHistory();
      if (fetched instanceof Response) return fetched;
      rows = fetched.rows;
      years = fetched.years;
      source = "mhlw-history";
    } else {
      const parsed = await this.loadMinWageNationalList(pastedHtml);
      if (parsed instanceof Response) return parsed;
      rows = parsed.rows;
      source = parsed.source;
    }

    const paths = this.wageMasterR2Paths(record.compId, "min-wage");
    let current: MinWageMaster = { prefectures: {}, branchToPrefecture: {} };
    const obj = await bucket.get(paths.latest);
    if (obj) {
      try {
        current = normalizeMinWageMaster(JSON.parse(await obj.text()));
      } catch (err) {
        return dvrJsonError(502, `min-wage の保存データが壊れています (${describeUnknownError(err)})`);
      }
    }

    const merged = mergeMinWageRows(current, rows);
    const ts = restraintVersionTimestamp(new Date());
    const result = await this.putVersionedR2(
      bucket,
      paths.latest,
      paths.version(ts),
      JSON.stringify(merged.master),
      "application/json",
      ts,
    );
    if (result.changed) await this.pruneRestraintVersions(bucket, paths.dir);

    return Response.json({
      saved: true,
      changed: result.changed,
      source,
      ...(years ? { years } : {}),
      prefectures: rows.length,
      added: merged.added,
      updated: merged.updated,
      unchanged: merged.unchanged,
      data: merged.master,
      version: result.sha256,
    });
  }

  /** 全国一覧 HTML (貼り付け or 取得) を解析する。失敗は Response (502/400) で返す。 */
  private async loadMinWageNationalList(
    pastedHtml: string | null,
  ): Promise<{ rows: MinWageImportRow[]; source: string } | Response> {
    let html: string;
    let source: string;
    if (pastedHtml !== null) {
      html = pastedHtml;
      source = "paste";
    } else {
      source = MHLW_NATIONAL_LIST_URL;
      const got = await this.fetchMhlw(MHLW_NATIONAL_LIST_URL, "全国一覧");
      if ("fail" in got) return got.fail;
      html = await got.res.text();
    }
    try {
      return { rows: parseMhlwNationalList(html), source };
    } catch (err) {
      if (err instanceof MinWageImportError) return dvrJsonError(400, err.message);
      throw err;
    }
  }

  /**
   * 厚労省の一覧ページから「改定状況」xlsx を辿り、平成14年度からの全履歴を読む。
   * fetch の失敗は 502、リンク・zip・シートの解析失敗は MinWageImportError → 400。
   */
  private async fetchMhlwRevisionHistory(): Promise<
    { rows: MinWageImportRow[]; years: { from: string; to: string } } | Response
  > {
    const index = await this.fetchMhlw(MHLW_REVISION_INDEX_URL, "一覧ページ");
    if ("fail" in index) return index.fail;
    try {
      const href = findRevisionXlsxHref(await index.res.text(), MHLW_REVISION_INDEX_URL);
      const xlsx = await this.fetchMhlw(href, "改定状況 xlsx");
      if ("fail" in xlsx) return xlsx.fail;
      const { sheetXml, sharedStringsXml } = await readXlsxParts(await xlsx.res.arrayBuffer());
      return parseMhlwRevisionHistory(sheetXml, sharedStringsXml);
    } catch (err) {
      if (err instanceof MinWageImportError) return dvrJsonError(400, err.message);
      throw err;
    }
  }

  /** 厚労省サイトへの GET (Workers の fetch は UA を送らないので明示する)。失敗は 502。 */
  private async fetchMhlw(url: string, what: string): Promise<{ res: Response } | { fail: Response }> {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { "User-Agent": "nuxt-dtako-admin/min-wage-import (+https://dtako.ippoan.org)" },
      });
    } catch (err) {
      const message = `厚労省サイトへ接続できませんでした (${what}: ${describeUnknownError(err)})。全国一覧はページのソースを貼り付けて取り込むこともできます`;
      return { fail: dvrJsonError(502, message) };
    }
    if (!res.ok) return { fail: dvrJsonError(502, `厚労省サイトが ${res.status} を返しました (${what}: ${url})`) };
    return { res };
  }

  /**
   * POST /restraint-api/min-wage/apply-to-wage-master — 拠点の最低賃金を単価マスタへ
   * 一括で入れる (「単価マスタ = 最低賃金」運用、Refs #282 / #409 Phase 4)。
   *
   * body: `{ asOf, sites?, overwrite?, dryRun? }`
   *
   * **単価の適用開始日は厚労省が定めた県ごとの発効日**をそのまま使う (2026-07-25 決定)。
   * `asOf` はどの版の最低賃金かと所属を引く月を決めるだけで、適用日には使わない。
   *
   * **`dryRun` を既定にはしない**が、画面は必ず dryRun でプレビューしてから確定させる。
   * 既に単価がある乗務員は `overwrite` を明示しない限り触らない — 会社が決めた支給単価を
   * 最低賃金で潰さないため。
   */
  private async handleApplyMinWageToWageMaster(
    record: TheearthSessionRecord,
    request: Request,
  ): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定のためマスタを保存できません");

    let body: { asOf?: unknown; sites?: unknown; overwrite?: unknown; dryRun?: unknown; driverCds?: unknown; until?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    // 参照時点。この日で「どの版の最低賃金か」と「所属を引く月」が決まる。
    // 単価の適用開始日には使わない — 書き込むのは厚労省が定めた県ごとの発効日
    const asOf = body?.asOf;
    if (typeof asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return dvrJsonError(400, "asOf は YYYY-MM-DD が必要です");
    }
    if (body.sites !== undefined && (!Array.isArray(body.sites) || body.sites.some((s) => typeof s !== "string"))) {
      return dvrJsonError(400, "sites は文字列の配列が必要です");
    }
    const sites = (body.sites as string[] | undefined) ?? null;
    const overwrite = body.overwrite === true;
    const dryRun = body.dryRun === true;
    // 訴訟準備・拘束×賃金の「直し方」(Refs #1133): 乗務員を指定し、期間中の改定を全部入れる
    if (
      body.driverCds !== undefined
      && (!Array.isArray(body.driverCds) || body.driverCds.length === 0
        || body.driverCds.some((c) => typeof c !== "string" || c.trim() === ""))
    ) {
      return dvrJsonError(400, "driverCds は空でない文字列の配列が必要です");
    }
    const driverCds = (body.driverCds as string[] | undefined) ?? null;
    const until = body.until;
    if (until !== undefined && (typeof until !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(until) || until < asOf)) {
      return dvrJsonError(400, "until は asOf 以降の YYYY-MM-DD が必要です");
    }
    if (until !== undefined && overwrite) {
      return dvrJsonError(400, "until と overwrite は同時に指定できません (期間の一括は単価がある乗務員に触らない)");
    }

    const readMaster = async <T>(name: "wage-master" | "min-wage", normalize: (raw: unknown) => T, fallback: T): Promise<T | null> => {
      const obj = await bucket.get(this.wageMasterR2Paths(record.compId, name).latest);
      if (!obj) return fallback;
      try {
        return normalize(JSON.parse(await obj.text()));
      } catch {
        return null;
      }
    };
    const [wageMaster, minWageMaster] = await Promise.all([
      readMaster<WageMaster>("wage-master", normalizeWageMaster, { drivers: {} }),
      readMaster<MinWageMaster>("min-wage", normalizeMinWageMaster, { prefectures: {}, branchToPrefecture: {} }),
    ]);
    if (!wageMaster || !minWageMaster) {
      return dvrJsonError(502, "マスタの保存データが壊れています");
    }

    const ym = asOf.slice(0, 7);
    const { branches, names, branchAt } = await this.branchByDriverCd(record.compId, ym);
    // driverCds 指定時は所属が無い人も no-branch の item で返すので、全体を 400 にしない
    if (branches.size === 0 && !driverCds) {
      return dvrJsonError(400, "社員マスタに乗務員CDつきの所属が見つかりません (社員マスタタブで取り込んでください)");
    }

    let result;
    try {
      result = applyMinWageToWageMaster(wageMaster, minWageMaster, branches, asOf, {
        overwrite,
        sites,
        namesByDriverCd: names,
        driverCds,
        until: (until as string | undefined) ?? null,
        branchAt,
      });
    } catch (err) {
      if (err instanceof WageMasterError) return dvrJsonError(400, err.message);
      throw err;
    }

    const summary = {
      asOf,
      ...(until !== undefined ? { until } : {}),
      dryRun,
      added: result.added,
      overwritten: result.overwritten,
      kept: result.kept,
      unresolved: result.unresolved,
      items: result.items,
    };
    if (dryRun) return Response.json({ ...summary, saved: false, changed: false });

    const paths = this.wageMasterR2Paths(record.compId, "wage-master");
    const ts = restraintVersionTimestamp(new Date());
    const saved = await this.putVersionedR2(
      bucket,
      paths.latest,
      paths.version(ts),
      JSON.stringify(result.master),
      "application/json",
      ts,
    );
    if (saved.changed) await this.pruneRestraintVersions(bucket, paths.dir);
    return Response.json({ ...summary, saved: true, changed: saved.changed, version: saved.sha256 });
  }

  /**
   * 乗務員CD → その月に適用する所属・給与区分 (社員マスタ、月末時点)。
   *
   * D1 が未 binding / 読めない場合は**空 Map を返して黙って続行する** — 最低賃金が
   * 引けなくなるだけで、拘束時間集計そのものは落とさない (この経路は #409 で
   * 後から足した補助情報であって、月次集計の必須依存ではない)。給与区分
   * (Refs #429) も同じ — 引けなければ給与比較が基本給(計算)を出さないだけ。
   *
   * 所定 (`dailyWorkMinutesFor`、37条の基礎単価の分母) は**読めたかを 3 状態で返す**:
   * 関数 = 所定マスタを読めた (引けなければ null) / `null` = 読めなかった
   * (D1 binding 無し・読み失敗)。**work_schedules の読み失敗は個別に catch** し、
   * branches / pay_kubun を巻き添えにしない。
   */
  private async branchByDriverCd(
    compId: string,
    ym: string,
  ): Promise<{
    branches: Map<string, string>;
    names: Map<string, string>;
    payKubun: Map<string, number>;
    /** 同じ社員マスタから別の月の所属を引く (期間の一括設定で月ごとに所属を引き直す用) */
    branchAt: (driverCd: string, ym: string) => string | undefined;
    /** 乗務員CD → 1 日の所定 (分)。所定マスタを読めなかったときは null (関数ごと無い) */
    dailyWorkMinutesFor: ((driverCd: string) => number | null) | null;
  }> {
    const none = () => undefined;
    const db = this.env.DTAKO_DB;
    if (!db) {
      return { branches: new Map(), names: new Map(), payKubun: new Map(), branchAt: none, dailyWorkMinutesFor: null };
    }
    try {
      const [employeeResult, attrResult, schedules] = await Promise.all([
        db
          .prepare(`SELECT company, payroll_cd, name, driver_cd, hire_date, retire_date FROM employees WHERE comp_id = ?`)
          .bind(compId)
          .all<EmployeeD1Row>(),
        db
          .prepare(
            `SELECT company, payroll_cd, effective_from, branch, pay_scheme, branch_code, branch_name, job_name, pay_kubun FROM employee_attrs WHERE comp_id = ?`,
          )
          .bind(compId)
          .all<EmployeeAttrD1Row>(),
        db
          .prepare(
            `SELECT effective_from, branch_code, job_name, daily_work_minutes FROM work_schedules WHERE comp_id = ?`,
          )
          .bind(compId)
          .all<WorkScheduleD1Row>()
          .then(
            (r) => buildWorkScheduleResponse(r.results ?? []),
            (err) => {
              console.error(JSON.stringify({ branch_by_driver_cd: "work-schedules-error", error: describeUnknownError(err) }));
              return null;
            },
          ),
      ]);
      const { employees } = buildEmployeeMasterResponse(
        employeeResult.results ?? [],
        attrResult.results ?? [],
      );
      const branches = branchByDriverCdAt(employees, ym, resolveAttrsAt);
      const names = new Map<string, string>();
      for (const e of employees) {
        if (e.driverCd && e.name && branches.has(e.driverCd)) names.set(e.driverCd, e.name);
      }
      const byMonth = new Map<string, Map<string, string>>([[ym, branches]]);
      const branchAt = (driverCd: string, at: string) => {
        let m = byMonth.get(at);
        if (!m) byMonth.set(at, (m = branchByDriverCdAt(employees, at, resolveAttrsAt)));
        return m.get(driverCd);
      };
      return {
        branches,
        names,
        payKubun: payKubunByDriverCdAt(employees, ym, resolveAttrsAt),
        branchAt,
        dailyWorkMinutesFor: schedules
          ? workScheduleMinutesResolver(schedules, scopeByDriverCdAt(employees, ym, resolveAttrsAt), ym)
          : null,
      };
    } catch (err) {
      console.error(JSON.stringify({ branch_by_driver_cd: "error", error: describeUnknownError(err) }));
      return { branches: new Map(), names: new Map(), payKubun: new Map(), branchAt: none, dailyWorkMinutesFor: null };
    }
  }

  /**
   * GET /restraint-api/min-wage/branches — 社員マスタの所属を拠点ごとにまとめ、
   * 現在の都道府県マッピングと突き合わせて返す (Refs #409 Phase 2)。
   *
   * 拠点は**営業所名 (`SHOZOKU.NAME1`) がそのままキー**になり、並びは所属コード
   * (`INCODE`) 順 = 給与大臣の所属順。営業所名をまだ持たない行だけ表示名からの
   * 推定へ回る (buildBranchGroups)。画面はこれを描くだけでよく、まとめ方の知識を
   * フロントに持たせない。**都道府県は推定しない** — `prefecture` が null の
   * グループは未設定のまま返し、人が選ぶ。
   */
  private async handleMinWageBranches(record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "社員マスタ (DTAKO_DB) が未設定です");
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定のためマスタを読めません");

    let master: MinWageMaster = { prefectures: {}, branchToPrefecture: {} };
    const obj = await bucket.get(this.wageMasterR2Paths(record.compId, "min-wage").latest);
    if (obj) {
      try {
        master = normalizeMinWageMaster(JSON.parse(await obj.text()));
      } catch (err) {
        return dvrJsonError(502, `min-wage の保存データが壊れています (${describeUnknownError(err)})`);
      }
    }

    let attrRows: EmployeeAttrD1Row[];
    try {
      const result = await db
        .prepare(
          `SELECT company, payroll_cd, effective_from, branch, pay_scheme, branch_code, branch_name, job_name FROM employee_attrs WHERE comp_id = ?`,
        )
        .bind(record.compId)
        .all<EmployeeAttrD1Row>();
      attrRows = result.results ?? [];
    } catch (err) {
      console.error(JSON.stringify({ min_wage_branches: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "社員マスタの取得に失敗しました");
    }

    // 所属ごとの人数 (同じ社員が履歴を複数持つので社員単位で数える)。
    // キーは buildBranchGroups が `branches` に入れるラベルと同じ規則で取る。
    const employeesByBranch = new Map<string, Set<string>>();
    for (const row of attrRows) {
      const label = row.branch || row.branch_name;
      if (!label) continue;
      const set = employeesByBranch.get(label) ?? new Set<string>();
      set.add(`${row.company}|${row.payroll_cd}`);
      employeesByBranch.set(label, set);
    }

    const rows = attrRows.map((r) => ({
      branch: r.branch,
      branchName: r.branch_name,
      branchCode: r.branch_code,
    }));
    const groups = buildBranchGroups(rows).map((group) => {
      const employees = new Set<string>();
      for (const branch of group.branches) {
        for (const id of employeesByBranch.get(branch) ?? []) employees.add(id);
      }
      const lookup = resolveBranchPrefecture(master.branchToPrefecture, group.prefix);
      return {
        prefix: group.prefix,
        /** 給与大臣の所属コード (`SHOZOKU.INCODE`)。並び順の根拠として画面に出す。 */
        branchCode: group.branchCode,
        branches: group.branches,
        employees: employees.size,
        prefecture: lookup.prefecture,
        matchedKey: lookup.matchedKey,
      };
    });

    return Response.json({
      groups,
      unmapped: groups.filter((g) => g.prefecture === null).length,
      prefectures: PREFECTURES,
      minWagePrefectures: Object.keys(master.prefectures).length,
    });
  }

  /** POST /restraint-api/wage-master/csv — 単価 CSV (1 行 = 1 履歴) を現在の
   * マスタへ upsert して保存する (Excel 編集 → 再取込の一括変更経路)。body は
   * text/plain の CSV そのもの。 */
  private async handleWageMasterCsvImport(record: TheearthSessionRecord, request: Request): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定のためマスタを保存できません");
    const csvText = await request.text();
    const paths = this.wageMasterR2Paths(record.compId, "wage-master");
    let base: WageMaster = { drivers: {} };
    const existing = await bucket.get(paths.latest);
    if (existing) {
      try {
        base = normalizeWageMaster(JSON.parse(await existing.text()));
      } catch (err) {
        console.error("wage-master csv import: base read error:", err);
        return dvrJsonError(502, `既存の単価マスタが壊れています (${describeUnknownError(err)})`);
      }
    }
    let merged: WageMaster;
    try {
      merged = upsertWageMasterFromCsv(base, csvText);
    } catch (err) {
      if (err instanceof WageMasterError) return dvrJsonError(400, err.message);
      throw err;
    }
    const ts = restraintVersionTimestamp(new Date());
    const result = await this.putVersionedR2(
      bucket,
      paths.latest,
      paths.version(ts),
      JSON.stringify(merged),
      "application/json",
      ts,
    );
    if (result.changed) await this.pruneRestraintVersions(bucket, paths.dir);
    return Response.json({ saved: true, changed: result.changed, data: merged });
  }

  // ---------------------------------------------------------------------------
  // 社員マスタ (D1、Refs #367)。給与コード×会社を主キーに乗務員CD・所属/給与体系
  // の履歴を持つ。金額・明細は持たない。company は theearth compId ではなく給与
  // 会社ラベル (「株」「有」等、取り込みUIと同じ自由文字列) — 1 theearth テナント
  // 内で複数の給与会社が混在する運用実績がある (Refs #364-366) ため、GET は
  // compId で絞らず全件返す (kyuyo_companies と同じくテナント非スコープ)。
  // ---------------------------------------------------------------------------

  /** GET /restraint-api/employee-master — 社員マスタ全件。
   * D1 (DTAKO_DB) 未 binding は 503。
   *
   * **comp スコープ必須** (migration 0007、Refs #367): dtako テナントは複数あり
   * (27324455 = 給与DB 0100/0200/0300、75700192 = 0400)、社員の識別情報を
   * テナント跨ぎで見せてはいけない。comp はセッション record から取る。 */
  private async handleEmployeeMasterGet(record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "社員マスタ (DTAKO_DB) が未設定です");
    try {
      const [employeeResult, attrResult] = await Promise.all([
        db
          .prepare(`SELECT company, payroll_cd, name, driver_cd, hire_date, retire_date FROM employees WHERE comp_id = ?`)
          .bind(record.compId)
          .all<EmployeeD1Row>(),
        db
          .prepare(
            `SELECT company, payroll_cd, effective_from, branch, pay_scheme, branch_code, branch_name, job_name, pay_kubun FROM employee_attrs WHERE comp_id = ?`,
          )
          .bind(record.compId)
          .all<EmployeeAttrD1Row>(),
      ]);
      return Response.json(buildEmployeeMasterResponse(employeeResult.results ?? [], attrResult.results ?? []));
    } catch (err) {
      console.error(JSON.stringify({ employee_master_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "社員マスタの取得に失敗しました");
    }
  }

  /** GET /restraint-api/comp-map — dtako 会社ID ↔ 給与大臣の会社コード対応
   * (migration 0008)。**同じ tenant の会社だけ**返す — 会社名・会社IDを別テナントに
   * 見せない (Refs #367)。DTAKO_ACCOUNTS 未設定・自 comp が未登録なら空配列
   * (fail-closed)。全社ぶんを返すのは introspect の `org_wide` が true の viewer
   * だけ (= auth-worker の `USER_ACL`、Refs #1049 — role は見ない)。 */
  private async handleCompMap(record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "会社対応表 (DTAKO_DB) が未設定です");
    let allowed = new Set<string>([record.compId]);
    try {
      const accounts = parseDtakoAccounts((await this.dtakoAccountsRaw()) || undefined);
      const sameTenant = compIdsInSameTenant(accounts, record.compId, record.viewerOrgWide);
      if (sameTenant.size > 0) allowed = sameTenant;
    } catch {
      // DTAKO_ACCOUNTS 不正時は自 comp のみ (fail-closed)
    }
    try {
      const result = await db
        .prepare(
          `SELECT comp_id, comp_label, payroll_company, legacy_label, payroll_company_name, sort_order FROM comp_payroll_map`,
        )
        .all<CompPayrollMapD1Row>();
      return Response.json({ comps: buildCompMapResponse(result.results ?? [], allowed) });
    } catch (err) {
      console.error(JSON.stringify({ comp_map_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "会社対応表の取得に失敗しました");
    }
  }

  /** PUT /restraint-api/employee-master — 差分 upsert/削除。last-write-wins
   * (楽観排他なし — R2 版マスタと異なり D1 行単位 upsert のため不要、Refs #367)。
   * 書き込み先の comp はセッション record から取る (body の値は見ない)。 */
  private async handleEmployeeMasterPut(request: Request, record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "社員マスタ (DTAKO_DB) が未設定です");
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    let body: ReturnType<typeof normalizeEmployeeMasterPutBody>;
    try {
      body = normalizeEmployeeMasterPutBody(raw);
    } catch (err) {
      if (err instanceof EmployeeMasterError) return dvrJsonError(400, err.message);
      throw err;
    }
    const statements = buildEmployeeMasterWriteStatements(body, new Date().toISOString(), record.compId);
    if (statements.length === 0) return Response.json({ saved: true, changed: 0 });
    try {
      await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
    } catch (err) {
      console.error(JSON.stringify({ employee_master_put: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "社員マスタの保存に失敗しました");
    }
    return Response.json({ saved: true, changed: statements.length });
  }

  /** GET /restraint-api/work-schedule — 所定労働時間マスタ全件 (Refs #424 PR-C)。
   *
   * タイムカード由来の勤務で「実働が所定を超えた分 = 時間外」を出すための入力。
   * デジタコ (theearth) 由来の乗務員は CSV が時間外をそのまま持つので無関係。
   * 社員マスタと同じく **comp スコープ必須** (テナント跨ぎで見せない、Refs #367)。 */
  private async handleWorkScheduleGet(record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "所定マスタ (DTAKO_DB) が未設定です");
    try {
      const result = await db
        .prepare(
          `SELECT effective_from, branch_code, job_name, daily_work_minutes FROM work_schedules WHERE comp_id = ?`,
        )
        .bind(record.compId)
        .all<WorkScheduleD1Row>();
      return Response.json({ schedules: buildWorkScheduleResponse(result.results ?? []) });
    } catch (err) {
      console.error(JSON.stringify({ work_schedule_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "所定マスタの取得に失敗しました");
    }
  }

  /** PUT /restraint-api/work-schedule — 差分 upsert/削除 (last-write-wins)。
   * 書き込み先の comp はセッション record から取る (body の値は見ない)。 */
  private async handleWorkSchedulePut(request: Request, record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "所定マスタ (DTAKO_DB) が未設定です");
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    let body: ReturnType<typeof normalizeWorkSchedulePutBody>;
    try {
      body = normalizeWorkSchedulePutBody(raw);
    } catch (err) {
      if (err instanceof WorkScheduleError) return dvrJsonError(400, err.message);
      throw err;
    }
    const statements = buildWorkScheduleWriteStatements(body, new Date().toISOString(), record.compId);
    if (statements.length === 0) return Response.json({ saved: true, changed: 0 });
    try {
      await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
    } catch (err) {
      console.error(JSON.stringify({ work_schedule_put: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "所定マスタの保存に失敗しました");
    }
    return Response.json({ saved: true, changed: statements.length });
  }

  /** GET /restraint-api/holiday-work[?month=YYYY-MM] — 承認済み休日出勤の一覧。
   *
   * ここに載っている日だけが「休日出勤」として割増賃金の対象になる。載っていない
   * 休日の打刻は「自主出勤」として賃金計算から外す (時間は記録・表示する)。
   * `month` は任意 — 指定時はその月だけに絞る (画面は月単位で引く)。 */
  private async handleHolidayWorkGet(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "休日出勤の承認簿 (DTAKO_DB) が未設定です");
    const month = url.searchParams.get("month");
    if (month !== null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return dvrJsonError(400, "month は YYYY-MM で指定してください");
    }
    const sql = `SELECT driver_cd, work_date, reason FROM holiday_work_approvals WHERE comp_id = ?`;
    try {
      const stmt =
        month === null
          ? db.prepare(sql).bind(record.compId)
          : db.prepare(`${sql} AND work_date LIKE ?`).bind(record.compId, `${month}-%`);
      const result = await stmt.all<HolidayWorkD1Row>();
      return Response.json({ approvals: buildHolidayWorkResponse(result.results ?? []) });
    } catch (err) {
      console.error(JSON.stringify({ holiday_work_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "休日出勤の承認簿の取得に失敗しました");
    }
  }

  /** PUT /restraint-api/holiday-work — 差分 upsert/削除 (last-write-wins)。 */
  private async handleHolidayWorkPut(request: Request, record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "休日出勤の承認簿 (DTAKO_DB) が未設定です");
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    let body: ReturnType<typeof normalizeHolidayWorkPutBody>;
    try {
      body = normalizeHolidayWorkPutBody(raw);
    } catch (err) {
      if (err instanceof WorkScheduleError) return dvrJsonError(400, err.message);
      throw err;
    }
    const statements = buildHolidayWorkWriteStatements(body, new Date().toISOString(), record.compId);
    if (statements.length === 0) return Response.json({ saved: true, changed: 0 });
    try {
      await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
    } catch (err) {
      console.error(JSON.stringify({ holiday_work_put: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "休日出勤の承認簿の保存に失敗しました");
    }
    return Response.json({ saved: true, changed: statements.length });
  }

  /** GET /restraint-api/night-shift — 夜勤者マスタ全件 (Refs #433 PR-A)。
   *
   * 日跨ぎ打刻を「打刻エラー」とみなす判定からの除外リスト。**履歴を全件返す** —
   * 月で絞らないのは、過去月を再取り込みした時に当時の姿を再現する必要があるため
   * (絞り込みは `buildNightShiftIndex` が対象月の末日時点で行う)。 */
  private async handleNightShiftGet(record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "夜勤者マスタ (DTAKO_DB) が未設定です");
    try {
      const result = await db
        .prepare(`SELECT driver_cd, effective_from, is_night FROM night_shift_workers WHERE comp_id = ?`)
        .bind(record.compId)
        .all<NightShiftD1Row>();
      return Response.json({ workers: buildNightShiftResponse(result.results ?? []) });
    } catch (err) {
      console.error(JSON.stringify({ night_shift_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "夜勤者マスタの取得に失敗しました");
    }
  }

  /** PUT /restraint-api/night-shift — 差分 upsert/削除 (last-write-wins)。 */
  private async handleNightShiftPut(request: Request, record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "夜勤者マスタ (DTAKO_DB) が未設定です");
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    let body: ReturnType<typeof normalizeNightShiftPutBody>;
    try {
      body = normalizeNightShiftPutBody(raw);
    } catch (err) {
      if (err instanceof WorkScheduleError) return dvrJsonError(400, err.message);
      throw err;
    }
    const statements = buildNightShiftWriteStatements(body, new Date().toISOString(), record.compId);
    if (statements.length === 0) return Response.json({ saved: true, changed: 0 });
    try {
      await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
    } catch (err) {
      console.error(JSON.stringify({ night_shift_put: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "夜勤者マスタの保存に失敗しました");
    }
    return Response.json({ saved: true, changed: statements.length });
  }

  /** GET /restraint-api/litigation-cases — 案件一覧 (更新日時の新しい順、Refs #1133)。 */
  private async handleLitigationCasesGet(record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "案件 (DTAKO_DB) が未設定です");
    // 30 日を過ぎた「削除した案件」の掃除。応答は待たせない・掃除の失敗で応答を変えない
    // (sweepExpiredLitigationCases は throw しない)。起動した人の入力は何も使わない。
    this.ctx.waitUntil(this.sweepExpiredLitigationCases(db, record.compId));
    try {
      const stmt = buildLitigationCaseListStatement(record.compId);
      const result = await db.prepare(stmt.sql).bind(...stmt.params).all<LitigationCaseD1Row>();
      return Response.json({ cases: buildLitigationCaseListResponse(result.results ?? []) });
    } catch (err) {
      console.error(JSON.stringify({ litigation_cases_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "案件一覧の取得に失敗しました");
    }
  }

  /**
   * PUT /restraint-api/litigation-cases — 案件の新規作成/更新 (Refs #1133)。
   * body に `caseId` があれば更新 (その案件が無ければ 404)、無ければ新規作成 (crypto.randomUUID())。
   * 書き込み先の comp・created_by はセッション record から取る (body の値は見ない)。
   */
  private async handleLitigationCasesPut(request: Request, record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "案件 (DTAKO_DB) が未設定です");
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    let input: ReturnType<typeof normalizeLitigationCaseInput>;
    try {
      input = normalizeLitigationCaseInput(raw);
    } catch (err) {
      if (err instanceof LitigationCaseError) return dvrJsonError(400, err.message);
      throw err;
    }
    const givenCaseId = extractCaseId(raw);
    const caseId = givenCaseId ?? crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const stmt = buildLitigationCaseUpsertStatement(input, caseId, record.compId, record.viewerEmail ?? null, nowIso);
    try {
      // caseId 指定 = 既存の案件の更新。無い案件を作り直さない — 削除済みの case_id で
      // 作り直すと「削除した案件」の表に同じ case_id が残り、復活とぶつかる (c1133-32)。
      // 新規は caseId 無しで来る (上の randomUUID) ので、この分岐を通らない。
      if (givenCaseId) {
        const existsStmt = buildLitigationCaseGetStatement(record.compId, givenCaseId);
        const exists = await db.prepare(existsStmt.sql).bind(...existsStmt.params).first<LitigationCaseD1Row>();
        if (!exists) return dvrJsonError(404, "案件が見つかりません (削除された可能性があります)");
      }
      await db.prepare(stmt.sql).bind(...stmt.params).run();
      // upsert 直後に読み直す — 更新時は created_by/created_at が upsert 文で
      // 上書きされない (excluded の SET に含めていない) ので、その場で組んだ
      // 値を返すと更新のたびに createdAt が現在時刻に化けて嘘になる。
      const getStmt = buildLitigationCaseGetStatement(record.compId, caseId);
      const got = await db.prepare(getStmt.sql).bind(...getStmt.params).first<LitigationCaseD1Row>();
      if (!got) return dvrJsonError(502, "案件の保存直後の読み込みに失敗しました");
      return Response.json({ saved: true, case: parseLitigationCaseRow(got) });
    } catch (err) {
      console.error(JSON.stringify({ litigation_cases_put: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "案件の保存に失敗しました");
    }
  }

  /**
   * 役割 (admin / payroll) を見る訴訟準備の口の前置き (Refs #1133 c1133-32)。
   * `handleLitigationAlcUploadDriver` と同じ線: **毎回 introspect** (`authorizeRestraintViewer`。
   * 保存済み theearth セッションは使わない) → 不成立は 401 → `canRunLitigationUpload` が
   * 偽なら 403 (dev の短絡 `RESTRAINT_DEV_VIEWER_COMP` も role を持たないので 403)。
   * 通ったら閲覧用 record を返す — **会社はこの `record.compId` だけ**を使う
   * (body・query の会社は受け取らない)。
   */
  private async authorizeLitigationAdmin(
    request: Request,
    url: URL,
    routing: TheearthRouting,
  ): Promise<TheearthSessionRecord | Response> {
    const viewer = await this.authorizeRestraintViewer(extractBearerToken(request.headers), routing, url);
    if (!viewer) {
      return dvrJsonError(401, "セッションが無効か期限切れです。再ログインしてください");
    }
    if (!canRunLitigationUpload(viewer.viewerRole)) {
      return dvrJsonError(403, LITIGATION_ADMIN_FORBIDDEN);
    }
    return viewer;
  }

  /** `isLitigationAdminRoute` に当たる口の入口。前置き → binding → 各ハンドラ。 */
  private async dispatchLitigationAdmin(request: Request, url: URL, routing: TheearthRouting): Promise<Response> {
    const record = await this.authorizeLitigationAdmin(request, url, routing);
    if (record instanceof Response) return record;
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "案件 (DTAKO_DB) が未設定です");
    if (url.pathname === "/restraint-api/litigation-cases/deleted") {
      return this.handleLitigationDeletedCasesGet(db, record);
    }
    if (url.pathname === "/restraint-api/litigation-cases/restore") {
      return this.handleLitigationCaseRestore(db, request, record);
    }
    if (url.pathname === "/restraint-api/litigation-cases") {
      return this.handleLitigationCasesDelete(db, record, url);
    }
    // ---- 出力の版 (D1 が索引、R2 が Excel の実体) ----
    try {
      if (url.pathname === "/restraint-api/litigation-outputs") {
        return request.method === "POST"
          ? await this.handleLitigationOutputCreate(db, request, record)
          : await this.handleLitigationOutputsGet(db, record, url);
      }
      const bucket = this.env.DTAKO_R2;
      if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
      return request.method === "PUT"
        ? await this.handleLitigationOutputFilePut(db, bucket, request, record, url)
        : await this.handleLitigationOutputFileGet(db, bucket, record, url);
    } catch (err) {
      if (err instanceof LitigationCaseError) return dvrJsonError(400, err.message);
      console.error(JSON.stringify({ litigation_outputs: "error", path: url.pathname, error: describeUnknownError(err) }));
      return dvrJsonError(502, "出力の版の読み書きに失敗しました");
    }
  }

  /** 出力の口の共通の前提: 案件が同じ会社の cases の表に在るか。削除済みの案件は偽
   * (復活するまで、その版・ファイルは取れない)。 */
  private async litigationCaseExists(db: D1Database, compId: string, caseId: string): Promise<boolean> {
    const stmt = buildLitigationCaseGetStatement(compId, caseId);
    return (await db.prepare(stmt.sql).bind(...stmt.params).first<LitigationCaseD1Row>()) !== null;
  }

  /**
   * POST /restraint-api/litigation-outputs — body `{ caseId, results }`。出力 1 回ぶんの版の行を作る
   * (ファイルはこの後 `/file` へ 1 つずつ上げる)。`r2_prefix` は自 env。応答 `{ versionId, createdAt }`。
   * 入力の不正 (`LitigationCaseError`) は呼び出し元 (`dispatchLitigationAdmin`) が 400 にする。
   */
  private async handleLitigationOutputCreate(
    db: D1Database,
    request: Request,
    record: TheearthSessionRecord,
  ): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const input = normalizeLitigationOutputCreate(raw);
    if (!(await this.litigationCaseExists(db, record.compId, input.caseId))) {
      return dvrJsonError(404, "案件が見つかりません");
    }
    const now = new Date();
    const versionId = buildLitigationOutputVersionId(now, crypto.getRandomValues(new Uint8Array(6)));
    const r2Prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    // キーに使えない case_id (`csv`・`v-…`) は、版を作る前にここで 400 にする
    buildLitigationOutputR2Key(r2Prefix, record.compId, input.caseId, versionId, "probe.xlsx");
    const createdAt = now.toISOString();
    const stmt = buildLitigationOutputVersionInsertStatement({
      compId: record.compId,
      caseId: input.caseId,
      versionId,
      r2Prefix,
      createdAt,
      createdBy: record.viewerEmail ?? null,
      results: input.results,
    });
    await db.prepare(stmt.sql).bind(...stmt.params).run();
    return Response.json({ versionId, createdAt });
  }

  /**
   * GET /restraint-api/litigation-outputs?case_id= — 版の一覧 (新しい順、results なし)。
   * `&version_id=` を付けると、その 1 版を results つきで返す。どちらも自 env の prefix の版だけ。
   */
  private async handleLitigationOutputsGet(db: D1Database, record: TheearthSessionRecord, url: URL): Promise<Response> {
    const caseId = normalizeLitigationOutputCaseId(url.searchParams.get("case_id"));
    const versionParam = url.searchParams.get("version_id");
    const versionId = versionParam === null ? null : normalizeLitigationOutputVersionId(versionParam);
    if (!(await this.litigationCaseExists(db, record.compId, caseId))) {
      return dvrJsonError(404, "案件が見つかりません");
    }
    const r2Prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const noStore = { headers: { "Cache-Control": "no-store" } };
    if (versionId !== null) {
      const getStmt = buildLitigationOutputVersionGetStatement(record.compId, caseId, versionId, r2Prefix);
      const version = await db.prepare(getStmt.sql).bind(...getStmt.params).first<LitigationOutputVersionD1Row>();
      if (!version) return dvrJsonError(404, "出力の版が見つかりません");
      const filesStmt = buildLitigationOutputVersionFileListStatement(record.compId, caseId, versionId);
      const files = await db.prepare(filesStmt.sql).bind(...filesStmt.params).all<LitigationOutputFileD1Row>();
      return Response.json({ version: buildLitigationOutputVersionResponse(version, files.results ?? []) }, noStore);
    }
    const listStmt = buildLitigationOutputVersionListStatement(record.compId, caseId, r2Prefix);
    const versions = await db.prepare(listStmt.sql).bind(...listStmt.params).all<LitigationOutputVersionD1Row>();
    const filesStmt = buildLitigationOutputFileListStatement(record.compId, caseId, r2Prefix);
    const files = await db.prepare(filesStmt.sql).bind(...filesStmt.params).all<LitigationOutputFileD1Row>();
    return Response.json(
      { versions: buildLitigationOutputVersionListResponse(versions.results ?? [], files.results ?? []) },
      noStore,
    );
  }

  /**
   * PUT /restraint-api/litigation-outputs/file?case_id=&version_id=&name=&label= — body = バイト列。
   * 1 通信 1 ファイル。relay は中身が当時の出力かを検証できない (作ったのは front) ので、
   * 大きさ・sha256・日時を刻むだけ。上限超えは body を読む前 (`content-length`) と
   * 読んだ後 (実際の長さ) の両方で 413。応答 `{ name, size, sha256 }`。
   */
  private async handleLitigationOutputFilePut(
    db: D1Database,
    bucket: R2Bucket,
    request: Request,
    record: TheearthSessionRecord,
    url: URL,
  ): Promise<Response> {
    const caseId = normalizeLitigationOutputCaseId(url.searchParams.get("case_id"));
    const versionId = normalizeLitigationOutputVersionId(url.searchParams.get("version_id"));
    if (!(await this.litigationCaseExists(db, record.compId, caseId))) {
      return dvrJsonError(404, "案件が見つかりません");
    }
    const r2Prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const versionStmt = buildLitigationOutputVersionGetStatement(record.compId, caseId, versionId, r2Prefix);
    const version = await db.prepare(versionStmt.sql).bind(...versionStmt.params).first<LitigationOutputVersionD1Row>();
    if (!version) return dvrJsonError(404, "出力の版が見つかりません");
    const name = normalizeLitigationOutputFileName(url.searchParams.get("name"));
    const label = normalizeLitigationOutputLabel(url.searchParams.get("label"), name);
    const r2Key = buildLitigationOutputR2Key(r2Prefix, record.compId, caseId, versionId, name);
    const countStmt = buildLitigationOutputFileCountStatement(record.compId, caseId, versionId, name);
    const others = await db.prepare(countStmt.sql).bind(...countStmt.params).first<{ n: number }>();
    if ((others?.n ?? 0) >= LITIGATION_OUTPUT_MAX_FILES) {
      return dvrJsonError(400, `1 つの版に保存できるファイルは ${LITIGATION_OUTPUT_MAX_FILES} 個までです`);
    }
    if (litigationOutputDeclaredTooLarge(request.headers.get("content-length"))) {
      return dvrJsonError(413, "ファイルが大きすぎます (1 ファイル 20MB まで)");
    }
    const bytes = await request.arrayBuffer();
    if (isLitigationOutputTooLarge(bytes.byteLength)) {
      return dvrJsonError(413, "ファイルが大きすぎます (1 ファイル 20MB まで)");
    }
    if (bytes.byteLength === 0) return dvrJsonError(400, "body (ファイルの中身) が必要です");
    const sha256 = await this.sha256Hex(bytes);
    await bucket.put(r2Key, bytes, {
      httpMetadata: { contentType: litigationOutputContentType(name) },
      customMetadata: { sha256 },
    });
    const upsert = buildLitigationOutputFileUpsertStatement({
      compId: record.compId,
      caseId,
      versionId,
      name,
      label,
      size: bytes.byteLength,
      sha256,
      r2Key,
      uploadedAt: new Date().toISOString(),
    });
    await db.prepare(upsert.sql).bind(...upsert.params).run();
    return Response.json({ name, size: bytes.byteLength, sha256 });
  }

  /**
   * GET /restraint-api/litigation-outputs/file?case_id=&version_id=&name= — 保存したファイルをそのまま返す。
   * R2 のキーは受け取らない — 同じ会社・自 env の prefix の版のファイルの行に保存してある
   * `r2_key` だけで読む。
   */
  private async handleLitigationOutputFileGet(
    db: D1Database,
    bucket: R2Bucket,
    record: TheearthSessionRecord,
    url: URL,
  ): Promise<Response> {
    const caseId = normalizeLitigationOutputCaseId(url.searchParams.get("case_id"));
    const versionId = normalizeLitigationOutputVersionId(url.searchParams.get("version_id"));
    const name = normalizeLitigationOutputFileName(url.searchParams.get("name"));
    if (!(await this.litigationCaseExists(db, record.compId, caseId))) {
      return dvrJsonError(404, "案件が見つかりません");
    }
    const r2Prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const stmt = buildLitigationOutputFileGetStatement(record.compId, caseId, versionId, name, r2Prefix);
    const row = await db.prepare(stmt.sql).bind(...stmt.params).first<LitigationOutputFileD1Row>();
    if (!row) return dvrJsonError(404, "ファイルが見つかりません");
    const obj = await bucket.get(row.r2_key);
    if (!obj) return dvrJsonError(404, "ファイルが見つかりません");
    return new Response(obj.body, {
      status: 200,
      headers: {
        "content-type": litigationOutputContentType(row.storage_name),
        "content-disposition": `attachment; filename="${row.storage_name}"`,
        "cache-control": "no-store",
      },
    });
  }

  /**
   * DELETE /restraint-api/litigation-cases?case_id= — 案件の削除 (Refs #1133)。admin / payroll のみ。
   * 物理削除ではなく「削除した案件」の表への移動 — 検知結果と出力の版は消さないので、
   * 30 日のあいだは復活 (`/restore`) でそのまま戻る。
   * 存在しない case_id を渡しても冪等に 200 を返す (0 行の移動でもエラーにしない)。
   */
  private async handleLitigationCasesDelete(db: D1Database, record: TheearthSessionRecord, url: URL): Promise<Response> {
    const caseId = url.searchParams.get("case_id");
    if (!caseId) return dvrJsonError(400, "case_id が必要です");
    try {
      const statements = buildLitigationCaseMoveToDeletedStatements(
        record.compId,
        caseId,
        new Date().toISOString(),
        record.viewerEmail ?? null,
      );
      await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
    } catch (err) {
      console.error(JSON.stringify({ litigation_cases_delete: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "案件の削除に失敗しました");
    }
    return Response.json({ deleted: true });
  }

  /** GET /restraint-api/litigation-cases/deleted — 削除から 30 日以内の案件 (削除の新しい順)。 */
  private async handleLitigationDeletedCasesGet(db: D1Database, record: TheearthSessionRecord): Promise<Response> {
    try {
      const stmt = buildLitigationDeletedCaseListStatement(record.compId, litigationDeletedCutoffIso(Date.now()));
      const result = await db.prepare(stmt.sql).bind(...stmt.params).all<LitigationDeletedCaseD1Row>();
      return Response.json(
        { cases: buildLitigationDeletedCaseListResponse(result.results ?? []) },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      console.error(JSON.stringify({ litigation_deleted_cases_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "削除した案件の一覧の取得に失敗しました");
    }
  }

  /**
   * POST /restraint-api/litigation-cases/restore — body `{ caseId }`。削除した案件を元の表へ戻す。
   * 「削除した案件」の表に無い・30 日を過ぎたものは 404。cases に同じ case_id が既に在れば
   * 409 (上書きしない)。
   */
  private async handleLitigationCaseRestore(
    db: D1Database,
    request: Request,
    record: TheearthSessionRecord,
  ): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const caseId = extractCaseId(raw);
    if (!caseId) return dvrJsonError(400, "caseId が必要です");
    const cutoffIso = litigationDeletedCutoffIso(Date.now());
    try {
      const deletedStmt = buildLitigationDeletedCaseGetStatement(record.compId, caseId, cutoffIso);
      const deleted = await db.prepare(deletedStmt.sql).bind(...deletedStmt.params).first<LitigationDeletedCaseD1Row>();
      if (!deleted) return dvrJsonError(404, "削除した案件が見つかりません (30 日を過ぎた可能性があります)");
      const getStmt = buildLitigationCaseGetStatement(record.compId, caseId);
      const live = await db.prepare(getStmt.sql).bind(...getStmt.params).first<LitigationCaseD1Row>();
      if (live) return dvrJsonError(409, "同じ案件が既に在るため復活できません");
      const statements = buildLitigationCaseRestoreStatements(record.compId, caseId, cutoffIso);
      await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
      const restored = await db.prepare(getStmt.sql).bind(...getStmt.params).first<LitigationCaseD1Row>();
      if (!restored) return dvrJsonError(502, "案件の復活直後の読み込みに失敗しました");
      return Response.json({ restored: true, case: parseLitigationCaseRow(restored) });
    } catch (err) {
      console.error(JSON.stringify({ litigation_case_restore: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "案件の復活に失敗しました");
    }
  }

  /**
   * 30 日を過ぎた「削除した案件」の掃除 (案件の一覧 GET の `ctx.waitUntil` から呼ぶ)。
   *
   * 1. 期限切れの案件の版を 3 つまで: ファイルの行の `r2_key` を R2 からまとめて消し
   *    (1 版 300 キー以下 = delete 1 回)、ファイルの行と版の行を消す。**R2 の削除に失敗した
   *    版は行を残して次回に回す** (行を先に消すと R2 に孤児が残る)。env を問わず全 prefix の版が対象。
   * 2. 版が 1 つも残っていない期限切れの案件: 検知結果と deleted の行を消す。
   *
   * **throw しない** (失敗は構造化ログ。一覧の応答は変えない)。
   * ★ この中でさらに `ctx.waitUntil` を呼ばない — 内側の D1 書き込みが完了を保証されず
   * 消える (`saveNet780ToR2` の doc comment の実害)。全部 `await` で直列にする。
   */
  private async sweepExpiredLitigationCases(db: D1Database, compId: string): Promise<void> {
    try {
      const cutoffIso = litigationDeletedCutoffIso(Date.now());
      const versionsStmt = buildLitigationExpiredVersionListStatement(compId, cutoffIso);
      const versions = await db
        .prepare(versionsStmt.sql)
        .bind(...versionsStmt.params)
        .all<{ case_id: string; version_id: string }>();
      let versionsDeleted = 0;
      let r2Failed = 0;
      for (const v of versions.results ?? []) {
        const filesStmt = buildLitigationOutputVersionFileListStatement(compId, v.case_id, v.version_id);
        const files = await db.prepare(filesStmt.sql).bind(...filesStmt.params).all<LitigationOutputFileD1Row>();
        const keys = (files.results ?? []).map((f) => f.r2_key);
        if (keys.length > 0) {
          try {
            const bucket = this.env.DTAKO_R2;
            if (!bucket) throw new Error("R2 (DTAKO_R2) が未設定です");
            await bucket.delete(keys);
          } catch (err) {
            r2Failed += 1;
            console.error(
              JSON.stringify({
                litigation_sweep: "r2-delete-failed",
                comp: compId,
                case_id: v.case_id,
                version_id: v.version_id,
                error: describeUnknownError(err),
              }),
            );
            continue;
          }
        }
        const purge = buildLitigationOutputVersionPurgeStatements(compId, v.case_id, v.version_id);
        await db.batch(purge.map((s) => db.prepare(s.sql).bind(...s.params)));
        versionsDeleted += 1;
      }

      const listStmt = buildLitigationExpiredCaseListStatement(compId, cutoffIso);
      const expired = await db.prepare(listStmt.sql).bind(...listStmt.params).all<{ case_id: string }>();
      const caseIds = (expired.results ?? []).map((r) => r.case_id);
      for (const caseId of caseIds) {
        const statements = buildLitigationExpiredCasePurgeStatements(compId, caseId, cutoffIso);
        await db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.params)));
      }
      if (caseIds.length > 0 || versionsDeleted > 0 || r2Failed > 0) {
        console.log(
          JSON.stringify({
            litigation_sweep: "done",
            comp: compId,
            versions: versionsDeleted,
            r2_failed: r2Failed,
            cases: caseIds.length,
          }),
        );
      }
    } catch (err) {
      console.error(JSON.stringify({ litigation_sweep: "error", comp: compId, error: describeUnknownError(err) }));
    }
  }

  /** GET /restraint-api/litigation-checks?case_id= — エラータブの保存済み検知結果 (Refs #1133)。 */
  private async handleLitigationChecksGet(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "案件 (DTAKO_DB) が未設定です");
    const caseId = url.searchParams.get("case_id");
    if (!caseId) return dvrJsonError(400, "case_id が必要です");
    try {
      const stmt = buildLitigationCheckListStatement(record.compId, caseId);
      const result = await db.prepare(stmt.sql).bind(...stmt.params).all<LitigationCheckD1Row>();
      return Response.json({ items: buildLitigationCheckListResponse(result.results ?? []) });
    } catch (err) {
      console.error(JSON.stringify({ litigation_checks_get: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "検知結果の取得に失敗しました");
    }
  }

  /**
   * PUT /restraint-api/litigation-checks — エラータブの検知結果を保存する (Refs #1133)。
   * 案件が同じ comp に無ければ 404 (他社の案件 ID や削除済みの案件に書かない)。
   * 書き込み先の comp はセッション record から取る (body の値は見ない)。
   */
  private async handleLitigationChecksPut(request: Request, record: TheearthSessionRecord): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) return dvrJsonError(503, "案件 (DTAKO_DB) が未設定です");
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    let input: ReturnType<typeof normalizeLitigationCheckPut>;
    try {
      input = normalizeLitigationCheckPut(raw);
    } catch (err) {
      if (err instanceof LitigationCaseError) return dvrJsonError(400, err.message);
      throw err;
    }
    const nowIso = new Date().toISOString();
    try {
      const getStmt = buildLitigationCaseGetStatement(record.compId, input.caseId);
      const found = await db.prepare(getStmt.sql).bind(...getStmt.params).first<LitigationCaseD1Row>();
      if (!found) return dvrJsonError(404, "案件が見つかりません");
      await db.batch(input.items.map((item) => {
        const stmt = buildLitigationCheckUpsertStatement(record.compId, input.caseId, item, nowIso);
        return db.prepare(stmt.sql).bind(...stmt.params);
      }));
      return Response.json({ saved: input.items.length, checkedAt: nowIso });
    } catch (err) {
      console.error(JSON.stringify({ litigation_checks_put: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "検知結果の保存に失敗しました");
    }
  }

  /**
   * POST /restraint-api/kintai/fetch?month=YYYY-MM — 勤怠 (タイムカード) の取り込み
   * (Refs #424 PR-A)。
   *
   * 経路: CakePHP (LAN, loopback) ← rust-ichibanboshi (同一ホスト) ← ここ (CF Access
   * Service Token)。**上流応答は解釈せず生のまま**バージョン管理付きで R2 に保存し、
   * 併せて社員別サマリ (`summarizeTimecardMonth`) も保存する。
   *
   * **★ この R2 サマリと ichiban への push (下の `pushRestraintSummariesToIchiban`) は
   * 「押した時点のスナップショット」でしかない** (2026-08-03 決定、#606-5)。
   * wage-report はもう読まない — `loadWageReportSource` の timecard 側は
   * `buildKintaiSummariesLive` (その場で打刻+kosoku-daily から組み直す) の成否だけで
   * 決める。ここでの保存/push を消してはいない (突合・履歴用に残す) が、フォール
   * バック無しを「バグ」と誤解して戻さないこと。
   *
   * 冪等: 同じ内容なら latest の lastVerifiedAt だけ進み版は増えない
   * (`putVersionedR2` の sha256 比較。theearth の CSV 取得と同じ作法)。
   */
  private async handleKintaiFetch(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const { year, month, ym } = parsed;

    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) {
      return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);
    }

    // 0) 上流キャッシュの温め用に「取り込み前の版」を取る (Refs #543 PR-3)。
    // 本文より先に引く — 本文は必ずこの版と同時かそれより新しくなり、
    // 「新しい etag に古い本文」の取り違えが起きない (warmDailyCacheAfterIngest 参照)
    const etagBefore =
      this.env.UPSTREAM_CACHE === "on"
        ? await this.fetchKintaiVersionLive(reader, ym)
        : null;

    // 1) 上流から生 JSON を取る
    let rawText: string;
    let rows: TimecardDailyRow[];
    try {
      // refresh=1 で ichiban の derived store を飛ばして CakePHP から引き直す
      // (rust-ichibanboshi#106 Phase 2)。取り込みは「今の打刻」を取るのが目的なので
      // キャッシュ命中で古い当月を掴まない
      // (勤怠 Worker は refresh=1 を受けて無視する — 常に CakePHP を読む)
      const upstream = await reader.read(`/api/kintai/daily?month=${encodeURIComponent(ym)}&refresh=1`);
      rawText = await upstream.text();
      if (!upstream.ok) {
        console.error(JSON.stringify({ kintai_fetch: "upstream-error", status: upstream.status }));
        return dvrJsonError(502, `勤怠 API が ${upstream.status} を返しました: ${rawText.slice(0, 200)}`);
      }
      const body = JSON.parse(rawText) as { rows?: unknown };
      if (!Array.isArray(body.rows)) {
        return dvrJsonError(502, "勤怠 API の応答に rows 配列がありません");
      }
      rows = body.rows as TimecardDailyRow[];
      // ichiban が足すキャッシュメタ (source / synced_at) は取得ごとに値が変わる。
      // R2 原本に残すと内容不変でも sha256 が毎回変わり raw の版が際限なく増える
      // ため、正規化して除いてから版管理に載せる (キー順は JSON.parse の挿入順 =
      // 上流の出現順が保存されるので、データ不変なら byte 不変)
      delete (body as Record<string, unknown>).source;
      delete (body as Record<string, unknown>).synced_at;
      rawText = JSON.stringify(body);
    } catch (err) {
      console.error(JSON.stringify({ kintai_fetch: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "勤怠 API の取得に失敗しました");
    }

    // 1.5) 打刻基準の日別サマリ (kosoku-daily) — **時間の出どころはこちらに統一する**
    // (2026-07-28 決定)。打刻から組んだ勤務は、長距離のように出発時と帰着時にしか
    // 打刻しない人で数日が 1 勤務になり、所定を超えた分が全部 時間外になる
    // (実測: 乗務員 1104 / 2026-04 で 8 日間 1 勤務・月の残業 321h04m)。
    //
    // **前月も取る** — 前月に始業して当月へ跨いだ勤務は、上流が始業日 (= 前月) の
    // 応答にしか入れないため。`kosokuPartsByDate` が当月に落ちる分だけ拾う。
    // 取れなければ null のまま = 従来どおり打刻から組む (取り込みを止めない)。
    const { shifts: kosokuShifts, unreadable: kosokuUnreadable } = await this.loadKosokuShifts(reader, [
      ym,
      prevYmOf(ym),
    ]);

    // 2) 所定労働時間・休日出勤の承認・社員のスコープ・夜勤者を D1 から引く
    const { schedules, approved, scopes, nightShift } = await this.loadKintaiInputs(record.compId, ym);
    const scopeOf = (driverCd: string) => scopes.get(driverCd) ?? { branchCode: null, jobName: null };
    const { summaries, warnings } = summarizeTimecardMonth(rows, {
      yearMonth: ym,
      dailyWorkMinutesFor: workScheduleMinutesResolver(schedules, scopes, ym),
      approvedHolidayWork: approved,
      // 職種は社員マスタの `employee_attrs.job_name` (対象月末時点)。未取り込みの社員は
      // null → 非事務職として扱われ、自主出勤の隔離も打刻エラーの判定も掛からない
      isClerical: (driverCd) => isClericalJob(scopeOf(driverCd).jobName),
      isNightShift: (driverCd) => nightShift.has(driverCd),
      // 当日 (JST) の未終業打刻を「退社打刻なし」にしないための基準 (nginx#780)
      today: formatJstDate(new Date()),
      // 上流が取れた時だけ渡す。**渡した月は全員ぶん kosoku 由来**になるので、
      // 同じ月の中で人によって出どころが変わることは無い (2026-07-28 決定)
      ...(kosokuShifts
        ? {
            kosokuPartsFor: (driverCd: string) => {
              const shifts = kosokuShifts.get(driverCd);
              return shifts ? kosokuPartsByDate(shifts, ym) : null;
            },
          }
        : {}),
    });
    if (!kosokuShifts) {
      warnings.push(
        "打刻基準の日別サマリ (kosoku-daily) が取れなかったため、時間は打刻から組んでいます"
        + " — 長距離のように運行単位でしか打刻しない乗務員は残業が過大に出ます。取り込み直してください",
      );
    }
    // ★ 「取れなかった」と**別の文言にする** (Refs #960)。応答自体は 200 で返って
    // きているので取り込み直しても直らない — 上流の応答の形が変わった (`drivers`
    // 配列でも `days` 配列でもない) のが原因で、直すのは上流側。同じ文言にすると
    // 「もう一度取り込む」という効かない処方へ読み手を送ることになる。
    else if (kosokuUnreadable) {
      warnings.push(
        "打刻基準の日別サマリ (kosoku-daily) の応答の形が読めなかったため、時間は打刻から組んでいます"
        + " — 長距離のように運行単位でしか打刻しない乗務員は残業が過大に出ます。"
        + "取り込み直しでは直りません (上流の応答の形が変わっています)",
      );
    }

    // 3) R2 へバージョン管理付きで保存
    const prefix = this.env.KINTAI_R2_PREFIX || "kintai";
    const paths = kintaiR2Paths(prefix, record.compId, year, month);
    const ts = restraintVersionTimestamp(new Date());
    let summariesWrote = 0;
    try {
      const rawResult = await this.putVersionedR2(
        bucket,
        paths.rawLatest,
        paths.rawVersion(ts),
        rawText,
        "application/json; charset=utf-8",
        ts,
      );
      if (rawResult.changed) await this.pruneRestraintVersions(bucket, paths.rawDir);
      await this.appendRestraintHistory(
        bucket,
        paths.rawHistory,
        restraintHistoryLine(
          ts,
          rawResult.changed ? "new-version" : "unchanged",
          rawResult.sha256,
          new TextEncoder().encode(rawText).byteLength,
        ),
      );
      const d1Entries: RestraintD1Entry[] = [];
      for (const summary of summaries) {
        const wrote = await this.putVersionedR2(
          bucket,
          paths.summaryLatest(summary.driverCd),
          paths.summaryVersion(summary.driverCd, ts),
          stableTimecardSummaryBody(record.compId, year, month, summary),
          "application/json; charset=utf-8",
          ts,
        );
        if (wrote.changed) {
          summariesWrote += 1;
          await this.pruneRestraintVersions(bucket, paths.summaryDir(summary.driverCd));
        }
        d1Entries.push({
          kind: "summary",
          summary,
          meta: { sha256: wrote.sha256, fetchedAt: wrote.fetchedAt, lastVerifiedAt: ts },
        });
      }
      await this.upsertRestraintSummariesD1(record.compId, "timecard", ym, d1Entries);
      // ここでの push は突合用のスナップショットとして残すだけ — wage-report の
      // timecard 側表示はもう読まない (#606-5、handleKintaiFetch の docstring参照)
      await this.pushRestraintSummariesToIchiban(record.compId, "timecard", ym, d1Entries);
    } catch (err) {
      console.error(JSON.stringify({ kintai_fetch: "r2-error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "勤怠データの保存に失敗しました");
    }

    // 4) 上流キャッシュの強制更新 (Refs #543 PR-3)。まず対象月 (+前月) を無効化し、
    // 取り込みが持っている最新の daily 本文だけ温め直す。kosoku は次の読みが
    // write-through で作り直す (二度取りしない)
    // キャッシュは操作者の email 単位 DO にあるので、ここで触れるのも操作者ぶん (Refs #554)
    const cache = await this.remoteUpstreamCache(record.viewerEmail);
    await this.invalidateKintaiUpstreamCache([ym, prevYmOf(ym)], "kintai-fetch", cache);
    await this.warmDailyCacheAfterIngest(reader, ym, rawText, etagBefore, cache);

    return Response.json({
      month: ym,
      rows: rows.length,
      drivers: summaries.length,
      summaries_updated: summariesWrote,
      fetched_at: ts,
      warnings,
    });
  }

  /**
   * POST /cron/restraint-sync — body {comp_id, month}。拘束サマリの写し
   * (R2 `kintai/` prefix) を無人で押し直す (Refs #606-6)。
   *
   * **処理は `handleKintaiFetch` をそのまま呼ぶだけ (変更しない)。** theearth
   * セッションを持たない synthetic record を組み立て (`parseCronCompMonthBody`)、
   * month を query string に載せ替えて渡す。`handleKintaiFetch` は `record.compId` / `record.viewerEmail`
   * しか読まない (theearth cookie には触れない R2-only 処理、Refs #606-6 調査済み)
   * ので、theearth ログインは不要。
   *
   * 認証は index.ts の `/kintai-relay/restraint-sync` 側 (`X-Alc-Proxy-Secret`) が
   * 持つ — この worker 自身からしか到達できない前提は `/cron/dtako` と同じ。
   *
   * **★ ここで押した写しは「表の数字」には出ない** (2026-08-03 決定、#606-5)。
   * `loadWageReportSource` の timecard 側は live-build (`buildKintaiSummariesLive`)
   * の成否だけで決まり、`summary/{driverCd}/latest.json` を読む経路は 1 本も無い
   * (`handleKintaiFetch` の docstring 参照)。
   *
   * **★★ ただし「表示に使われない」ではない。** 旧版のこの docstring は
   * 「表示に使われない / 同期が失敗しても画面は壊れない」と書いていたが、**広く
   * 読めすぎる誤りだった** (Refs #981 — この一文が起票時の影響評価を「限定的」に
   * 誤らせた)。実際にはこの同期が作る R2 `kintai/{compId}/{ym}/` の**月ディレクトリ
   * そのもの**に読み手が居る:
   *
   * - `handleArchiveMonths` が `kintai_months` として返し、`restraint-wage.vue` の
   *   **月タブの「タイムカード取り込み済み」バッジ** (`monthHasKintai`) /
   *   **同期状態表示の入力** (`theearthSyncState`) / **「温める」ボタンの対象月**
   *   (`warmTargetMonths`) になる
   * - `handleKintaiArchive` が `raw/` の**版一覧**と `history.jsonl` を返す
   *
   * ⇒ 表の金額・時間は動かないが、**月タブの見え方は動く。**
   */
  private async handleCronRestraintSync(request: Request): Promise<Response> {
    const parsed = await parseCronCompMonthBody(request, "/restraint-api/kintai/fetch");
    if (parsed instanceof Response) return parsed;
    return this.handleKintaiFetch(parsed.record, parsed.url);
  }

  /**
   * POST /cron/restraint-resummarize — body {comp_id, month}。theearth の拘束サマリを
   * R2 に保存済みの生 CSV から作り直す (Refs ohishi-exp/rust-ichibanboshi#322)。
   *
   * **処理は `handleArchiveResummarize` をそのまま呼ぶだけ (変更しない)。** 本体が読むのは
   * `record.compId` だけ (theearth cookie にも viewer にも触れない R2-only 処理) なので、
   * `handleCronRestraintSync` と同じ synthetic record で足りる。
   *
   * この DO は `scraper-comp-{comp}` なので、本体末尾の `invalidateKintaiUpstreamCache` が
   * 消すのはこの DO の上流キャッシュだけ — viewer 側の DO のキャッシュは消えない。
   */
  private async handleCronRestraintResummarize(request: Request): Promise<Response> {
    const parsed = await parseCronCompMonthBody(request, "/restraint-api/archive/resummarize");
    if (parsed instanceof Response) return parsed;
    return this.handleArchiveResummarize(parsed.record, parsed.url);
  }

  /**
   * POST /cron/driver-master — body {comp_id}。theearth の乗務員マスタ
   * (F-MMS0320) を全ページ読み、在籍者を alc の
   * `PUT /api/employees/bulk-by-code` へ流す (Refs ippoan/alc-app-s3#125)。
   *
   * ## なぜ 202 + alarm ではなく同期応答なのか
   *
   * `handleCronDtako` (読取日スクレイプ) は 1 社で数分かかるため 202 で受理して
   * DO の alarm で走らせるが、こちらは**一覧を数ページ読んで 1 回 PUT するだけ**で
   * 軽く、失敗しても次の cron (1 日 5 回) で回復する。`handleCronRestraintSync` と
   * 同じく同期で返し、呼び出し元 (cron dispatch / 手動 route) がその場で結果を読める形にする。
   *
   * ## ★ tenant は DTAKO_ACCOUNTS 由来のものしか使わない
   *
   * 書き先の `tenant_id` は `resolveAccount(comp_id)` が返す account のものだけ。
   * **request body の tenant_id は読まない** — 読むと comp_id を知っている呼び出し元が
   * 任意テナントへ書けてしまい、#434 の再現になる。
   *
   * ## 送る列 (意図的に絞る)
   *
   * 乗務員CD / 氏名 / nfc_id / 免許の交付日・有効期限だけ。免許証番号・住所・電話・
   * メールは `theearth-driver-master-client.ts` の時点で読んでいない。
   */
  private async handleCronDriverMaster(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; trigger?: unknown; license_mail?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    // 呼び出し元の札。**既定は manual** — cron 側だけが明示的に "cron" を送る
    // (既定を cron にすると、札を送り忘れた手動実行が cron の実績に化ける)。
    const trigger: "cron" | "manual" = body.trigger === "cron" ? "cron" : "manual";
    if (!compId) {
      return dvrJsonError(400, "comp_id は必須です");
    }
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    // 同一 comp_id への theearth 並行アクセスはセッションロックで hang/500 する。
    // 免許証の有効期限メール (1 日 1 回)。cron が JST 7 時の回にだけ札を付ける。
    const licenseMail = body.license_mail === "1";
    return this.enqueueScrape(() => this.runDriverMasterSync(account, trigger, licenseMail));
  }

  /**
   * 免許証の有効期限メールを 1 通送る (該当者 0 名でも、一覧を読めなかった回でも送る)。
   * 宛先・送り口は取り込み失敗のメールと同じ。**throw しない** (同期の結果を変えない)。
   */
  private async mailLicenseExpiry(compId: string, snapshot: LicenseExpirySnapshot | null): Promise<void> {
    const mail = buildLicenseExpiryEmail(compId, snapshot?.today ?? todayJst(new Date()), snapshot, snapshot?.limit);
    await sendScrapeAlertEmail(scrapeAlertEmailDeps(this.env), mail.subject, mail.body, {
      license_expiry_mail: compId,
    });
  }

  /**
   * 直近 1 回の結末を DO storage に 1 件だけ残す。
   *
   * ★ **書けなくても同期の結果は変えない。** 記録は後から確かめるためのもので、
   * 記録の失敗で取り込みの成否をひっくり返さない (ただし黙らせない)。
   */
  private async putDriverMasterLastRun(record: DriverMasterLastRun): Promise<void> {
    try {
      await this.ctx.storage.put(DRIVER_MASTER_LAST_RUN_KEY, record);
    } catch (err) {
      console.warn(
        JSON.stringify({
          driver_master_last_run: "put_failed",
          comp_id: record.comp_id,
          error: describeUnknownError(err),
        }),
      );
    }
  }

  /** 免許証の有効期限の一覧を 1 件だけ残す。**書けなくても同期の結果は変えない** (`putDriverMasterLastRun` と同じ)。 */
  private async putLicenseExpiryLast(snapshot: LicenseExpirySnapshot): Promise<void> {
    try {
      await this.ctx.storage.put(LICENSE_EXPIRY_LAST_KEY, snapshot);
    } catch (err) {
      console.warn(JSON.stringify({ license_expiry_last: "put_failed", error: describeUnknownError(err) }));
    }
  }

  /**
   * POST /cron/license-expiry — body `{comp_id, send?: "1"}`。免許証の有効期限の一覧を返す手動の口
   * (relay の `/kintai-relay/license-expiry` = MCP と、画面の `/restraint-api/license-expiry*` が使う)。
   *
   * - 既定 (send なし) は**直近の同期が残した一覧を返すだけ** — theearth にはログインしない
   * - `send: "1"` は乗務員マスタ同期を 1 回走らせて (cron と同じ `runDriverMasterSync`)、毎朝 7 時と同じ
   *   1 通を今すぐ送る。theearth の一覧を読み直すので一覧も最新になる
   * - `refresh: "1"` は同期を 1 回走らせて一覧を読み直すだけ (メールは送らない)
   */
  private async handleCronLicenseExpiry(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; send?: unknown; refresh?: unknown; until?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const send = body.send === "1";
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) return dvrJsonError(400, "comp_id は必須です");
    // 任意の期限 (YYYY-MM-DD)。未指定は 1 か月 (ユーザー指示 2026-12-12「任意の期限で点検」)
    const until = parseLicenseUntil(body.until);
    if (until !== null && typeof until === "object") return dvrJsonError(400, until.error);
    // 残った一覧を「今日」基準・指定の期限で振り分け直して返す。drivers の無い古い一覧はそのまま (期限は変えられない)
    const view = (snap: LicenseExpirySnapshot | null) =>
      withoutDrivers(snap ? (reselectLicenseExpiry(snap, until, new Date()) ?? snap) : null);
    if (!send && body.refresh !== "1") {
      const last = (await this.ctx.storage.get<LicenseExpirySnapshot>(LICENSE_EXPIRY_LAST_KEY)) ?? null;
      return Response.json({ ok: true, comp_id: compId, mail_attempted: false, license_expiry: view(last) });
    }
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    // send: 同期 + 1 通。refresh: 同期だけ (theearth の一覧を読み直して残し直す。メールは送らない)
    const res = await this.enqueueScrape(() => this.runDriverMasterSync(account, "manual", send, until));
    const sync = (await res.json()) as { error?: string };
    // 同期が落ちたら一覧は前回のものを返す (無ければ null)。send なら「確認できず」の 1 通は送っている
    const last = (await this.ctx.storage.get<LicenseExpirySnapshot>(LICENSE_EXPIRY_LAST_KEY)) ?? null;
    return Response.json(
      {
        ok: res.ok,
        comp_id: compId,
        // 送信は best-effort (届いたかは分からない) ので「送った」とは書かない
        mail_attempted: send,
        license_expiry: view(last),
        ...(res.ok ? {} : { error: sync.error ?? `乗務員マスタ同期が HTTP ${res.status}` }),
      },
      { status: res.ok ? 200 : 502 },
    );
  }

  /** 乗務員マスタ同期の本体 (`scrapeQueue` の直列化の中でだけ呼ばれる)。 */
  private async runDriverMasterSync(
    account: DtakoAccountRaw,
    trigger: "cron" | "manual" = "manual",
    licenseMail = false,
    /** 今すぐ送る 1 通の期限 (画面・MCP の until)。null は 1 か月 (毎朝の cron と同じ)。 */
    licenseUntil: string | null = null,
  ): Promise<Response> {
    const startedAt = new Date().toISOString();
    const jobState = this.makeTheearthLoginJobState();
    const base = { driver_master_sync: "", comp_id: account.comp_id };
    // ★ 失敗応答にも件数を載せるため try の外で数える。2026-09-02 の 400
    // (`items が不正です`) は「0 件だったのか 500 件超だったのか」が応答から
    // 分からず、切り分けにもう 1 往復かかった。
    let rowCount: number | null = null;
    let itemCount: number | null = null;
    let chunkCount: number | null = null;
    // 退職者も送る (ユーザー指示 2026-09-02)。**何名が退職者だったかは応答に残す** —
    // 送る/送らないを変えても「静かに減らさない」方針は変えない。
    let retiredCount: number | null = null;
    // 一番星の退職日の突き合わせ (binding が無い staging は null のまま)
    let retireDates:
      | {
          matched: number;
          retired: number;
          name_mismatch: string[];
          /** theearth に居ない社員の分として送った件数・上限で落とした件数・alc で変わった件数 */
          outside: number;
          outside_dropped: number;
          outside_updated: number | null;
        }
      | { error: string }
      | null = null;
    // theearth に居ない社員の退職日 (最後のチャンクに `retire_dates` として載せる)
    let outside: RetireDateOnlyItem[] = [];
    try {
      const rpc = requireAlcTenantForwarder(this.env.AUTH_WORKER_RPC);
      const rows = await this.withTheearthLoginSession(account, jobState, (jar) => fetchDriverMaster(jar));
      rowCount = rows.length;
      retiredCount = countRetired(rows);
      let items = toUpsertItems(rows);
      // 一番星の退職日を載せる (binding の在る本番だけ)。**取れなくても同期は止めない** —
      // 退職日を付けない item は alc が退職日を触らないので、前回までの値が残るだけ。
      if (this.env.ICHIBAN_DB) {
        try {
          let ichiban = await fetchIchibanEmployees(this.env.ICHIBAN_DB);
          // 部門名が取れなくても退職日は送る (部門を付けない社員は alc が今の部門を保つ)
          try {
            ichiban = withDepartments(ichiban, await fetchIchibanDepartments(this.env.ICHIBAN_DB));
          } catch (err) {
            console.warn(
              JSON.stringify({ ...base, driver_master_sync: "departments_failed", error: describeUnknownError(err) }),
            );
          }
          const attached = attachRetireDates(items, ichiban);
          items = attached.items;
          const allOutside = retireDatesOutsideItems(items, ichiban);
          outside = allOutside.slice(0, MAX_RETIRE_DATE_ONLY_ITEMS);
          retireDates = {
            matched: attached.matched,
            retired: attached.retired,
            name_mismatch: attached.name_mismatch,
            outside: outside.length,
            outside_dropped: allOutside.length - outside.length,
            outside_updated: null,
          };
        } catch (err) {
          retireDates = { error: describeUnknownError(err) };
          console.warn(JSON.stringify({ ...base, driver_master_sync: "retire_dates_failed", error: retireDates.error }));
        }
      }
      itemCount = items.length;
      // 免許証の有効期限は毎回判定して 1 件だけ残す (画面・MCP が読む)。メールは札のある回だけ。
      // alc へ書く前に済ませる — 書き込みが落ちても theearth の一覧は読めているので、お知らせは出せる。
      const now = new Date();
      const retiredCodes = new Set(rows.filter(isRetiredDriver).map((r) => r.driverCd.trim()));
      const licenseExpiry = buildLicenseExpirySnapshot(licenseDriversOf(items, retiredCodes, todayJst(now)), now);
      await this.putLicenseExpiryLast(licenseExpiry);
      if (licenseMail) {
        await this.mailLicenseExpiry(
          account.comp_id,
          licenseUntil ? reselectLicenseExpiry(licenseExpiry, licenseUntil, now) : licenseExpiry,
        );
        licenseMail = false;
      }
      const chunks = chunkUpsertItems(items);
      chunkCount = chunks.length;
      // 送るものが無いまま PUT すると上流が 400 (`items が不正です`) を返し、
      // 件数超過と同じ本文になる。**ここで名指しして止める** — 一覧は読めたのに
      // 在籍者が 0 件というのは、退職判定かページ解析が壊れた側の疑い。
      if (chunks.length === 0) {
        throw new Error(
          `theearth の乗務員マスタに送れる在籍者が 1 件もありません ` +
            `(rows=${rows.length} items=0) — 一覧の解析か退職者判定を疑ってください`,
        );
      }
      const results: DriverMasterUpsertResult[] = [];
      for (const [index, chunk] of chunks.entries()) {
        // 上流は 1 リクエスト MAX_BULK_UPSERT_ITEMS 件まで。**逐次で送る** —
        // 同じ tenant の employees を並列 upsert すると一意制約で競合しうる。
        // 途中で失敗した場合、前のチャンクは書き込み済みのまま残るが、
        // upsert なので次回の同期がそのまま上書きして収束する。
        // 分割が要らなかった回は**文言を変えない** — 「(1/1)」が付くだけで、
        // 既存の診断 (ログ grep / 呼び出し元の突合) が空振りする。
        const label =
          chunks.length === 1
            ? "alc employees bulk-by-code"
            : `alc employees bulk-by-code (${index + 1}/${chunks.length}, ${chunk.length} 件)`;
        const text = unwrapAlcTenantData(
          label,
          await rpc.forwardAlcTenantData({
            tenantId: account.tenant_id,
            path: "/api/employees/bulk-by-code",
            method: "PUT",
            // theearth に居ない社員の退職日は最後のチャンクに 1 回だけ載せる
            body: JSON.stringify(
              index === chunks.length - 1 && outside.length > 0 ? { items: chunk, retire_dates: outside } : { items: chunk },
            ),
            contentType: "application/json",
          }),
        );
        results.push(parseDriverMasterUpsertResult(text));
        if (index === chunks.length - 1 && retireDates && "outside" in retireDates && outside.length > 0) {
          retireDates.outside_updated = readRetireDatesUpdated(text);
        }
      }
      const result = mergeUpsertResults(results);
      const log = {
        ...base,
        driver_master_sync: "done",
        rows: rows.length,
        items: items.length,
        retired: retiredCount,
        retire_dates: retireDates,
        chunks: chunks.length,
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
        unreadable: result.unreadable,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      };
      // ★ skipped が空でない / 応答が読めなかった、のどちらかなら warn。上流が
      // 受け取らなかった乗務員が居ることを「0 件だった」と同じ静かさで流さない。
      if (result.skipped.length > 0 || result.unreadable !== null) {
        console.warn(JSON.stringify({ ...log, driver_master_sync: "done_with_warnings" }));
      } else {
        console.log(JSON.stringify(log));
      }
      await this.putDriverMasterLastRun({
        comp_id: account.comp_id,
        trigger,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        ok: true,
        rows: rows.length,
        items: items.length,
        retired: retiredCount,
        chunks: chunks.length,
        created: result.created,
        updated: result.updated,
        skipped: result.skipped.length,
        error: null,
      });
      return Response.json({
        ok: true,
        comp_id: account.comp_id,
        rows: rows.length,
        items: items.length,
        retired: retiredCount,
        retire_dates: retireDates,
        chunks: chunks.length,
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
        unreadable: result.unreadable,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
        license_expiry: withoutDrivers(licenseExpiry),
      });
    } catch (err) {
      const message = describeUnknownError(err);
      // 一覧を読む前に落ちた回も「確認できず」を送る (来ないメールを「該当者なし」と読ませない)。
      if (licenseMail) await this.mailLicenseExpiry(account.comp_id, null);
      console.error(
        JSON.stringify({
          ...base,
          driver_master_sync: "failed",
          rows: rowCount,
          items: itemCount,
          retired: retiredCount,
          chunks: chunkCount,
          error: message,
        }),
      );
      await this.putDriverMasterLastRun({
        comp_id: account.comp_id,
        trigger,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        ok: false,
        rows: rowCount,
        items: itemCount,
        retired: retiredCount,
        chunks: chunkCount,
        created: null,
        updated: null,
        skipped: null,
        error: message,
      });
      return Response.json(
        {
          ok: false,
          comp_id: account.comp_id,
          // ★ どこまで進んだかを応答に残す。null なら theearth の一覧を読む前に
          // 落ちたということで、上流 (alc) は 1 度も叩いていない。
          rows: rowCount,
          items: itemCount,
          retired: retiredCount,
          chunks: chunkCount,
          error: message,
        },
        { status: 502 },
      );
    }
  }

  /**
   * POST /cron/dvr — body {comp_id}。theearth の DVR (ドラレコ映像) 通知を
   * rust-alc-api へ取り込む (Refs #1094)。**10 分おき**の無人実行。
   *
   * ## なぜ既存の scraper-comp DO に相乗りするのか
   *
   * theearth は同一アカウントの同時ログインを許さない (ライセンス数超過で既存
   * セッションを kick する、`theearth-session.ts` の doc comment / Refs #233)。
   * DVR cron は `DTAKO_ACCOUNTS` の service account で入るので、別 DO を立てると
   * **既存の dtako scrape cron と同じアカウントで 2 セッションになり互いに蹴り合う**。
   * `/dvr-api/*` (ブラウザ経路) の DO は**人間の利用者ごと**の別インスタンスで、
   * credential も毎リクエスト body 由来 — 無人 cron からは使わない。
   *
   * ## 同期応答
   *
   * `handleCronDriverMaster` と同じ理由で 202 + alarm にしない — 通知一覧を 1 回
   * 読んで最大 `DVR_MAX_FILES_PER_RUN` 件を流すだけで、失敗しても 10 分後の cron が
   * 続きを引く (未取得ぶんは rust 側が `pending` として持っている)。
   *
   * ## ★ tenant は DTAKO_ACCOUNTS 由来のものしか使わない
   *
   * `resolveAccount(comp_id)` が返す `tenant_id` だけを `X-Tenant-ID` に載せる。
   * **request body の tenant_id は読まない** — 読むと comp_id を知っている呼び出し元が
   * 任意テナントへ書けてしまう (Refs ippoan/rust-alc-api#434)。
   */
  /**
   * POST /cron/vehicle-state — body `{comp_id}`。10 分おきの車輌動態取り込み (Refs #1098)。
   *
   * 旧 pipeline (外部 VPS 上のヘッドレス Chrome) を relay へ寄せた移行先。
   * **設定が 1 つでも欠けたら fail-closed で止める** — 部分的に動いて「毎回成功して
   * いるのに画面が更新されない」状態を作らない。
   */
  private async handleCronVehicleState(request: Request): Promise<Response> {
    let body: { comp_id?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) {
      return dvrJsonError(400, "comp_id は必須です");
    }
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    // ★ **binding が張られていないなら黙って 0 件にしない** — named environment で
    // `entrypoint = "InternalEntrypoint"` を宣言し忘れると、10 分おきに取得だけして
    // 捨てる状態になる (Refs #1094 の「named env の binding は別 service を指す」)。
    let rpc: AlcTenantDataForwarder;
    try {
      rpc = requireAlcTenantForwarder(this.env.AUTH_WORKER_RPC);
    } catch (err) {
      return Response.json({ error: describeUnknownError(err) }, { status: 503 });
    }
    // 同一 comp_id への theearth 並行アクセスはセッションロックで hang/500 する。
    // 既存の dtako scrape / DVR / 乗務員マスタ同期と同じキューに載せて直列化する。
    return this.enqueueScrape(() => this.runVehicleStateCron(account, rpc));
  }

  /**
   * 直近 1 回の車輌動態 cron の結末を DO storage に 1 件だけ残す。
   *
   * ★ **書けなくても取り込みの結果は変えない** (`putDvrLastRun` と同じ)。
   */
  private async putVehicleStateLastRun(record: VehicleStateCronLastRun): Promise<void> {
    try {
      await this.ctx.storage.put(VEHICLE_STATE_LAST_RUN_KEY, record);
    } catch (err) {
      console.warn(
        JSON.stringify({
          vehicle_state_last_run: "put_failed",
          comp_id: record.comp_id,
          error: describeUnknownError(err),
        }),
      );
    }
  }

  /** 帰着予定の 10 分 tick (`return-watch.ts`)。監視対象が無ければ D1 に車両の写しを置くだけ。 */
  private async refreshReturnWatch(compId: string, rows: Record<string, unknown>[]): Promise<void> {
    if (!this.env.DTAKO_DB) return;
    try {
      const result = await refreshReturnWatches(
        {
          db: this.env.DTAKO_DB as unknown as ReturnWatchDb,
          fetchIchiban: (path) => this.fetchIchibanJson(path),
          geocode: (area) => geocodeArea(area, (u, init) => fetch(u, init)),
          notify: (text) => this.sendReturnEtaText(text),
        },
        compId,
        rows.map(mapVehicleStateRow),
        new Date(),
      );
      if (result.watched > 0 || result.errors.length > 0) {
        console.log(JSON.stringify({ return_watch: "refreshed", comp_id: compId, ...result }));
      }
    } catch (err) {
      console.error(JSON.stringify({ return_watch: "failed", comp_id: compId, error: describeUnknownError(err) }));
    }
    // 今日だけ 1 時間ごとの 1 台 1 通。推定を出し直した後に送る (送れなかった台は次の tick でやり直す)。
    try {
      const hourly = await sendHourlyIfDue(
        this.env.DTAKO_DB as unknown as ReturnWatchDb,
        compId,
        new Date(),
        (text) => this.sendReturnEtaText(text),
      );
      if (hourly.sent > 0 || hourly.errors.length > 0) {
        console.log(JSON.stringify({ return_eta_hourly: "done", comp_id: compId, ...hourly }));
      }
    } catch (err) {
      console.error(JSON.stringify({ return_eta_hourly: "not_sent", comp_id: compId, error: describeUnknownError(err) }));
    }
  }

  /** 帰着予定の一番星 (運転日報明細) を引く。10 分 tick とモーダルの共通部分。 */
  private async fetchIchibanJson(path: string): Promise<unknown> {
    const ichiban = this.env.ICHIBAN_DB;
    if (!ichiban) throw new Error("ICHIBAN_DB binding が未設定です");
    const res = await ichiban.fetch(new Request(`https://ichiban${path}`));
    if (!res.ok) throw new Error(`一番星が HTTP ${res.status} を返しました`);
    return res.json();
  }

  /** 帰着予定の通知を 1 通。宛先未設定・secret 未設定は投げる (呼び手が記録する)。 */
  private async sendReturnEtaText(text: string): Promise<void> {
    const target = resolveLineworksTargetVar(this.env.RETURN_ETA_TARGET, RETURN_ETA_TARGET_VAR, "帰着予定の通知");
    if (!target.ok) throw new Error(target.error);
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) throw new Error("INTERNAL_SHARED_SECRET 未設定のため帰着予定の通知を送っていません");
    await sendLineworksTextViaAlcInternalProxy(
      { sharedSecret, destination: target.destination, text },
      this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
    );
  }

  /** 毎朝の一覧 (`RETURN_ETA_DAILY_CRON`)。 */
  private async handleCronReturnEtaDaily(request: Request): Promise<Response> {
    let body: { comp_id?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) return dvrJsonError(400, "comp_id は必須です");
    return this.sendReturnEtaDaily(compId, "cron");
  }

  /**
   * 週 1 の車両点検メール (`vehicle-health-report.ts`)。body は `{comp_id, send}` (`send` は "1" で送る)。
   * tenant は `DTAKO_ACCOUNTS` の値だけ (body からは作らない)。応答は一覧そのもの (`mail_attempted` つき)。
   * 送信は取り込み失敗メールと同じ宛先 (KV `scrape_alert_email`) へ best-effort。
   */
  private async handleCronVehicleHealth(request: Request): Promise<Response> {
    let body: { comp_id?: unknown; send?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) return dvrJsonError(400, "comp_id は必須です");
    return this.runVehicleHealth(compId, body.send === "1");
  }

  /**
   * 一覧を組み、`send` なら取り込み失敗メールと同じ宛先へ送る。cron・手動の口 (`/cron/vehicle-health`) と
   * 画面 (`/restraint-api/vehicle-health`・`/notify`。comp は viewer 認可の record.compId だけ) の共通部分。
   */
  private async runVehicleHealth(compId: string, send: boolean): Promise<Response> {
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    let report: VehicleHealthReport;
    try {
      const rpc = requireAlcTenantForwarder(this.env.AUTH_WORKER_RPC);
      report = await loadVehicleHealthReport(rpc, account.tenant_id, new Date());
    } catch (err) {
      const error = describeUnknownError(err);
      console.error(JSON.stringify({ vehicle_health: "failed", comp_id: compId, error }));
      return Response.json({ ok: false, comp_id: compId, error }, { status: 502 });
    }
    if (send) {
      const mail = buildVehicleHealthMail(report);
      await sendScrapeAlertEmail(scrapeAlertEmailDeps(this.env), mail.subject, mail.body, {
        vehicle_health: "mail",
        comp_id: compId,
      });
    }
    console.log(JSON.stringify({ vehicle_health: "done", comp_id: compId, mail_attempted: send, rows: report.rows.length, stale: report.stale }));
    // 送信は best-effort (届いたかは分からない) ので「送った」とは書かない
    return Response.json({ ok: true, comp_id: compId, mail_attempted: send, ...report });
  }

  /** 監視中の一覧を 1 通送る。毎朝の cron と画面の「今すぐ送る」の共通部分。監視中が 0 台なら送らない。 */
  private async sendReturnEtaDaily(compId: string, origin: "cron" | "manual"): Promise<Response> {
    if (!this.env.DTAKO_DB) return dvrJsonError(503, "DTAKO_DB が未設定です");
    const now = new Date();
    const watches = await listActiveWatches(this.env.DTAKO_DB as unknown as ReturnWatchDb, compId);
    if (watches.length === 0) {
      return Response.json({ ok: true, comp_id: compId, sent: false, watches: 0 });
    }
    try {
      await this.sendReturnEtaText(buildDailyMessage(watches, now));
    } catch (err) {
      const error = describeUnknownError(err);
      console.error(JSON.stringify({ return_eta_daily: "not_sent", origin, comp_id: compId, error }));
      return Response.json({ ok: false, comp_id: compId, error }, { status: 502 });
    }
    console.log(JSON.stringify({ return_eta_daily: "sent", origin, comp_id: compId, watches: watches.length }));
    return Response.json({ ok: true, comp_id: compId, sent: true, watches: watches.length });
  }

  /**
   * POST /cron/print-docs — body `{comp_id}`。読取済み運行の日報・ETC 明細 PDF を alc へ送る
   * (Refs ippoan/alc-app#1191)。tenant は `DTAKO_ACCOUNTS` の値だけ (body からは作らない)。
   * binding が無いときは黙って 0 件にせず 503 (`handleCronVehicleState` と同じ)。
   */
  private async handleCronPrintDocs(request: Request): Promise<Response> {
    let body: { comp_id?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) return dvrJsonError(400, "comp_id は必須です");
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    let rpc: AlcTenantDataForwarder;
    try {
      rpc = requireAlcTenantForwarder(this.env.AUTH_WORKER_RPC);
    } catch (err) {
      return Response.json({ error: describeUnknownError(err) }, { status: 503 });
    }
    // 動態の取り込みと同じキュー・同じログインのキャッシュ (theearth は同時ログインを許さない)。
    return this.enqueueScrape(() => this.runPrintDocsCron(account, rpc));
  }

  /** 印刷用 PDF 取得の本体 (`scrapeQueue` の直列化の中でだけ呼ばれる)。
   * どれを送るか・何を送るかは `print-docs.ts` の `runPrintDocs`。ここは theearth と alc の配線だけ。 */
  private async runPrintDocsCron(
    account: DtakoAccountRaw,
    rpc: AlcTenantDataForwarder,
  ): Promise<Response> {
    const startedAt = new Date();
    const jobState = this.makeTheearthLoginJobState();
    const [storedMemo, previous] = await Promise.all([
      this.ctx.storage.get<PrintDocsMemo>(PRINT_DOCS_MEMO_KEY),
      this.ctx.storage.get<PrintDocsCronLastRun>(PRINT_DOCS_LAST_RUN_KEY),
    ]);
    const result = await runPrintDocs(
      {
        fetchOperations: (ranges) =>
          this.withTheearthLoginSession(account, jobState, (jar) =>
            fetchReadOperations(jar, ranges.readDate, ranges.window, fetch),
          ),
        // ETC の利用がある運行だけが F-NRS1030 の一覧に出る (0 件の運行は行が無い)。
        fetchEtcOperationNos: (ranges) =>
          this.withTheearthLoginSession(account, jobState, async (jar) =>
            new Set((await harvestEtcUsageReport(jar, ranges.window)).map((r) => r.operationNo)),
          ),
        fetchPdf: (operation, kind) =>
          this.withTheearthLoginSession(account, jobState, (jar) =>
            kind === "daily"
              ? fetchDailyReportPdf(jar, { rows: [operation] })
              : fetchEtcUsageReportPdf(jar, { rows: [operation] }),
          ),
        send: async (body) => {
          // ★ tenant は `DTAKO_ACCOUNTS` の値 (theearth の応答からも body からも作らない)。
          const res = await rpc.forwardAlcTenantData({
            tenantId: account.tenant_id,
            path: PRINT_DOCS_ALC_PATH,
            method: "POST",
            body,
            contentType: "application/json",
          });
          unwrapAlcTenantData("alc print-docs", res);
        },
      },
      startedAt,
      storedMemo,
    );
    // 覚えは送れた分だけ増えている。書けなくても結末は変えない (次の tick で二重送信になりうるので warn)。
    try {
      await this.ctx.storage.put(PRINT_DOCS_MEMO_KEY, result.memo);
    } catch (err) {
      console.warn(JSON.stringify({ print_docs_memo: "put_failed", comp_id: account.comp_id, error: describeUnknownError(err) }));
    }
    const ok = result.error === null;
    const finishedAt = new Date().toISOString();
    const { memo: _memo, ...counts } = result;
    const record: PrintDocsCronLastRun = {
      comp_id: account.comp_id,
      started_at: startedAt.toISOString(),
      finished_at: finishedAt,
      ok,
      last_success_at: ok ? finishedAt : (previous?.last_success_at ?? null),
      ...counts,
    };
    try {
      await this.ctx.storage.put(PRINT_DOCS_LAST_RUN_KEY, record);
    } catch (err) {
      console.warn(JSON.stringify({ print_docs_last_run: "put_failed", comp_id: account.comp_id, error: describeUnknownError(err) }));
    }
    // ログに運行NO・氏名は出さない (件数と文面だけ。文面は runPrintDocs が伏せてある)。
    const line = JSON.stringify({
      print_docs_cron: ok ? "done" : "failed",
      ...record,
      theearth_logins: jobState.logins.length,
      theearth_kicked: jobState.logins.some((l) => l.kicked),
    });
    if (ok) console.log(line);
    else console.error(line);
    return Response.json(
      { ...record, theearth_logins: jobState.logins.length },
      { status: ok ? 200 : 502 },
    );
  }

  /** 車輌動態取り込みの本体 (`scrapeQueue` の直列化の中でだけ呼ばれる)。 */
  private async runVehicleStateCron(
    account: DtakoAccountRaw,
    rpc: AlcTenantDataForwarder,
  ): Promise<Response> {
    const startedAt = new Date().toISOString();
    const jobState = this.makeTheearthLoginJobState();
    const base = { vehicle_state_cron: "", comp_id: account.comp_id };

    const previous = await this.ctx.storage.get<VehicleStateCronLastRun>(
      VEHICLE_STATE_LAST_RUN_KEY,
    );
    const lastSuccessAt = previous?.last_success_at ?? null;

    // ★ 失敗応答にも「どこまで進んだか」を載せるため try の外で数える
    // (`runDvrCron` と同じ理由)。null は「そこまで到達していない」。
    let vehicles: number | null = null;
    let outcome: DtakoLogsBulkOutcome | null = null;

    try {
      // **射影版 (`getVehicleStates`) を使わない。** 送るのは生レコードで、理由は
      // `vehicle-state-ingest.ts` の doc (57 フィールドの受け手 + DDMM の INTEGER 列)。
      const rows = await this.withTheearthLoginSession(account, jobState, (jar) =>
        getVehicleStatesRaw(jar, VEHICLE_STATE_ALL_BRANCHES),
      );
      vehicles = rows.length;
      // ★ tenant は **`DTAKO_ACCOUNTS` の値**。theearth の応答からも呼び出し元の body
      // からも作らない (comp_id を知っている者が任意テナントへ書ける形にしない、
      // Refs ippoan/rust-alc-api#434)。
      outcome = await ingestVehicleStates({ tenantId: account.tenant_id, rows }, rpc);
      // 帰着予定の再計算は取り込みの後ろ。**ここの失敗で取り込みの結末を変えない**
      // (`refreshReturnWatches` は投げない。結果はログだけ)。
      await this.refreshReturnWatch(account.comp_id, rows);

      const finishedAt = new Date().toISOString();
      console.log(
        JSON.stringify({
          ...base,
          vehicle_state_cron: "done",
          vehicles,
          records_added: outcome.recordsAdded,
          total_records: outcome.totalRecords,
          theearth_logins: jobState.logins.length,
          theearth_kicked: jobState.logins.some((l) => l.kicked),
        }),
      );
      await this.putVehicleStateLastRun({
        comp_id: account.comp_id,
        started_at: startedAt,
        finished_at: finishedAt,
        ok: true,
        last_success_at: finishedAt,
        vehicles,
        records_added: outcome.recordsAdded,
        total_records: outcome.totalRecords,
        error: null,
      });
      return Response.json({
        ok: true,
        comp_id: account.comp_id,
        vehicles,
        records_added: outcome.recordsAdded,
        total_records: outcome.totalRecords,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      });
    } catch (err) {
      const message = describeUnknownError(err);
      console.error(
        JSON.stringify({ ...base, vehicle_state_cron: "failed", vehicles, error: message }),
      );
      await this.putVehicleStateLastRun({
        comp_id: account.comp_id,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        ok: false,
        last_success_at: lastSuccessAt,
        vehicles,
        records_added: null,
        total_records: null,
        error: message,
      });
      return Response.json(
        { ok: false, comp_id: account.comp_id, vehicles, error: message },
        { status: 502 },
      );
    }
  }

  private async handleCronDvr(request: Request): Promise<Response> {
    let body: { comp_id?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id.trim() : "";
    if (!compId) {
      return dvrJsonError(400, "comp_id は必須です");
    }
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) {
      return Response.json(
        { error: "INTERNAL_SHARED_SECRET 未設定のため DVR を alc へ投入できません" },
        { status: 503 },
      );
    }
    // 同一 comp_id への theearth 並行アクセスはセッションロックで hang/500 する。
    // 既存の dtako scrape / 乗務員マスタ同期と同じキューに載せて直列化する。
    return this.enqueueScrape(() => this.runDvrCron(account, sharedSecret));
  }

  /**
   * 直近 1 回の DVR cron の結末を DO storage に 1 件だけ残す。
   *
   * ★ **書けなくても取り込みの結果は変えない** (`putDriverMasterLastRun` と同じ)。
   * 記録は後から確かめるためのもので、記録の失敗で取り込みの成否をひっくり返さない
   * (ただし黙らせない)。
   */
  private async putDvrLastRun(record: DvrCronLastRun): Promise<void> {
    try {
      await this.ctx.storage.put(DVR_LAST_RUN_KEY, record);
    } catch (err) {
      console.warn(
        JSON.stringify({
          dvr_last_run: "put_failed",
          comp_id: record.comp_id,
          error: describeUnknownError(err),
        }),
      );
    }
  }

  /** DVR 取り込みの本体 (`scrapeQueue` の直列化の中でだけ呼ばれる)。 */
  private async runDvrCron(account: DtakoAccountRaw, sharedSecret: string): Promise<Response> {
    const startedAt = new Date().toISOString();
    const jobState = this.makeTheearthLoginJobState();
    const authFetch = this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER);
    const base = { dvr_cron: "", comp_id: account.comp_id };

    const previous = await this.ctx.storage.get<DvrCronLastRun>(DVR_LAST_RUN_KEY);
    const lastSuccessAt = previous?.last_success_at ?? null;
    const staleness = judgeDvrStaleness(lastSuccessAt, new Date(), DVR_STALE_ALERT_HOURS);
    if (staleness.stale) {
      // ★ 無音故障。**通知は出さない** (後続 PR) — Tail Worker / Workers Logs から
      // 読める形にするところまでがこの PR の範囲 (Refs #1094 の設計注意 8)。
      console.error(
        JSON.stringify({
          ...base,
          dvr_cron: "stale",
          hours_since_last_success: staleness.hoursSinceLastSuccess,
          threshold_hours: DVR_STALE_ALERT_HOURS,
        }),
      );
    }

    // ★ 失敗応答にも「どこまで進んだか」を載せるため try の外で数える
    // (`runDriverMasterSync` と同じ理由)。null は「そこまで到達していない」。
    let notificationCount: number | null = null;
    let inWindow: number | null = null;
    let undated: number | null = null;
    let unusable: number | null = null;
    let inserted: number | null = null;
    let skippedCount: number | null = null;
    let pendingCount: number | null = null;
    let requested: number | null = null;

    try {
      const notifications = await this.withTheearthLoginSession(account, jobState, (jar) =>
        getDvrNotifications(jar),
      );
      notificationCount = notifications.length;
      const windowed = selectRecentDvrNotifications(
        notifications,
        new Date(),
        DVR_NOTIFICATION_WINDOW_HOURS,
      );
      inWindow = windowed.recent.length;
      undated = windowed.undated;
      const built = toDvrIngestItems(windowed.recent);
      unusable = built.unusable;

      const ingest = await postDvrNotifications(
        { sharedSecret, tenantId: account.tenant_id, items: built.items },
        authFetch,
      );
      inserted = ingest.inserted;
      skippedCount = ingest.skipped;
      pendingCount = ingest.pending.length;

      const plan = planDvrFileWork(ingest.pending, windowed.recent, DVR_MAX_FILES_PER_RUN);

      // まだ車両にしか無いものは**まとめて 1 回**転送要求する
      // (`Request_DvrFileTransfer_MultiTarget`)。1 件ずつ N 回叩かない。
      // 要求は非同期で、次回以降の cron で receiveState が ready に変わる。
      requested = plan.toRequest.length;
      if (plan.toRequest.length > 0) {
        await this.withTheearthLoginSession(account, jobState, (jar) =>
          requestDvrFileTransferMulti(
            jar,
            plan.toRequest.map((row) => row.serial_no),
            plan.toRequest.map((row) => row.file_name),
          ),
        );
      }

      const stored: Array<{ id: string; file_status: string | null; size: number | null; r2_key: string | null }> = [];
      const failed: Array<{ id: string; error: string }> = [];
      // ★ **逐次で回す** (`Promise.all` にしない)。forward 先の auth-worker が
      // `alc-internal-proxy` で body を `arrayBuffer()` に読み切るので、並列にすると
      // **同時に持つバッファが件数ぶん**になる (1 件最大 32MB × Worker のメモリ 128MB)。
      // theearth 側も同一アカウントの並行アクセスでセッションが競合する。
      for (const row of plan.ready) {
        // 1 件の失敗で残りを止めない — 落ちた行は rust 側に `pending` のまま残るので
        // 次回の cron が引き直す (`runDriverMasterForComps` と同じ流儀)。
        try {
          const result = await this.withTheearthLoginSession(account, jobState, async (jar) => {
            const target = await requestDvrDownloadPath(jar, row.serial_no, row.file_name);
            // **DO では `arrayBuffer()` に読み切らない**ので、relay 側はファイル全体を
            // 持たない (auth-worker は forward 前に 1 度バッファする — end-to-end の
            // ストリーミングではない。`DvrFileIngestInput.body` の doc 参照)。
            // `openDvrFileStream` が `.vdf` の magic を検証しているので、ログイン切れの
            // HTML を映像として保存することはない。
            const stream = await openDvrFileStream(jar, dvrDataUrl(target.path));
            return putDvrFile(
              { sharedSecret, tenantId: account.tenant_id, id: row.id, body: stream },
              authFetch,
            );
          });
          stored.push({
            id: row.id,
            file_status: result.fileStatus,
            size: result.size,
            r2_key: result.r2Key,
          });
        } catch (err) {
          failed.push({ id: row.id, error: describeUnknownError(err) });
        }
      }

      // ファイルが 1 件でも落ちていれば ok=false — `last_success_at` を進めないことで
      // 「通知だけ入り続けて映像が 1 本も保存されない」状態が閾値で表に出る。
      const ok = failed.length === 0;
      const finishedAt = new Date().toISOString();
      const log = {
        ...base,
        dvr_cron: ok ? "done" : "done_with_failures",
        notifications: notificationCount,
        in_window: inWindow,
        undated,
        unusable,
        inserted,
        skipped: skippedCount,
        pending: pendingCount,
        requested,
        stored: stored.length,
        waiting: plan.waiting.length,
        failed,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      };
      if (ok && unusable === 0) console.log(JSON.stringify(log));
      else console.warn(JSON.stringify(log));

      await this.putDvrLastRun({
        comp_id: account.comp_id,
        started_at: startedAt,
        finished_at: finishedAt,
        ok,
        last_success_at: ok ? finishedAt : lastSuccessAt,
        hours_since_last_success: staleness.hoursSinceLastSuccess,
        notifications: notificationCount,
        in_window: inWindow,
        undated,
        unusable,
        inserted,
        skipped: skippedCount,
        pending: pendingCount,
        requested,
        stored: stored.length,
        failed: failed.length,
        error: null,
      });

      return Response.json({
        ok,
        comp_id: account.comp_id,
        notifications: notificationCount,
        in_window: inWindow,
        undated,
        unusable,
        inserted,
        skipped: skippedCount,
        pending: pendingCount,
        requested,
        stored,
        waiting: plan.waiting.length,
        failed,
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      });
    } catch (err) {
      const message = describeUnknownError(err);
      console.error(
        JSON.stringify({
          ...base,
          dvr_cron: "failed",
          notifications: notificationCount,
          in_window: inWindow,
          undated,
          unusable,
          inserted,
          skipped: skippedCount,
          pending: pendingCount,
          requested,
          error: message,
        }),
      );
      await this.putDvrLastRun({
        comp_id: account.comp_id,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        ok: false,
        last_success_at: lastSuccessAt,
        hours_since_last_success: staleness.hoursSinceLastSuccess,
        notifications: notificationCount,
        in_window: inWindow,
        undated,
        unusable,
        inserted,
        skipped: skippedCount,
        pending: pendingCount,
        requested,
        stored: null,
        failed: null,
        error: message,
      });
      return Response.json(
        {
          ok: false,
          comp_id: account.comp_id,
          // ★ どこまで進んだかを応答に残す。null なら theearth の通知一覧を読む前に
          // 落ちたということで、rust (alc) は 1 度も叩いていない。
          notifications: notificationCount,
          in_window: inWindow,
          undated,
          unusable,
          inserted,
          skipped: skippedCount,
          pending: pendingCount,
          requested,
          error: message,
        },
        { status: 502 },
      );
    }
  }

  /**
   * POST /cron/netprint — body {comp_id, branch_cd, channel_id | recipient_id,
   * branch_name?, date, operation_no?}。対象日 (前日 JST、計算は cron.ts) の運転日報を対象営業所に
   * 絞って PDF 化し、かんたんnetprint へ登録して予約番号を LINE WORKS へ通知する
   * (Refs #874)。**宛先はトークルーム (`channel_id` = DB `lineworks_channels` の
   * 行 id) か個人 (`recipient_id` = DB `notify_recipients` の行 id) のどちらか一方**
   * (#874-10)。通知は rust-alc-api の internal API 経由 (#874-8/9)。
   *
   * ここで 400 にするのは「宛先が 1 つも無い」まで — **どちらか一方だけ / Uuid か**
   * の判定は `runNetprintTargets` (cron 経路と同じ規則) に任せ、target ごとの
   * `detail` として応答に載せる。
   *
   * `operation_no` (空文字 = 全運行) は手動実行の「1 運行だけ」指定 (Refs #913)。
   * **形式 (22 桁数字) の検証は relay の `planNetprintRun` 側**で、ここは素通し —
   * この route は relay からしか到達できず (workers_dev=false)、同じ検証を 2 か所に
   * 書き写すと片方だけ直る事故が起きる。
   *
   * 反復・通知文・失敗の畳み方は pure な `netprint-cron.ts`
   * (`runNetprintTargets`) — ここは theearth ログイン (`withTheearthLoginSession`)
   * と #874-2/3/8 のヘルパを deps として束ねる配線だけ。`scrapeQueue` で他の
   * theearth ジョブと直列化しつつ、`/cron/dtako/reimport` と同じく応答は同期で
   * 返す (scheduled handler の ctx.waitUntil が await する。netprint の status
   * poll 込みで数分かかりうるが、202 + storage queue の機構 (`scrape-queue.ts`)
   * は dtako スクレイプの進捗形に特化しているため持ち込まない)。
   */
  private async handleCronNetprint(request: Request): Promise<Response> {
    let body: {
      comp_id?: unknown;
      branch_cd?: unknown;
      channel_id?: unknown;
      recipient_id?: unknown;
      branch_name?: unknown;
      date?: unknown;
      operation_no?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return Response.json({ error: "JSON body が必要です" }, { status: 400 });
    }
    const compId = typeof body.comp_id === "string" ? body.comp_id : "";
    const branchCd = typeof body.branch_cd === "string" ? body.branch_cd : "";
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    const recipientId = typeof body.recipient_id === "string" ? body.recipient_id : "";
    const branchName =
      typeof body.branch_name === "string" && body.branch_name !== "" ? body.branch_name : undefined;
    const date = typeof body.date === "string" ? body.date : "";
    const operationNo = typeof body.operation_no === "string" ? body.operation_no : "";
    if (!compId || !branchCd || (!channelId && !recipientId) || !NETPRINT_DATE_RE.test(date)) {
      return Response.json(
        {
          error:
            "comp_id / branch_cd / channel_id か recipient_id のどちらか / date (YYYY-MM-DD) が必要です",
        },
        { status: 400 },
      );
    }

    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json(
        { error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` },
        { status: 500 },
      );
    }

    // LINE WORKS 通知は rust-alc-api の internal API を alc-internal-proxy 経由で
    // 叩く (#874-8)。relay が持つ資格情報は consumer worker proof
    // (`INTERNAL_SHARED_SECRET`) だけ — Bot credential も通知先チャンネルも DB 側。
    // 未設定なら実行前に fail-closed (通知できないまま netprint 登録だけ走る、を
    // 作らない)。
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) {
      console.error(JSON.stringify({ netprint_cron: "shared-secret-missing" }));
      return Response.json(
        { error: "INTERNAL_SHARED_SECRET 未設定のため LINE WORKS へ通知できません" },
        { status: 503 },
      );
    }

    const target: NetprintTarget = { branch_cd: branchCd, branch_name: branchName };
    // 指定された側のキーだけを立てる (空文字を残すと「両方指定」に見える)。
    if (channelId) target.channel_id = channelId;
    if (recipientId) target.recipient_id = recipientId;
    return this.enqueueScrape(() =>
      this.runNetprintJob(account, target, date, operationNo, sharedSecret),
    );
  }

  /** netprint cron 1 target ぶんの実行 (`scrapeQueue` の直列化の中で呼ばれる)。
   * `operationNo` が空文字でなければその 1 運行だけ (Refs #913)。 */
  private async runNetprintJob(
    account: DtakoAccountRaw,
    target: NetprintTarget,
    dateYmd: string,
    operationNo: string,
    sharedSecret: string,
  ): Promise<Response> {
    const jobState = this.makeTheearthLoginJobState();
    const deps: NetprintCronDeps<BranchDailyReport> = {
      fetchReport: (d, branchCd) =>
        this.withTheearthLoginSession(account, jobState, (jar) =>
          fetchBranchDailyReport(jar, { dateJst: formatDateSlash(d), branchCd }),
        ),
      // PDF は theearth が出す公式の「運転日報」帳票をそのまま取る (#874-13)。
      // **1 運行 = 1 PDF = 1 予約番号** なので、選択に渡すのは行 1 件だけ
      // (営業所名も日付も乗務員も帳票側が印字する)。営業所の絞り込みは
      // `fetchReport` が済ませてある。
      // **同じログインセッションを使い回す** — `fetchReport` と同じ jobState を
      // 渡すことで、1 target あたりの theearth ログインは 1 回のままになる
      // (dev 実機で `theearth_logins: 1` を確認。theearth は同時ログインを
      // 許さず、増やすと実在の利用者を蹴る)。
      generatePdf: (operation) =>
        this.withTheearthLoginSession(account, jobState, (jar) =>
          fetchDailyReportPdf(jar, { rows: [operation] }),
        ),
      registerPdf: async (pdf, fileName) => {
        const id = await netprintRegisterPdf(pdf, fileName);
        const reservation = await netprintWaitForReservation(id);
        return { printId: reservation.printId, endDate: reservation.endDate, page: reservation.page };
      },
      sendText: (destination, text) =>
        sendLineworksTextViaAlcInternalProxy(
          { sharedSecret, destination, text },
          this.env.AUTH_WORKER.fetch.bind(this.env.AUTH_WORKER),
        ),
    };
    const results = await runNetprintTargets(deps, [target], dateYmd, operationNo);
    for (const result of results) {
      const line = JSON.stringify({
        netprint_cron: result.ok ? "done" : "error",
        comp_id: account.comp_id,
        date: dateYmd,
        theearth_logins: jobState.logins.length,
        ...result,
      });
      if (result.ok) console.log(line);
      else console.error(line);
    }
    // 指定された運行NO が対象日・営業所に無いのは**呼んだ人の入力違い**なので
    // 400 + `{error}` で返す (Refs #913)。`{error}` にするのは、relay が応答本文を
    // 200 字で切って画面へ渡すため — `results` の形のままだと途中で切れて JSON に
    // ならず、画面に生の断片が出る。
    const notFound = results.find((result) => result.operation_not_found);
    if (notFound) return Response.json({ error: notFound.detail }, { status: 400 });
    const ok = results.every((result) => result.ok);
    return Response.json(
      { ok, results, theearth_logins: jobState.logins.length },
      { status: ok ? 200 : 502 },
    );
  }

  /** 勤怠サマリ計算の入力 (所定マスタ・休日出勤の承認・社員のスコープ・夜勤者) を
   * D1 から読む。
   *
   * D1 未 binding / 読めない時は空で返す — 所定が引けない社員は時間外が出ないだけで、
   * 取り込み自体は成功させる (fail-soft)。**夜勤者が空になる側に倒れる**のは
   * 「事務職の日跨ぎが全部エラーに見える」= 目に付く壊れ方なので、黙って賃金が
   * 変わるより気付きやすい。 */
  private async loadKintaiInputs(compId: string, ym: string) {
    const empty = {
      schedules: [] as ReturnType<typeof buildWorkScheduleResponse>,
      approved: new Set<string>(),
      scopes: new Map<string, { branchCode: number | null; jobName: string | null }>(),
      nightShift: new Set<string>(),
    };
    const db = this.env.DTAKO_DB;
    if (!db) return empty;
    try {
      const [scheduleResult, holidayResult, employeeResult, attrResult, nightResult] = await Promise.all([
        db
          .prepare(
            `SELECT effective_from, branch_code, job_name, daily_work_minutes FROM work_schedules WHERE comp_id = ?`,
          )
          .bind(compId)
          .all<WorkScheduleD1Row>(),
        db
          .prepare(
            `SELECT driver_cd, work_date, reason FROM holiday_work_approvals WHERE comp_id = ? AND work_date LIKE ?`,
          )
          .bind(compId, `${ym}-%`)
          .all<HolidayWorkD1Row>(),
        db
          .prepare(`SELECT company, payroll_cd, name, driver_cd, hire_date, retire_date FROM employees WHERE comp_id = ?`)
          .bind(compId)
          .all<EmployeeD1Row>(),
        db
          .prepare(
            `SELECT company, payroll_cd, effective_from, branch, pay_scheme, branch_code, branch_name, job_name, pay_kubun FROM employee_attrs WHERE comp_id = ?`,
          )
          .bind(compId)
          .all<EmployeeAttrD1Row>(),
        // 夜勤者は履歴全件を読む — 対象月の末日時点での解決は buildNightShiftIndex が行う
        db
          .prepare(`SELECT driver_cd, effective_from, is_night FROM night_shift_workers WHERE comp_id = ?`)
          .bind(compId)
          .all<NightShiftD1Row>(),
      ]);
      const { employees } = buildEmployeeMasterResponse(
        employeeResult.results ?? [],
        attrResult.results ?? [],
      );
      return {
        schedules: buildWorkScheduleResponse(scheduleResult.results ?? []),
        approved: buildHolidayWorkIndex(buildHolidayWorkResponse(holidayResult.results ?? [])),
        scopes: scopeByDriverCdAt(employees, ym, resolveAttrsAt),
        nightShift: buildNightShiftIndex(buildNightShiftResponse(nightResult.results ?? []), ym),
      };
    } catch (err) {
      console.error(JSON.stringify({ kintai_inputs: "error", error: describeUnknownError(err) }));
      return empty;
    }
  }

  /** GET /restraint-api/kintai/archive?month=YYYY-MM — 生 JSON の版一覧と確認履歴
   * (theearth 側の archive/csv-list + archive/history と同じ役割)。 */
  private async handleKintaiArchive(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const prefix = this.env.KINTAI_R2_PREFIX || "kintai";
    const paths = kintaiR2Paths(prefix, record.compId, parsed.year, parsed.month);
    try {
      const [objects, historyObj] = await Promise.all([
        this.listAllR2(bucket, `${paths.rawDir}/`),
        bucket.get(paths.rawHistory),
      ]);
      const history = historyObj ? (await historyObj.text()).split("\n").filter(Boolean) : [];
      const latest = objects.find((o) => o.key === paths.rawLatest);
      return Response.json({
        month: parsed.ym,
        latest: latest
          ? {
              key: latest.key,
              size: latest.size,
              fetched_at: latest.customMetadata?.fetchedAt ?? null,
              last_verified_at: latest.customMetadata?.lastVerifiedAt ?? null,
              sha256: latest.customMetadata?.sha256 ?? null,
            }
          : null,
        versions: objects
          .filter((o) => o.key.includes("/v-"))
          .map((o) => ({ key: o.key, size: o.size }))
          .sort((a, b) => (a.key < b.key ? 1 : -1)),
        history: history.map((line) => {
          try {
            return JSON.parse(line) as unknown;
          } catch {
            return { raw: line };
          }
        }),
      });
    } catch (err) {
      console.error(JSON.stringify({ kintai_archive: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "勤怠アーカイブの取得に失敗しました");
    }
  }

  /**
   * GET /restraint-api/kintai/kosoku-daily?month=YYYY-MM — **打刻基準の日別サマリ**を
   * 全乗務員ぶん中継する (Refs #472 PR-A、上流は ohishi-exp/rust-ichibanboshi#125)。
   *
   * タイムカード表にドライバーを出すための経路。ドライバーは打刻を持たない代わりに
   * 運行イベントを持ち、上流が打刻と休息から日別に畳んだものを返す。
   *
   * - **中継だけ。解釈しないし R2 にも置かない** — 上流の生イベントからいつでも
   *   作り直せる派生値で、原本は社内 MariaDB 側にある。版を持つ意味が無い。
   *   ただし生応答は 60 秒だけ DO 内 memo する (wage-report と共有、Refs #508) —
   *   タブを開くと両経路が同じ月をほぼ同時に取りに来るため
   * - **`driver` は渡さない** (= 上流は全乗務員を返す)。画面が要るのは全員ぶんで、
   *   1 名ずつだと 96 名で約 3 秒かかる (一括は実測 0.25 秒)
   * - 応答は上流の JSON をそのまま返す (`{month, drivers: [{driver, days}]}`)。
   *   `days` の各項目は #118 の日別サマリ (拘束・休憩・実働・時間区分・深夜)。
   *   `view=timecard` (rust-ichibanboshi#164) で 0 値・未使用項目が省かれた slim 形 —
   *   受け手 (front の `toKosokuDay`) は欠けを 0/false に落とす
   * - **会社で絞らない。** 乗務員CD は一番星 `社員ﾏｽﾀ.社員C` と同一番号体系で会社を
   *   跨がず、`/kintai/fetch` の取り込みも同じ単位。受け手が社員マスタで引き当てる
   */
  private async handleKintaiKosokuDaily(
    record: TheearthSessionRecord,
    url: URL,
    ifNoneMatch: string | null,
  ): Promise<Response> {
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const { ym } = parsed;
    // フェーズ計測 (Refs #543 PR-1)。挙動は変えない — ログ 1 行と Server-Timing だけ
    const timer = new PhaseTimer();
    // キャッシュの hit/miss/live を phase log の cacheState に載せる (Refs #543 PR-2)
    const tracker = new CacheStateTracker();
    // 上流キャッシュは閲覧者の email 単位 DO (Refs #554)
    const cache = await this.remoteUpstreamCache(record.viewerEmail);

    // secret の解決失敗も未設定と同じ 503 (`/kintai/fetch` と同じ扱い)
    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) {
      return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);
    }

    // 生応答 memo を wage-report と共有する (Refs #508)。上流エラーの詳細は
    // fetchKosokuRaw が log 済みなので、ここは null = 502 に畳む
    const body = (await timer.measure("kosoku-cur", () =>
      this.fetchKosokuRaw(reader, ym, timer, "kosoku-cur", "version-cur", tracker, cache),
    )) as { drivers?: unknown } | null;
    if (body == null) {
      return dvrJsonError(502, "拘束サマリ API の取得に失敗しました");
    }
    // 形だけ見る (中身は解釈しない)。上流が 1 名指定の形 (`days`) を返したら、
    // 呼び出し方を間違えている = 全乗務員が入っていないので黙って通さない
    if (!Array.isArray(body.drivers)) {
      return dvrJsonError(502, "拘束サマリ API の応答に drivers 配列がありません");
    }
    console.log(JSON.stringify({ kosoku_daily: "relayed", month: ym, drivers: body.drivers.length }));
    // 内容不変なら 304 で本文を送らない (Refs #543 PR-5)。304 でも計測は出す
    const { res, notModified } = await this.jsonWithEtag(body, ifNoneMatch);
    return this.withPhaseTiming("kintai/kosoku-daily", ym, timer, tracker.aggregate(), res, notModified);
  }

  /** フェーズ計測の出力 (ログ 1 行 + Server-Timing / X-Upstream-Cache ヘッダ)。
   * **応答は絶対に壊さない** — 計測側の不具合はここで握って応答をそのまま返す
   * (Refs #543 PR-1)。cacheState は上流キャッシュの集約結果
   * "hit" | "miss" | "live" (Refs #543 PR-2)。notModified は 304 応答 (PR-5) —
   * 304 でも計測ログは 1 行出す。
   *
   * `X-Upstream-Cache` は front が「上流の版が変わって取り直した (miss)」を
   * 画面に出すために読む (Refs #554)。**本文ではなくヘッダに載せる** — 本文に
   * 入れると hit/miss で本文が変わり、弱 ETag が動いて PR-5 の 304 が効かなくなる。
   * 304 応答にも載せる (ブラウザは 304 のヘッダを保存済み応答へマージするので、
   * 載せないと front が前回の値を読んでしまう)。 */
  private withPhaseTiming(
    route: string,
    month: string,
    timer: PhaseTimer,
    cacheState: string,
    res: Response,
    notModified = false,
  ): Response {
    try {
      console.log(phaseTimingLogLine(route, month, timer, cacheState, notModified));
      res.headers.set("Server-Timing", timer.serverTimingHeader());
      res.headers.set("X-Upstream-Cache", cacheState);
    } catch (err) {
      console.error(JSON.stringify({ phase_timing: "emit-error", route, error: describeUnknownError(err) }));
    }
    return res;
  }

  /**
   * JSON 応答に弱い ETag を付け、If-None-Match 一致なら 304 (本文なし) を返す
   * (Refs #543 PR-5)。kosoku-daily / wage-report の 1.7MB 級応答の転送量削減 —
   * `cache-control: no-cache` はブラウザに「保存してよいが毎回再検証せよ」を
   * 指示し、内容不変なら 304 だけが往復する (フロント変更は不要)。
   *
   * ETag は**実際に送る本文** (JSON.stringify 結果) の sha256 — キャッシュ層の
   * sha256 (gzip 済み上流テキストのもの) は再シリアライズで応答本文と一致しない
   * ため使わない。stringify のキー順は上流の出現順で安定なので、データ不変なら
   * ETag も不変。
   */
  private async jsonWithEtag(
    payload: unknown,
    ifNoneMatch: string | null,
  ): Promise<{ res: Response; notModified: boolean }> {
    const serialized = JSON.stringify(payload);
    const etag = weakEtag(await this.sha256Hex(new TextEncoder().encode(serialized)));
    if (etagMatches(ifNoneMatch, etag)) {
      return {
        res: new Response(null, { status: 304, headers: { etag, "cache-control": "no-cache" } }),
        notModified: true,
      };
    }
    return {
      res: new Response(serialized, {
        status: 200,
        headers: { "content-type": "application/json", etag, "cache-control": "no-cache" },
      }),
      notModified: false,
    };
  }

  /** `compId` の勤怠 Worker の書き込み token (`kintai-relay.ts` の `readKintaiWriteToken`)。読めない理由は `tag` 付きで log する。 */
  private kintaiWriteTokenFor(compId: string, tag: string): Promise<string> {
    return readKintaiWriteToken(this.env, compId, (err) =>
      console.error(JSON.stringify({ [tag]: "secret-error", error: describeUnknownError(err) })),
    );
  }

  /** `compId` の ② 取り込みの送り先 (`kintai-relay.ts` の `kintaiAutoloader`)。log の作法は `kintaiWriteTokenFor` と同じ。 */
  private async kintaiAutoloaderFor(compId: string, tag: string, path: string): Promise<KintaiAutoloader | null> {
    return kintaiAutoloader(
      this.env,
      compId,
      await this.dtakoAccountsParsed(),
      (err) => console.error(JSON.stringify({ [tag]: "secret-error", error: describeUnknownError(err) })),
      path,
    );
  }

  // -------------------------------------------------------------------------
  // オンプレ vs GCP 比較 + 取り直し3口 (viewer 認可、既定 dry-run。Refs #615-4)
  //
  // `/kintai-relay/*` (共有シークレット・機械用) には一切触れない。ここで組む
  // `KintaiRelayDeps` は viewer 認可済みの `record.compId` で作る — `runFoldMonths`
  // (Refs #205 の 10) が `/kintai-relay/recalc` への HTTP self-call を使わずに
  // `buildDeps` を直接組んでいるのと同じ理由・同じパターン。
  // -------------------------------------------------------------------------

  /**
   * 勤怠 Worker の読み先 (`kintaiReader`) と書き込みの token を揃えて `kintai-relay.ts` の deps を組む
   * (Refs ohishi-exp/rust-ichibanboshi#322)。binding が無ければ 503 の Response を返す (呼び出し側は
   * `instanceof Response` で分岐する)。token が無いときは deps の POST が 503 相当で落ちる (`buildDeps`)。
   */
  private async buildKintaiRelayContext(
    compId: string,
    tag: string,
    comps = false,
  ): Promise<
    | { deps: KintaiRelayDeps; reader: KintaiReader; writeToken: string }
    | Response
  > {
    const scope = await this.kintaiScopeFor(comps);
    const reader = kintaiReader(this.env, compId, scope);
    if (!reader) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);
    const writeToken = await this.kintaiWriteTokenFor(compId, tag);
    const deps = buildDeps({ kintai: this.env.KINTAI, compId, scope, writeToken });
    return { deps, reader, writeToken };
  }

  /**
   * 勤怠 Worker の送り先の材料 (`kintai-relay.ts` の `kintaiWorkerScope`)。会社のテナントは `dtako_accounts`
   * から引く。`comps` を立てるのは Supabase / alc だけを読み書きする口 (`KINTAI_COMPS_PATHS`・fold・
   * wage-report の `source=gcp`) だけ。既定は `KINTAI_COMP_ID` の 1 社。
   */
  private async kintaiScopeFor(comps = false): Promise<KintaiWorkerScope> {
    return kintaiWorkerScope(this.env, await this.dtakoAccountsParsed(), comps);
  }

  /** `compId` の勤怠の読み先 (`kintai-relay.ts` の `kintaiReader`)。`KINTAI_COMP_ID` の 1 社だけ。 */
  private async kintaiReaderFor(compId: string): Promise<KintaiReader | null> {
    return kintaiReader(this.env, compId, await this.kintaiScopeFor());
  }

  /**
   * GET /restraint-api/kintai/diff?month=YYYY-MM — オンプレ (`kosoku-daily`) と
   * GCP (`day_summaries`) の日別サマリを突き合わせ、差の5区分 + 観測値を返す
   * (Refs #615-4)。突合の意味は `kintai-diff.ts` の docs 参照 (kyuyo-mcp
   * `get_kintai_diff` と揃えてある)。
   *
   * **`driver` は受け付けない — 取得は月全体を1回、絞り込みは手元で行う**
   * (#615-3 決定4。rest-diff の driver 絞り込みが月全体より遅い実測があるのと
   * 同じ理由)。
   *
   * `observations` (stale / fold warnings / GCP-only 運行数) は GCP recalc の
   * dry-run 1 ページぶんから拾う副産物。**取れなくても差分表示自体は止めない**
   * (fail-soft、`observations_error` に理由を残す) — 原因を断定しないための
   * 判定材料であって、無いと差分が読めなくなるものではないため。
   *
   * この口自体が約50秒かかるため、応答用に計算した結果は「表示に要る分だけ」を
   * R2 へ保存する (Refs #620-3、`saveKintaiDiffCacheToR2` の doc 参照)。保存は
   * best-effort — 失敗してもこの応答 (ライブの突合結果) は返す。保存できた
   * fetched_at/last_verified_at を応答に含めるので、front は「取り直す」を押した
   * 直後に二度目の read (`/kintai/diff-cache`) を打たずに「最終確認」を更新できる。
   */
  private async handleKintaiDiff(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const { ym } = parsed;

    const ctx = await this.buildKintaiRelayContext(record.compId, "kintai_diff");
    if (ctx instanceof Response) return ctx;
    const { deps, reader } = ctx;

    // ★ fetchKosokuRaw (view=timecard、slim) ではなく fetchKosokuRawFull (全項目版)
    // を使う — 突合は11分数を全部比較するため、項目を絞った応答を渡すと欠損を
    // 0扱いして存在しない差をでっち上げる (Refs #633-4、親の実測で確定)。
    const [onpremBody, gcpResult] = await Promise.all([
      this.fetchKosokuRawFull(reader, ym),
      relayKintaiDaySummaries(deps, { month: ym }).catch((err) => (err instanceof Error ? err : new Error(String(err)))),
    ]);
    if (onpremBody == null) return dvrJsonError(502, "拘束サマリ API の取得に失敗しました");
    if (gcpResult instanceof Error) {
      return dvrJsonError(502, `GCP day-summaries の取得に失敗しました: ${gcpResult.message}`);
    }

    const diff = buildKintaiDiff(gcpResult, onpremBody);

    // 観測値は best-effort。stale/warnings/GCP-only 件数は「判定材料」であって
    // 差分そのものではないので、ここが失敗しても diff は返す
    let observations: ReturnType<typeof pickRecalcObservations> | null = null;
    let observationsError: string | null = null;
    try {
      const raw = await relayKintaiRecalc(deps, { month: ym, maxDrivers: FOLD_PAGE_MAX_DRIVERS, apply: false });
      observations = pickRecalcObservations(raw);
    } catch (err) {
      observationsError = describeUnknownError(err);
      console.error(
        JSON.stringify({ kintai_diff: "observations-error", month: ym, error: observationsError }),
      );
    }

    // 表示に要る分だけを R2 へ保存する (Refs #620-3)。best-effort — 失敗しても
    // このライブ応答は落とさない (取れたてのデータは既に手元にあるため)。
    //
    // ★ `diff.onprem_unreadable` (オンプレ応答の形が読めず突合そのものが成立
    // しなかった回) は保存しない — 保存すると、壊れた回に「最終確認: …」が付いて
    // 確認済みに見えてしまう (親指摘、#620-3 追加1)。保存を諦めても以前の
    // (成立していた) スナップショットが latest に残っているので、次に保存分を
    // 読んだ front には古いが信頼できる値がそのまま出る — 壊れた値で上書きする
    // より安全。`observationsError` (観測値だけ取れなかった側) はここでは弾かない
    // — 差の5区分自体は信頼できるままなので、従来どおり別枠のアラートで扱う。
    let cache: { fetchedAt: string; lastVerifiedAt: string } | null = null;
    if (!diff.onprem_unreadable) {
      try {
        cache = await this.saveKintaiDiffCacheToR2(record.compId, ym, diff, observations, observationsError);
      } catch (err) {
        console.error(
          JSON.stringify({ kintai_diff: "cache-save-error", month: ym, error: describeUnknownError(err) }),
        );
      }
    }

    console.log(
      JSON.stringify({
        kintai_diff: "ok",
        month: ym,
        gcp_rows: diff.gcp_rows,
        onprem_rows: diff.onprem_rows,
      }),
    );
    return Response.json({
      month: ym,
      diff,
      observations,
      observations_error: observationsError,
      fetched_at: cache?.fetchedAt ?? null,
      last_verified_at: cache?.lastVerifiedAt ?? null,
    });
  }

  /**
   * GET /restraint-api/kintai/diff-cache?month=YYYY-MM — `/kintai/diff` (約50秒)
   * を実行せず、保存済みのスナップショットだけを読む軽い口 (Refs #620-3)。
   *
   * front はタブを開いた/月を変えた時にこちらを自動で叩き、「最終確認:
   * MM/DD HH:MM」を出す。50秒の口 (`/kintai/diff`) は「取り直す」ボタンを押した
   * 時だけ叩く — このハンドラは絶対に理論値の突合を実行しない。
   *
   * 応答は3状態を区別する (#620-3 やること★「無い」と「引けていない」の混同禁止):
   * - `{cached: false}` — 一度も保存されていない (=未確認)
   * - `{cached: true, unreadable: true}` — 保存はあるが読めなかった (壊れた JSON 等)
   * - `{cached: true, unreadable: false, ...}` — 保存済みスナップショット
   *   (差0件の「正常」もここに含まれる — front 側が総数0を「差はありません」と表示する)
   */
  private async handleKintaiDiffCache(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const { ym } = parsed;
    try {
      const cache = await this.loadKintaiDiffCacheFromR2(record.compId, ym);
      if (!cache.cached) return Response.json({ cached: false });
      if (cache.unreadable) return Response.json({ cached: true, unreadable: true });
      return Response.json({
        cached: true,
        unreadable: false,
        month: cache.snapshot.month,
        diff: cache.snapshot.diff,
        observations: cache.snapshot.observations,
        observations_error: cache.snapshot.observations_error,
        fetched_at: cache.fetchedAt,
        last_verified_at: cache.lastVerifiedAt,
      });
    } catch (err) {
      console.error(
        JSON.stringify({ kintai_diff_cache: "error", month: ym, error: describeUnknownError(err) }),
      );
      return dvrJsonError(502, err instanceof Error ? err.message : "キャッシュの取得に失敗しました");
    }
  }

  /**
   * GET /restraint-api/kintai/stale-months?from=YYYY-MM&to=YYYY-MM — 月タブの
   * 「畳み直しが要る月」丸のための軽い口 (Refs #620)。
   *
   * 中身は `kintai-relay.ts` の `relayKintaiStaleMonths` そのまま (Postgres 1 往復、
   * `unko_diff` の etags 掃引を含まない) — `/kintai/diff` (フル突合、約50秒) と違い、
   * 月タブ描画のたびに叩いても壊れない。`from`/`to` は両方省略可 — 受け側の既定
   * (当月から12か月遡る) に任せる。
   *
   * 応答はそのまま返す。`total_drivers === 0` (データ無し) と `stale_drivers > 0`
   * (畳み直しが要る) の読み分けは front 側 (`app/utils/kintai-stale-months.ts`) の
   * 責務 — ここで丸めない (#620 の教訓: 「無い」と「引けていない」を混同しない)。
   */
  private async handleKintaiStaleMonths(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const ctx = await this.buildKintaiRelayContext(record.compId, "kintai_stale_months", true);
    if (ctx instanceof Response) return ctx;

    const from = url.searchParams.get("from") || undefined;
    const to = url.searchParams.get("to") || undefined;

    try {
      const months = await relayKintaiStaleMonths(ctx.deps, { from, to });
      console.log(JSON.stringify({ kintai_stale_months: "ok" }));
      return Response.json(months);
    } catch (err) {
      console.error(JSON.stringify({ kintai_stale_months: "error", error: describeUnknownError(err) }));
      return dvrJsonError(kintaiRelayFailStatus(err), err instanceof Error ? err.message : "月別 stale の取得に失敗しました");
    }
  }

  /**
   * GET /restraint-api/kintai/unko-gaps?month=YYYY-MM&driver_cd=<任意> —
   * 取り込み漏れ候補 (`also_in_month`) の運行NO一覧 (Refs #623-2)。
   *
   * 中身は `kintai-relay.ts` の `relayKintaiUnkoGaps` そのまま。**★ alc への etags
   * 往復を含み遅い** (受け側 docs 「ページ表示で叩く口ではない」) — 呼び出しの
   * タイミングはここでは制御しない。押した時だけ叩く設計は画面側の責務。
   *
   * 応答はそのまま返す。`gcp_etags_available`/`driver_cds_available` が false の
   * ときに「候補なし」と丸めるのは front (画面) の責務 — ここで丸めない。
   */
  private async handleKintaiUnkoGaps(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const month = url.searchParams.get("month") || "";
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return dvrJsonError(400, "month は YYYY-MM で指定してください");
    }
    const driverCd = url.searchParams.get("driver_cd") || undefined;

    const ctx = await this.buildKintaiRelayContext(record.compId, "kintai_unko_gaps", true);
    if (ctx instanceof Response) return ctx;

    try {
      const gaps = await relayKintaiUnkoGaps(ctx.deps, { month, driverCd });
      console.log(JSON.stringify({ kintai_unko_gaps: "ok", month }));
      return Response.json(gaps);
    } catch (err) {
      console.error(JSON.stringify({ kintai_unko_gaps: "error", month, error: describeUnknownError(err) }));
      return dvrJsonError(502, err instanceof Error ? err.message : "取り込み漏れ候補の取得に失敗しました");
    }
  }

  /**
   * GET /restraint-api/kintai/change-log?driver=&from=&to= — 打刻の変更記録
   * (「取り込んだ時点の値を基準に、あとで変わった記録」、Refs #1133 c1133-6)。
   *
   * 勤怠 Worker はリクエストのテナント (`X-Kintai-Tenant-Id`) で読む。`record.compId` が対象の会社か
   * は **dispatch の集合 (`KINTAI_COMPS_PATHS`) で判定**済み、テナントは `buildKintaiRelayContext`
   * (`kintai-relay.ts` の `kintaiWorkerFor`) が会社から引いて付ける。
   */
  private async handleKintaiChangeLog(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const driver = url.searchParams.get("driver") || "";
    const from = url.searchParams.get("from") || "";
    const to = url.searchParams.get("to") || "";
    // ★ 400 日上限の判定も含めて kintaiChangeLogInputError に一本化する
    // (relayKintaiChangeLog 内部の検証と二重実装にしない、上記 docs 参照)。
    // ここで先に 400 を返しておけば、下の catch は「上流の失敗だけ」になり
    // instanceof での 400/502 の撃ち分けが要らなくなる。
    const inputError = kintaiChangeLogInputError({ driver, from, to });
    if (inputError) return dvrJsonError(400, inputError);

    const ctx = await this.buildKintaiRelayContext(record.compId, "kintai_change_log", true);
    if (ctx instanceof Response) return ctx;

    try {
      const log = await relayKintaiChangeLog(ctx.deps, { driver, from, to });
      console.log(JSON.stringify({ kintai_change_log: "ok", driver, from, to }));
      return Response.json(log);
    } catch (err) {
      console.error(
        JSON.stringify({ kintai_change_log: "error", driver, from, to, error: describeUnknownError(err) }),
      );
      return dvrJsonError(502, err instanceof Error ? err.message : "打刻の変更記録の取得に失敗しました");
    }
  }

  /**
   * POST /restraint-api/kintai/refresh/timecard?month=&month_count=&apply= —
   * 打刻をオンプレ→GCPへ**窓ぶん**運び直す (Refs #615-4)。
   *
   * 中身は `kintai-relay.ts` の `relayKintaiWindow` そのまま — 窓の既定 (当月+前月)
   * も dry-run の既定もあちらが持つ。**`apply=true` を明示した時だけ書く。**
   */
  private async handleKintaiRefreshTimecard(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const ctx = await this.buildKintaiRelayContext(record.compId, "kintai_refresh_timecard");
    if (ctx instanceof Response) return ctx;

    const month = url.searchParams.get("month") || undefined;
    if (month !== undefined && !/^\d{4}-\d{2}$/.test(month)) {
      return dvrJsonError(400, "month は YYYY-MM で指定してください");
    }
    const monthCountRaw = url.searchParams.get("month_count");
    let monthCount: number | undefined;
    if (monthCountRaw !== null) {
      monthCount = Number(monthCountRaw);
      if (!Number.isInteger(monthCount)) return dvrJsonError(400, "month_count は整数で指定してください");
    }
    const apply = url.searchParams.get("apply") === "true";

    try {
      const report = await relayKintaiWindow(ctx.deps, { month, monthCount, apply });
      console.log(
        JSON.stringify({
          kintai_refresh_timecard: "ok",
          apply,
          drivers_written: report.driversWritten,
          days_written: report.daysWritten,
        }),
      );
      return Response.json(report);
    } catch (err) {
      console.error(JSON.stringify({ kintai_refresh_timecard: "error", error: describeUnknownError(err) }));
      return dvrJsonError(kintaiRelayFailStatus(err), err instanceof Error ? err.message : "打刻の運び直しに失敗しました");
    }
  }

  /**
   * POST /restraint-api/kintai/refresh/fold?month=&after_driver_cd=&max_drivers=&stale_only=&apply=
   * — GCP 側で全量再計算を**1ページぶん**進める (Refs #615-4)。
   *
   * **ページングは呼び出し側 (front) が回し切る** — 応答の `next_after_driver_cd`
   * をそのまま返すので、`null` になるまで同じ引数で叩き直すこと。
   *
   * **`max_drivers` の既定を大きくしない** — `logic_version` 変更直後の全量 apply は
   * `FOLD_PAGE_MAX_DRIVERS` (50) 程度でないと Cloudflare の 100 秒上限 (524) に
   * 当たる実測がある (#615-3 決定3)。
   */
  private async handleKintaiRefreshFold(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const ctx = await this.buildKintaiRelayContext(record.compId, "kintai_refresh_fold", true);
    if (ctx instanceof Response) return ctx;

    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");

    const afterDriverCdRaw = url.searchParams.get("after_driver_cd");
    let afterDriverCd: number | undefined;
    if (afterDriverCdRaw !== null) {
      afterDriverCd = Number(afterDriverCdRaw);
      if (!Number.isInteger(afterDriverCd)) return dvrJsonError(400, "after_driver_cd は整数で指定してください");
    }
    const maxDriversRaw = url.searchParams.get("max_drivers");
    let maxDrivers = FOLD_PAGE_MAX_DRIVERS;
    if (maxDriversRaw !== null) {
      maxDrivers = Number(maxDriversRaw);
      if (!Number.isInteger(maxDrivers) || maxDrivers < 1) {
        return dvrJsonError(400, "max_drivers は正の整数で指定してください");
      }
    }
    const staleOnly = url.searchParams.get("stale_only") === "true";
    const apply = url.searchParams.get("apply") === "true";

    try {
      const report = await relayKintaiRecalc(ctx.deps, {
        month: parsed.ym,
        afterDriverCd,
        maxDrivers,
        staleOnly,
        apply,
      });
      console.log(
        JSON.stringify({ kintai_refresh_fold: "ok", month: parsed.ym, apply, max_drivers: maxDrivers }),
      );
      return Response.json(report);
    } catch (err) {
      console.error(JSON.stringify({ kintai_refresh_fold: "error", error: describeUnknownError(err) }));
      return dvrJsonError(kintaiRelayFailStatus(err), err instanceof Error ? err.message : "畳み直しに失敗しました");
    }
  }

  /**
   * POST /restraint-api/kintai/refresh/mysql — body
   * `{unko_no, ope_no?, start_ope?, reset_timecard?, driver_cd?, month?, apply?}`。
   * 運行**1件**の csvdata.zip を取り直し、オンプレ MariaDB の `dtako_events`
   * (+`reset_timecard: true` なら `time_card_dtako`) へ push する (Refs #615-4)。
   *
   * 実体は `runDtakoReimportJob` (`/cron/dtako/reimport` = `run_dtako_reimport`
   * MCP tool と同じ内部処理) をそのまま呼ぶだけ。**必須引数は `unko_no` だけ** —
   * `ope_no`/`start_ope` は省略可で、省略時は `unko_no` (22桁または23桁) から
   * `deriveOpeNoFromUnkoNo` (`kintai-diff.ts`、桁数で分岐する) で機械的に導出する
   * (親指摘 2026-08-03: 運行NOは桁に開始日時を持っているため、rest-diff が返す
   * `unko_no` をそのまま渡せば足りる)。**明示的に渡された場合はそちらを優先する**
   * (theearth 側の運行検索等で正確な値が既に分かっている場合の上書き用)。
   *
   * **`unko_no` は `reset_timecard` の有無で必要な桁数が変わる** (Refs #625、
   * `isUnkoNoAcceptable`)。③ (`reset_timecard: true`) は `resetby-unko-no/{unko_no}`
   * の対象になるので実物の23桁が必須。①②のみ (既定) は取り込み対象を zip が決めるので、
   * GCP (alc) 由来の22桁 (対象CD 抜き = 取り込み漏れ候補) も受け付ける。
   *
   * **既定は dry-run — `apply: true` が無ければ MariaDB には一切触れない**
   * (zip 取得も push もしない)。`driver_cd`/`month` が両方揃っていれば、
   * オンプレ rest-diff から対象 `unko_no` の `kind` を引いて
   * **「押しても直る保証」(`guarantee`) を返り値に載せる** — `kind: "mismatch"` だけが
   * 保証あり、`dtako_missing`/`events_missing` は保証無し (rust-ichibanboshi
   * `src/kintai_rest_diff.rs` の doc、#615-2 で確認済み)。**保証が無くても実行は
   * ブロックしない** — 実測で `mismatch` が3か月連続0件のため、ブロックすると
   * この口が実質使えなくなる (#615-3 決定2、画面側が保証の有無を併記する設計)。
   */
  private async handleKintaiRefreshMysql(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: {
      unko_no?: unknown;
      ope_no?: unknown;
      start_ope?: unknown;
      reset_timecard?: unknown;
      driver_cd?: unknown;
      month?: unknown;
      apply?: unknown;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const unkoNo = typeof body.unko_no === "string" ? body.unko_no : "";
    if (!unkoNo) {
      return dvrJsonError(400, "unko_no は必須です");
    }
    // reset_timecard (③まで行うか) で必要な桁数が変わる (Refs #625) — ③は
    // resetby-unko-no/{unko_no} の対象になるため実物の23桁が必須だが、①②のみなら
    // 取り込み対象は zip が決めるので GCP (alc) 由来の22桁 (取り込み漏れ候補) も通す。
    const resetTimecard = body.reset_timecard === true;
    if (!isUnkoNoAcceptable(unkoNo, resetTimecard)) {
      return dvrJsonError(
        400,
        resetTimecard
          ? `勤務時間再登録 (reset_timecard=true) は unko_no が23桁の数値である必要があります: "${unkoNo}"`
          : `unko_no は22桁または23桁の数値で指定してください: "${unkoNo}"`,
      );
    }
    // ope_no/start_ope が明示されていればそちらを優先。無ければ unko_no (22桁または
    // 23桁 = 開始日時12桁+車輌CD10桁[+対象CD1桁]) から機械的に導出する
    // (`deriveOpeNoFromUnkoNo` が桁数で分岐する、Refs #625)
    const explicitOpeNo = typeof body.ope_no === "string" && body.ope_no ? body.ope_no : null;
    const explicitStartOpe = typeof body.start_ope === "string" && body.start_ope ? body.start_ope : null;
    let opeNo: string;
    let startOpe: string;
    if (explicitOpeNo && explicitStartOpe) {
      opeNo = explicitOpeNo;
      startOpe = explicitStartOpe;
    } else {
      const derived = deriveOpeNoFromUnkoNo(unkoNo);
      if (!derived) {
        return dvrJsonError(400, `unko_no から ope_no/start_ope を導出できませんでした: "${unkoNo}"`);
      }
      opeNo = explicitOpeNo ?? derived.opeNo22;
      startOpe = explicitStartOpe ?? derived.startOpe;
    }
    const apply = body.apply === true;
    const driverCd =
      typeof body.driver_cd === "string" && /^\d{1,10}$/.test(body.driver_cd) ? body.driver_cd : null;
    const month = typeof body.month === "string" && /^\d{4}-\d{2}$/.test(body.month) ? body.month : null;

    // ── 「押しても直る保証」の判定 (driver_cd/month が揃っている時だけ best-effort) ──
    let guarantee: ReturnType<typeof pickRestDiffGuarantee> | null = null;
    let guaranteeError: string | null = null;
    if (driverCd && month) {
      const reader = await this.kintaiReaderFor(record.compId);
      if (!reader) {
        guaranteeError = `${KINTAI_WORKER_UNAVAILABLE}。判定できませんでした`;
      } else {
        try {
          const q = new URLSearchParams({ month, driver: driverCd });
          const upstream = await reader.read(`/api/kintai/rest-diff?${q.toString()}`);
          const text = await upstream.text();
          if (!upstream.ok) throw new Error(`status ${upstream.status}: ${text.slice(0, 200)}`);
          guarantee = pickRestDiffGuarantee(JSON.parse(text), unkoNo);
        } catch (err) {
          guaranteeError = describeUnknownError(err);
          console.error(
            JSON.stringify({ kintai_refresh_mysql: "guarantee-error", unko_no: unkoNo, error: guaranteeError }),
          );
        }
      }
    }

    if (!apply) {
      return Response.json({
        dry_run: true,
        ope_no: opeNo,
        start_ope: startOpe,
        unko_no: unkoNo,
        guarantee,
        guarantee_error: guaranteeError,
      });
    }

    const account = await this.resolveAccount(record.compId);
    if (!account) {
      return dvrJsonError(500, `comp_id=${record.compId} が DTAKO_ACCOUNTS に見つかりません`);
    }
    const autoloader = await this.kintaiAutoloaderFor(record.compId, "kintai_refresh_mysql", DTAKO_AUTOLOAD_PATH);
    if (!autoloader) {
      return dvrJsonError(503, KINTAI_AUTOLOAD_NOT_CONFIGURED);
    }

    const res = await this.enqueueScrape(() =>
      this.runDtakoReimportJob(account, { opeNo, startOpe, unkoNo, resetTimecard }, autoloader),
    );
    // runDtakoReimportJob は成否を Response で返す (成功 json / エラー json どちらも)。
    // 保証の判定結果をここで合成する — 応答が JSON で読めなければそのまま素通しする
    const resultBody = await res
      .clone()
      .json()
      .catch(() => null);
    if (resultBody && typeof resultBody === "object") {
      return Response.json({ ...resultBody, guarantee, guarantee_error: guaranteeError }, { status: res.status });
    }
    return res;
  }

  /**
   * POST /restraint-api/kintai/autoload-pending — 社内 CakePHP の取り込み口 (`/dtako-events/autoload`) を
   * zip 無しで叩き、そこに残っている CSV を取り込ませる (インタンク画面のボタン)。本文は読まない。
   * **運行 1 件を名指ししない一括の口** (オンプレ側が許容している動き、kintai-ops §4.7)。押せるのは
   * `KINTAI_COMP_ID` の会社の閲覧者 (KINTAI_SINGLE_COMP_PATHS)。送り先と応答の写し方は `relayKintaiWrite`。
   * theearth を使わないので scrape の列には並べない。
   */
  private async handleKintaiAutoloadPending(record: TheearthSessionRecord): Promise<Response> {
    const autoloader = await this.kintaiAutoloaderFor(record.compId, "kintai_autoload_pending", DTAKO_AUTOLOAD_PENDING_PATH);
    if (!autoloader) return dvrJsonError(503, KINTAI_AUTOLOAD_NOT_CONFIGURED);
    const { status, body } = await relayKintaiWrite(autoloader, DTAKO_AUTOLOAD_PENDING_PATH);
    if (status !== 200) console.error(JSON.stringify({ kintai_autoload_pending: "failed", status, ...body }));
    return Response.json(body, { status });
  }

  /**
   * POST /restraint-api/kintai/vehicle-master — theearth の車輌マスターを CSV で取り、社内の車両マスタ (`dtako_cars`) を
   * 入れ替えさせる (インタンク画面のボタン。勤怠 Worker の `POST /api/dtako/cars` → 社内 CakePHP)。CakePHP は 1 つの
   * transaction で入れ替えるので、失敗すれば何も変わらない。応答 (件数・増えた車・消えた車) と失敗の写し方は
   * `relayKintaiWrite`。送り先が無ければ theearth へ行かない。theearth の通信は `enqueueScrape` で直列にする
   * (使用中の人のセッションを切ることがある)。
   */
  private async handleVehicleMaster(record: TheearthSessionRecord): Promise<Response> {
    const writer = await this.kintaiAutoloaderFor(record.compId, "kintai_vehicle_master", DTAKO_CARS_PATH);
    if (!writer) return dvrJsonError(503, KINTAI_AUTOLOAD_NOT_CONFIGURED);
    let csv: ArrayBuffer;
    try {
      const account = await this.resolveAccount(record.compId);
      if (!account) throw new RelayConfigError("この会社の theearth アカウントが設定されていません");
      csv = await this.enqueueScrape(() =>
        this.withTheearthLoginSession(account, { reloginAttempts: 0, logins: [] }, (jar) => fetchVehicleMasterCsv(jar)),
      );
    } catch (err) {
      if (err instanceof TheearthClientError) return dvrJsonError(502, err.message);
      return this.relayErrorResponse("vehicle_master", err, "theearth の車輌マスターを取得できませんでした");
    }
    const init = { method: "POST", headers: { "content-type": "text/csv" }, body: csv };
    const { status, body } = await relayKintaiWrite(writer, DTAKO_CARS_PATH, init);
    if (status !== 200) console.error(JSON.stringify({ kintai_vehicle_master: "failed", status, ...body }));
    return Response.json(body, { status });
  }

  /**
   * GET /restraint-api/kintai/day-events-lookup?driver_cd=&ope_no= —
   * ②(取り込み)の後、オンプレに生まれた運行から実物の23桁 `unko_no` を引く
   * (Refs #625)。
   *
   * 取り込み漏れ候補は GCP (alc) 由来の22桁 (対象CD抜き) しか無く、③ (勤務時間
   * 再登録) には実物の23桁が必須。**② で取り込んだ直後は、その運行はオンプレに
   * 存在する** — 23桁は CSV から読むのではなく、`GET /api/kintai/day-events`
   * (rust-ichibanboshi、Refs #205 の 57) をそのまま中継し `ope_no` (22桁) で
   * 絞るだけで引ける (`dtako-day-events-lookup.ts` の module doc 参照)。
   *
   * **読むだけ・②③どちらも実行しない。** ①②を実行済みかどうかはこの口では
   * 判定しない — ②の直後に呼んで反映されているかを確かめるのも、時間をおいて
   * もう一度呼ぶのも、呼び出し側 (人 / 画面) の責務。何回でも安全に呼べる
   * (副作用が無い) ようにしてあるのは、そのための設計 — ②の反映タイミングが
   * 未確認 (親の 0 段目コメント参照) なので、自動リトライは持たない。
   *
   * `ope_no` は22桁ちょうどでなければ拒否する — この口は「候補(22桁)から23桁を
   * 引く」専用で、既に23桁が分かっている対象にはそもそも要らない。
   */
  private async handleKintaiDayEventsLookup(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const driverCd = url.searchParams.get("driver_cd") || "";
    if (!/^\d{1,10}$/.test(driverCd)) {
      return dvrJsonError(400, "driver_cd は乗務員CD (数字) で指定してください");
    }
    const opeNo = url.searchParams.get("ope_no") || "";
    if (!/^\d{22}$/.test(opeNo)) {
      return dvrJsonError(400, `ope_no は22桁の数値 (GCP側の運行NO) で指定してください: "${opeNo}"`);
    }
    // 22桁は上のガードを通っているので deriveOpeNoFromUnkoNo は必ず成功する
    // (UNKO_NO_22_RE と同じ正規表現、`kintai-diff.ts` 参照)。
    const date = deriveOpeNoFromUnkoNo(opeNo)!.startOpe.slice(0, 10).replace(/\//g, "-");

    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);

    try {
      const q = new URLSearchParams({ driver: driverCd, date });
      const upstream = await reader.read(`/api/kintai/day-events?${q.toString()}`);
      const text = await upstream.text();
      if (!upstream.ok) {
        return dvrJsonError(502, `day-events が ${upstream.status} を返しました: ${text.slice(0, 300)}`);
      }
      let dayEvents: unknown;
      try {
        dayEvents = JSON.parse(text);
      } catch {
        return dvrJsonError(502, `day-events の応答がJSONではありません: ${text.slice(0, 300)}`);
      }
      const lookup = pickOnpremUnkoNoFromDayEvents(dayEvents, opeNo);
      console.log(
        JSON.stringify({ kintai_day_events_lookup: "ok", driver_cd: driverCd, date, status: lookup.status }),
      );
      return Response.json({ driver_cd: driverCd, date, ope_no: opeNo, lookup });
    } catch (err) {
      console.error(JSON.stringify({ kintai_day_events_lookup: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, err instanceof Error ? err.message : "day-events の取得に失敗しました");
    }
  }

  /**
   * GET /restraint-api/kintai/onprem-month-operations?month=&driver_cd= — オンプレの
   * デジタコ運行 (`dtako_rows`) のうち、その乗務員が対象月に始めた運行の先頭 22 桁
   * (訴訟準備「alc にあってオンプレのデジタコに無い運行」、Refs #1133)。
   * 上流は `GET /api/kintai/reading-dates` (`onprem-month-operations.ts` 参照)。**読むだけ。**
   */
  private async handleKintaiOnpremMonthOperations(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const driverCd = url.searchParams.get("driver_cd") || "";
    if (!/^\d{1,10}$/.test(driverCd)) {
      return dvrJsonError(400, "driver_cd は乗務員CD (数字) で指定してください");
    }
    const month = url.searchParams.get("month") || "";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return dvrJsonError(400, `month は YYYY-MM で指定してください: "${month}"`);
    }
    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);
    try {
      const q = new URLSearchParams({ month, driver: driverCd });
      const upstream = await reader.read(`/api/kintai/reading-dates?${q.toString()}`);
      const text = await upstream.text();
      if (!upstream.ok) {
        return dvrJsonError(502, `reading-dates が ${upstream.status} を返しました: ${text.slice(0, 300)}`);
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        return dvrJsonError(502, `reading-dates の応答がJSONではありません: ${text.slice(0, 300)}`);
      }
      const picked = pickOnpremMonthOperations(raw, month);
      console.log(
        JSON.stringify({ kintai_onprem_month_operations: "ok", month, count: picked.opeNos.length, truncated: picked.truncated }),
      );
      return Response.json({ month, driver_cd: driverCd, ope_nos: picked.opeNos, truncated: picked.truncated });
    } catch (err) {
      console.error(JSON.stringify({ kintai_onprem_month_operations: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, err instanceof Error ? err.message : "reading-dates の取得に失敗しました");
    }
  }

  /**
   * GET /restraint-api/kintai/day-operations?driver_cd=&date= — その日の運行
   * 一覧を返す (Refs #633-17)。`day-events-lookup` の逆 — あちらは ope_no(22桁)
   * で絞って1件を返す専用、こちらは絞らず一覧を返す。上流は同じ
   * `GET /api/kintai/day-events`。
   *
   * **読むだけ・副作用なし。何度呼んでも安全。** 運行が0件でも200で
   * `operations: []` を返す (404にしない — その日に運行が無いのは正常な答え)。
   *
   * `ope_no`/`start_ope` は上流の `operations[].zip_request` からそのまま
   * (`dtako-day-operations-list.ts` 参照、加工しない)。
   */
  private async handleKintaiDayOperationsList(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const driverCd = url.searchParams.get("driver_cd") || "";
    if (!/^\d{1,10}$/.test(driverCd)) {
      return dvrJsonError(400, "driver_cd は乗務員CD (数字) で指定してください");
    }
    const date = url.searchParams.get("date") || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return dvrJsonError(400, `date は YYYY-MM-DD で指定してください: "${date}"`);
    }

    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);

    try {
      const q = new URLSearchParams({ driver: driverCd, date });
      const upstream = await reader.read(`/api/kintai/day-events?${q.toString()}`);
      const text = await upstream.text();
      if (!upstream.ok) {
        return dvrJsonError(502, `day-events が ${upstream.status} を返しました: ${text.slice(0, 300)}`);
      }
      let dayEvents: unknown;
      try {
        dayEvents = JSON.parse(text);
      } catch {
        return dvrJsonError(502, `day-events の応答がJSONではありません: ${text.slice(0, 300)}`);
      }
      const operations = pickDayOperationsList(dayEvents);
      console.log(
        JSON.stringify({ kintai_day_operations_list: "ok", driver_cd: driverCd, date, count: operations.length }),
      );
      return Response.json({ driver_cd: driverCd, date, operations });
    } catch (err) {
      console.error(JSON.stringify({ kintai_day_operations_list: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, err instanceof Error ? err.message : "day-events の取得に失敗しました");
    }
  }

  /**
   * POST /restraint-api/kintai/alc-upload — 突合明細から運行1件をalcへ上げ直す
   * ブラウザセッション版 (Refs #633-17)。`POST /kintai-relay/dtako-alc-upload`
   * (機械呼び出し・`X-Alc-Proxy-Secret`) と違うのは認証だけ — 実処理は同じ
   * `runDtakoAlcUploadJob` (`/cron/dtako/alc-upload` 内部経路) をそのまま呼ぶ
   * (ロジックを複製しない)。`comp_id` はクエリで受けず `record.compId`
   * (viewer 認可済み) を使う — `/restraint-api/kintai/fetch` と同じ。
   *
   * 応答は `/kintai-relay/dtako-alc-upload` と同じ形 (`upload_id` /
   * `operations_count` / `split_failed` / `split_confirmed` / `notes`)。
   * ここで畳み直し (fold) はしない — 呼び出し側 (画面) が別途案内する。
   */
  private async handleKintaiAlcUpload(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { ope_no?: unknown; start_ope?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return dvrJsonError(400, "body must be JSON");
    }
    const opeNo = typeof body.ope_no === "string" ? body.ope_no : "";
    if (!/^\d{22}$/.test(opeNo)) {
      return dvrJsonError(400, `ope_no は22桁の数値で指定してください: "${opeNo}"`);
    }
    const startOpe = typeof body.start_ope === "string" ? body.start_ope : "";
    if (!startOpe) {
      return dvrJsonError(400, "start_ope は必須です");
    }

    const account = await this.resolveAccount(record.compId);
    if (!account) {
      return dvrJsonError(500, `comp_id=${record.compId} が DTAKO_ACCOUNTS に見つかりません`);
    }
    const sharedSecret = await resolveSecret(this.env.INTERNAL_SHARED_SECRET);
    if (!sharedSecret) {
      return dvrJsonError(503, "INTERNAL_SHARED_SECRET 未設定のため alc へ投入できません");
    }

    return this.enqueueScrape(() => this.runDtakoAlcUploadJob(account, { opeNo, startOpe }, sharedSecret));
  }

  /**
   * 社内 CakePHP のタイムカード表 **PDF 相当**を取る (Refs #492 PR-A、上流は
   * ohishi-exp/rust-ichibanboshi#143 → yhonda-ohishi/nginx#782)。
   *
   * `driver` を渡せば 1 名、省略すれば全乗務員。**キャッシュしない** — 突合は
   * 「いま nginx が何を出しているか」を見るのが目的で、こちらで溜めると nginx 側の
   * 修正が反映されたかどうかが分からなくなる。
   */
  private async fetchNginxPdfJson(reader: KintaiReader, ym: string, driver: string | null): Promise<unknown> {
    const q = new URLSearchParams({ month: ym });
    if (driver) q.set("driver", driver);
    // 勤怠 Worker は CakePHP の 3xx を追わず 502 にする。非 2xx と同じ扱い
    return this.fetchNginxJson(reader, `/api/kintai/pdf-json?${q.toString()}`, "タイムカードPDF API");
  }

  /**
   * 勤怠 Worker が中継する社内 CakePHP の JSON を読む (pdf-json・一番星突合)。`label` はエラーの文言の頭。
   * 非 2xx と、HTTP 200 + `{error}` (nginx#784) を [`RelayUpstreamError`] にする。
   */
  private async fetchNginxJson(reader: KintaiReader, path: string, label: string): Promise<unknown> {
    const upstream = await reader.read(path);
    const rawText = await upstream.text();
    if (!upstream.ok) {
      console.error(JSON.stringify({ nginx_json: "upstream-error", path: path.split("?")[0], status: upstream.status }));
      throw new RelayUpstreamError(
        // 200 字だと CakePHP の HTML エラーページの <head> で埋まり、肝心の
        // 「Error: Call to undefined ...」が切れて読めない (#492 の実機確認で実際に踏んだ)
        `${label} が ${upstream.status} を返しました: ${rawText.slice(0, 600)}`,
      );
    }
    const body: unknown = JSON.parse(rawText);
    // nginx はエラーも HTTP 200 + `{error}` で返す (nginx#784)。素通しすると
    // `rows` が無いだけになり、画面に「差なし」と出てしまう
    const upstreamError = pdfJsonError(body);
    if (upstreamError) throw new RelayUpstreamError(`${label}: ${upstreamError}`);
    return body;
  }

  /**
   * GET /restraint-api/kintai/ichiban-check?month=YYYY-MM — 社内 CakePHP の「一番星×デジタコ突合」
   * (合わない運行の `dtako_rows.id` と項目ごとの差分) を**そのまま**中継する。粗利タブの月次突合
   * (`profit/margin.vue`) とは別物で、数字は一致しない (こちらは ichizip へ CSV を出すための差分)。
   * キャッシュしない (CSV を出した後に押し直して、消えたかを見るため)。
   */
  private async handleKintaiIchibanCheck(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    try {
      const reader = await this.kintaiReaderFor(record.compId);
      if (!reader) throw new RelayConfigError(KINTAI_WORKER_UNAVAILABLE);
      const path = `/api/kintai/ichiban-check?month=${parsed.ym}`;
      return Response.json(await this.fetchNginxJson(reader, path, "一番星突合 API"));
    } catch (err) {
      return this.relayErrorResponse("ichiban_check", err, "一番星突合 API の取得に失敗しました");
    }
  }

  /**
   * POST /restraint-api/kintai/ichiban-makecsv 本文 `{"ids":["<dtako_rows.id>", …]}` — 合わない運行の CSV を
   * 社内 CakePHP に ichizip の取り込みフォルダへ書き出させる (勤怠 Worker の `POST /api/dtako/makecsv`、書き込みの
   * token 付き)。id の桁・件数の検査は勤怠 Worker が持つので、ここは「`ids` が空でない配列か」だけを見る。
   * 応答 (id ごとの結果) と失敗の写し方は `relayKintaiWrite`。同じ id を送り直すと同じファイルを上書きするだけ。
   */
  private async handleKintaiIchibanMakecsv(record: TheearthSessionRecord, request: Request): Promise<Response> {
    const ids = ((await request.json().catch(() => null)) as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(ids) || ids.length === 0) {
      return dvrJsonError(400, 'body は {"ids":["<dtako_rows.id>", …]} の JSON で送ってください');
    }
    const writer = await this.kintaiAutoloaderFor(record.compId, "kintai_ichiban_makecsv", DTAKO_MAKECSV_PATH);
    if (!writer) return dvrJsonError(503, KINTAI_AUTOLOAD_NOT_CONFIGURED);
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) };
    const { status, body } = await relayKintaiWrite(writer, DTAKO_MAKECSV_PATH, init);
    if (status !== 200) console.error(JSON.stringify({ kintai_ichiban_makecsv: "failed", status, ...body }));
    return Response.json(body, { status });
  }

  /**
   * POST /cron/ichiban-makecsv — body {comp_id, month}。画面 `/ichiban-check` の「突合を読む」→
   * 「すべて出す」(項目で絞らない全行の運行) を無人で行う。**中身は画面と同じ 2 つの口をそのまま呼ぶだけ**
   * (`handleKintaiIchibanCheck` / `handleKintaiIchibanMakecsv`)。id の集め方・500 件ずつの分け方は
   * `ichiban-makecsv.ts` (画面と同じ規則を写したもの。両側に同じ fixture を当てて固定)。
   *
   * 既存の `/cron/dtako` のような 202 + alarm にせず**同期で返す**: 結果 (件数) を cron 側がメールに載せるため。
   * 突合 40 秒 + 書き出しで数分に収まり、scheduled の waitUntil の中で待てる。
   * 応答は人が読む 1 行の要約 (text)。書き出しに 1 件でも失敗があれば 502。
   */
  private async handleCronIchibanMakecsv(request: Request): Promise<Response> {
    const parsed = await parseCronCompMonthBody(request, "/restraint-api/kintai/ichiban-check");
    if (parsed instanceof Response) return parsed;
    const check = await this.handleKintaiIchibanCheck(parsed.record, parsed.url);
    if (!check.ok) return check;
    const { rows, ids } = ichibanCheckIds(await check.json());
    const n: MakecsvCounts = { written: 0, skipped: 0, error: 0 };
    let sent = 0;
    for (const chunk of chunkIds(ids)) {
      const res = await this.handleKintaiIchibanMakecsv(
        parsed.record,
        new Request("https://relay.internal/restraint-api/kintai/ichiban-makecsv", {
          method: "POST",
          body: JSON.stringify({ ids: chunk }),
        }),
      );
      if (!res.ok) {
        const text = await res.text();
        return new Response(`運行 ${ids.length} 件のうち ${sent} 件まで書き出した後に失敗: ${text.slice(0, 300)}`, { status: res.status });
      }
      countMakecsvResults(await res.json(), n);
      sent += chunk.length;
    }
    const summary = `差分 ${rows} 行 / 運行 ${ids.length} 件 → 書き出した ${n.written} 件 / 飛ばした ${n.skipped} 件 / 失敗 ${n.error} 件`;
    console.log(JSON.stringify({ cron_ichiban_makecsv: parsed.url.searchParams.get("month"), ...n, rows, ids: ids.length }));
    return new Response(summary, { status: n.error > 0 ? 502 : 200 });
  }

  /** 乗務員CD クエリの検証。未指定は null、書式違いは `Error` (= 400)。 */
  private parseDriverParam(url: URL): string | null {
    const raw = url.searchParams.get("driver");
    if (raw === null) return null;
    if (!/^\d+$/.test(raw)) throw new RelayBadRequestError("driver は乗務員CD (数字) で指定してください");
    return String(Number(raw));
  }

  /**
   * GET /restraint-api/kintai/pdf-json?month=YYYY-MM[&driver=1021] — nginx の
   * タイムカード表 PDF 相当 JSON を**そのまま**中継する (Refs #492 PR-A)。
   *
   * 突合結果ではなく生の上流応答が要る場面 (nginx 側の修正確認・形の調査) 用。
   * 解釈は [`handleTimecardCompare`] 側で行う。
   */
  private async handleKintaiPdfJson(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    try {
      const driver = this.parseDriverParam(url);
      const reader = await this.kintaiReaderFor(record.compId);
      if (!reader) throw new RelayConfigError(KINTAI_WORKER_UNAVAILABLE);
      const body = await this.fetchNginxPdfJson(reader, parsed.ym, driver);
      return Response.json(body);
    } catch (err) {
      return this.relayErrorResponse("pdf_json", err, "タイムカードPDF API の取得に失敗しました");
    }
  }

  /**
   * GET /restraint-api/timecard-compare?month=YYYY-MM[&driver=1021][&tolerance=1][&only_anomalies=1]
   * — nginx のタイムカード表とこちらの拘束時間を**暦日ごとに突き合わせる** (Refs #492 PR-A)。
   *
   * - `driver` 指定 = 1 vs 1 (画面の目視突合)。省略 = 全乗務員 (MCP の一括チェック)
   * - `only_anomalies=1` は全乗務員のときだけ効く。差分も異常も無い人を落とす
   * - 突合するのは**拘束だけ**。残業は定義が別物なので比較しない (ユーザー決定)
   *
   * こちら側の値は `kosoku-daily` を**当月 + 前月**取って暦日按分したもの — 前月から
   * 跨いだ勤務が当月 1 日に落ちるため、前月を取らないと月初が過少になる。
   */
  private async handleTimecardCompare(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const { ym } = parsed;

    let driver: string | null;
    let tolerance: number | undefined;
    try {
      driver = this.parseDriverParam(url);
      tolerance = this.parseToleranceParam(url);
    } catch (err) {
      return this.relayErrorResponse("timecard_compare", err, "クエリの解釈に失敗しました");
    }
    const onlyAnomalies = url.searchParams.get("only_anomalies") === "1";

    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);

    try {
      // こちら側 (kosoku-daily) は 1 名指定でも全乗務員ぶん取る — 上流が月単位で
      // 1 リクエスト (実測 0.25 秒) であり、絞る API を別に持つ意味が無い。
      // nginx 側は driver をそのまま渡す (1 名なら 1 名だけ返る)
      const [pdfBody, compareKosoku] = await Promise.all([
        this.fetchNginxPdfJson(reader, ym, driver),
        this.loadCompareKosoku(reader, ym),
      ]);
      const {
        shifts,
        oursUnreadable,
        paperDriftByDriver,
        paperOutsideByDriver,
        oursOutsideByDriver,
        minusUnkoByDriver,
        gapMidnightByDriver,
        ferryMinusByDriver,
      } = compareKosoku;
      const nginxByDriver = parsePdfJson(pdfBody, ym);
      const oursByDriver = new Map<string, Map<string, { restraintMinutes: number }>>();
      // 月境界を跨ぐ勤務由来の分 — 紙は月内の打刻だけで対を組むため月を跨ぐ勤務が
      // どちらの月にも載らない。その分を cause "month-boundary" として説明する
      const crossMonthByDriver = new Map<string, Map<string, number>>();
      for (const [driverCd, driverShifts] of shifts ?? []) {
        oursByDriver.set(driverCd, kosokuPartsByDate(driverShifts, ym));
        crossMonthByDriver.set(driverCd, crossMonthMinutesByDate(driverShifts, ym));
      }

      let results: CompareResult[];
      if (driver) {
        results = [
          compareTimecardMonth({
            month: ym,
            driverCd: driver,
            nginx: nginxByDriver.get(driver) ?? null,
            oursByDate: oursByDriver.get(driver) ?? new Map(),
            crossMonthByDate: crossMonthByDriver.get(driver),
            paperOutsideByDate: paperOutsideByDriver.get(driver),
            oursOutsideByDate: oursOutsideByDriver.get(driver),
            minusUnkoByDate: minusUnkoByDriver.get(driver),
            gapMidnightByDate: gapMidnightByDriver.get(driver),
            paperDriftByDate: paperDriftByDriver.get(driver),
            ferryMinusByDate: ferryMinusByDriver.get(driver),
            toleranceMinutes: tolerance,
          }),
        ];
      } else {
        results = compareTimecardMonthAll({
          month: ym,
          nginxByDriver,
          oursByDriver,
          crossMonthByDriver,
          paperOutsideByDriver,
          oursOutsideByDriver,
          minusUnkoByDriver,
          gapMidnightByDriver,
          paperDriftByDriver,
          ferryMinusByDriver,
          toleranceMinutes: tolerance,
          onlyAnomalies,
        });
      }

      console.log(
        JSON.stringify({
          timecard_compare: "built",
          month: ym,
          driver,
          results: results.length,
          // 上流が落ちても突合自体は返す (片側 null で nginx-only / ours-only に出る)
          // 「取れなかった (no)」と「形が読めなかった (unreadable)」は調べる先が違う
          ours: shifts === null ? "no" : oursUnreadable ? "unreadable" : "yes",
        }),
      );
      return Response.json({
        month: ym,
        driver,
        onlyAnomalies: driver ? false : onlyAnomalies,
        // ★ 空 Map は「こちら側 0 分」ではない (Refs #960)。形が読めなかった応答でも
        // shifts は null にならないので、`!== null` だけだと画面の
        // 「こちら側の拘束が取れていません」が出ず、紙の値がまるごと差になったまま
        // 「差は本物」として読まれる。front は 1 行も変えずにここだけで塞ぐ
        oursAvailable: shifts !== null && !oursUnreadable,
        results,
      });
    } catch (err) {
      return this.relayErrorResponse("timecard_compare", err, "タイムカード突合に失敗しました");
    }
  }

  /** `tolerance` クエリ。未指定は undefined (= 既定 1 分)、負・非数は 400。 */
  private parseToleranceParam(url: URL): number | undefined {
    const raw = url.searchParams.get("tolerance");
    if (raw === null) return undefined;
    if (!/^\d+$/.test(raw)) throw new RelayBadRequestError("tolerance は 0 以上の分数で指定してください");
    return Number(raw);
  }

  /** 中継系のエラーを HTTP へ写す (400 / 502 / 503)。 */
  private relayErrorResponse(tag: string, err: unknown, fallback: string): Response {
    if (err instanceof RelayBadRequestError) return dvrJsonError(400, err.message);
    if (err instanceof RelayConfigError) return dvrJsonError(503, err.message);
    if (err instanceof RelayUpstreamError) return dvrJsonError(502, err.message);
    console.error(JSON.stringify({ [tag]: "error", error: describeUnknownError(err) }));
    return dvrJsonError(502, fallback);
  }

  /**
   * 上流応答の短期メモ (この DO インスタンス内、Refs #508)。
   *
   * wage-report はタブ切替・月切替のたびに呼ばれ、そのたびに `kintai/daily` と
   * `kosoku-daily` を取り直していた (1 回 1.7MB)。画面が「勤務を読み込んでいます…」
   * から進まなくなったので、**同じ月は 60 秒だけ使い回す**。取り込み直後の反映が
   * 最大 60 秒遅れるだけで、値そのものは上流が正。in-flight 共有も持つ — タブを
   * 開くと wage-report と `/kintai/kosoku-daily` 中継が同じ月をほぼ同時に取りに
   * 来るため、値キャッシュだけでは初回の重複が止まらない (rust-ichibanboshi#154
   * で実測: 同じ月を 2〜3 回)。
   */
  private kintaiUpstreamMemo = new UpstreamMemo(60_000, 8);

  /** `key` の結果を TTL 内なら使い回す。null/undefined はキャッシュしない (再試行させる)。 */
  private memoKintaiUpstream<T>(key: string, load: () => Promise<T>): Promise<T> {
    return this.kintaiUpstreamMemo.get(key, Date.now(), load);
  }

  /** kintai 系上流キャッシュ (`UPSTREAM_CACHE=on` の時だけ使う、Refs #543 PR-2)。
   * **この DO 自身の SQLite** — キャッシュ DO (`kintai-cache-*`) として呼ばれた
   * ときだけ中身が入る。経路 DO 側は remote client 経由で触る (Refs #554)。 */
  private upstreamCache: UpstreamCache | null = null;

  /** DO SQLite (`new_sqlite_classes`) 上の上流応答キャッシュ。lazy 生成。 */
  private upstreamCacheStore(): UpstreamCache {
    if (!this.upstreamCache) this.upstreamCache = new UpstreamCache(this.ctx.storage.sql);
    return this.upstreamCache;
  }

  /**
   * email 単位のキャッシュ DO への remote client (Refs #554)。
   *
   * 経路の DO (`theearth-{会社}:{ユーザー}`) は theearth アカウント単位で、共有
   * アカウント運用だと「誰のキャッシュか」が定まらない。キャッシュの中身は月単位の
   * 上流データで theearth とは無関係なので、**認可済みの email** で DO を分ける。
   *
   * email が無い (theearth セッション経路・introspect が email を返さない) 時は
   * null を返し、呼び出し側はキャッシュ無し (= 従来のライブ取得) に倒す。
   */
  private async remoteUpstreamCache(email: string | undefined): Promise<UpstreamCacheClient | null> {
    if (this.env.UPSTREAM_CACHE !== "on" || !email) return null;
    const name = await cacheDoNameForEmail(email);
    const stub = this.env.RELAY.get(this.env.RELAY.idFromName(name));
    const call = async (op: string, body: BodyInit | null, headers: Record<string, string> = {}) =>
      stub.fetch(`https://relay.internal/internal/kintai-cache/${op}`, {
        method: "POST",
        headers,
        body,
      });
    return {
      async getFresh(kind, month, etag) {
        const res = await call("get", null, { "X-Kind": kind, "X-Month": month, "X-Cache-Etag": etag });
        if (res.status !== 200) return null;
        return new Uint8Array(await res.arrayBuffer());
      },
      async put(kind, month, bodyGz, sha256, etag) {
        // BLOB は body に直接載せる (base64 にすると 1.3 倍になる)
        const res = await call("put", bodyGz as unknown as BodyInit, {
          "X-Kind": kind,
          "X-Month": month,
          "X-Cache-Etag": etag,
          "X-Cache-Sha": sha256,
          "Content-Type": "application/octet-stream",
        });
        if (!res.ok) return false;
        return ((await res.json()) as { stored?: boolean }).stored === true;
      },
      async delete(kind, month) {
        await call("delete", null, { "X-Kind": kind, "X-Month": month });
      },
      async monthsWithBothKinds() {
        const res = await call("months", null);
        if (!res.ok) return [];
        return ((await res.json()) as { months?: string[] }).months ?? [];
      },
    };
  }

  /**
   * キャッシュ DO 側の内部ルート (Refs #554)。**外からは到達できない** —
   * worker の `fetch` は `/dvr-api/` `/restraint-api/` 等の既知 prefix しか DO へ
   * 流さず、`/internal/` は 404 になる。ここへ来るのは同 namespace の DO からの
   * stub 呼び出しだけ。
   */
  private async handleKintaiCacheInternal(request: Request, url: URL): Promise<Response> {
    const op = url.pathname.slice("/internal/kintai-cache/".length);
    const store = new LocalUpstreamCache(this.upstreamCacheStore());
    const kind = (request.headers.get("X-Kind") ?? "") as CacheKind;
    const month = request.headers.get("X-Month") ?? "";
    if (op === "months") {
      return Response.json({ months: await store.monthsWithBothKinds() });
    }
    if (kind !== "daily" && kind !== "kosoku") return dvrJsonError(400, "X-Kind は daily|kosoku");
    if (!/^\d{4}-\d{2}$/.test(month)) return dvrJsonError(400, "X-Month は YYYY-MM");
    if (op === "get") {
      const etag = request.headers.get("X-Cache-Etag") ?? "";
      const gz = await store.getFresh(kind, month, etag);
      // 204 = 行なし or 版不一致 (呼び出し側はライブ取得へ)
      if (!gz) return new Response(null, { status: 204 });
      return new Response(gz as unknown as BodyInit, {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    }
    if (op === "put") {
      const etag = request.headers.get("X-Cache-Etag") ?? "";
      const sha = request.headers.get("X-Cache-Sha") ?? "";
      const gz = new Uint8Array(await request.arrayBuffer());
      return Response.json({ stored: await store.put(kind, month, gz, sha, etag) });
    }
    if (op === "delete") {
      await store.delete(kind, month);
      return new Response(null, { status: 204 });
    }
    return dvrJsonError(404, "Not Found");
  }

  /**
   * rust の勤怠データ版数 (`GET /api/kintai/version?month=`) を月単位で引く
   * (Refs #543 PR-2、上流は ohishi-exp/rust-ichibanboshi#184)。応答は
   * `{month, etag}` — etag は opaque な版識別子で、SQLite キャッシュ行の
   * upstream_etag と一致すれば本文を再取得せずに済む。
   *
   * **取れなければ null = キャッシュ不使用 (ライブ取得へ)** — 鮮度の判定材料が
   * 無い以上、古い値を返す側に倒してはならない。60 秒 memo は本文と同じ
   * UpstreamMemo — 同一リクエスト群 (daily と kosoku が同じ月をほぼ同時に引く)
   * の照会を月 1 本に畳む。null (失敗) は memo されず次回再試行。
   */
  private fetchKintaiVersion(
    reader: KintaiReader,
    ym: string,
    timer?: PhaseTimer,
    phase?: string,
  ): Promise<string | null> {
    return this.memoKintaiUpstream(`kintai-version:${ym}`, () =>
      measurePhase(timer, phase ?? "version", () => this.fetchKintaiVersionLive(reader, ym, timer, phase)),
    );
  }

  /** `fetchKintaiVersion` の memo 無し版 — 取り込み直後の強制更新 (Refs #543 PR-3)
   * は「今この瞬間の版」が要るので 60s memo を通さない。 */
  private async fetchKintaiVersionLive(
    reader: KintaiReader,
    ym: string,
    timer?: PhaseTimer,
    phase?: string,
  ): Promise<string | null> {
    try {
      const res = await reader.read(`/api/kintai/version?month=${encodeURIComponent(ym)}`);
      if (!res.ok) {
        console.error(JSON.stringify({ kintai_version: "upstream-error", ym, status: res.status }));
        return null;
      }
      const text = await res.text();
      if (timer && phase) timer.setBytes(phase, text.length);
      const etag = parseVersionResponse(JSON.parse(text));
      if (etag === null) {
        console.error(JSON.stringify({ kintai_version: "bad-shape", ym }));
      }
      return etag;
    } catch (err) {
      console.error(JSON.stringify({ kintai_version: "error", ym, error: describeUnknownError(err) }));
      return null;
    }
  }

  /**
   * kintai 系上流 (`daily` / `kosoku-daily`) の本文取得に DO SQLite キャッシュを
   * 挟む (Refs #543 PR-2)。`UPSTREAM_CACHE=on` の時だけ有効で、off (既定) なら
   * fetchLive をそのまま呼ぶ = 完全に従来経路。
   *
   * 鮮度は条件付き再検証で守る — 上流の版 (etag) が行と一致した時だけ本文を使う。
   * **古い値は一切返さない**:
   *
   * - 版照会が失敗 → キャッシュを読まずライブ取得 (tracker には "live")
   * - 行なし・版不一致 → ライブ取得して gzip upsert ("miss")
   * - キャッシュ層の失敗 (SQLite/gzip/破損本文) も全て握ってライブへ —
   *   キャッシュの不具合がリクエストを落とすことはない
   * - gzip 後 1.9MB 超は格納スキップ (DO SQLite の行 2MB 制限)。phase log に
   *   `cache-skip-*` の 0ms mark で残す
   */
  private async loadKintaiTextWithCache(opts: {
    kind: CacheKind;
    ym: string;
    reader: KintaiReader;
    /** 従来のライブ取得。失敗は null (呼び出し側の従来ハンドリングのまま)。 */
    fetchLive: () => Promise<string | null>;
    timer?: PhaseTimer;
    /** 本文フェーズ名 (cache-skip mark 用)。 */
    phase?: string;
    /** 版照会フェーズ名 ("version-cur" / "version-prev")。 */
    versionPhase?: string;
    tracker?: CacheStateTracker;
    /** email 単位キャッシュ DO の client (Refs #554)。**null ならキャッシュ不使用** —
     * identity が取れない経路 (theearth セッション) は従来どおりライブ取得。 */
    cache?: UpstreamCacheClient | null;
  }): Promise<string | null> {
    const { kind, ym, reader, fetchLive, timer, phase, versionPhase, tracker, cache } = opts;
    if (this.env.UPSTREAM_CACHE !== "on" || !cache) return fetchLive();

    const etag = await this.fetchKintaiVersion(reader, ym, timer, versionPhase);
    if (etag === null) {
      // 版が引けない = 鮮度を判定できない。キャッシュは読まずライブへ (安全側)
      tracker?.add("live");
      return fetchLive();
    }
    try {
      const gz = await cache.getFresh(kind, ym, etag);
      if (gz) {
        const text = await gunzipText(gz);
        tracker?.add("hit");
        return text;
      }
    } catch (err) {
      // 読み出し失敗 (SQLite/破損 gzip) はライブ取得で吸収する (応答は落とさない)
      console.error(
        JSON.stringify({ upstream_cache: "read-error", kind, ym, error: describeUnknownError(err) }),
      );
    }
    tracker?.add("miss");
    const text = await fetchLive();
    if (text !== null) {
      try {
        const gz = await gzipText(text);
        const stored = await cache.put(kind, ym, gz, await this.sha256Hex(gz), etag);
        if (!stored) {
          // 行 2MB 制限: gzip 後 1.9MB 超は格納しない (次回もライブ)。phase log に残す
          timer?.mark(`cache-skip-${phase ?? kind}`, gz.byteLength);
          console.log(JSON.stringify({ upstream_cache: "size-skip", kind, ym, gz_bytes: gz.byteLength }));
        }
      } catch (err) {
        console.error(
          JSON.stringify({ upstream_cache: "write-error", kind, ym, error: describeUnknownError(err) }),
        );
      }
    }
    return text;
  }

  /**
   * 取り込み系 (kintai/fetch・resummarize・拘束 CSV 取込) の完了後に、対象月の
   * 上流キャッシュ (SQLite 行 + 60s memo) を落とす (Refs #543 PR-3)。
   *
   * 「操作者が取り込みを押した = 上流データが動いたかもしれない」の合図なので、
   * 次の読みを必ず再検証 (版照会 → hit/miss) に倒す。**フラグ off でも実行する**
   * — SQL は空振りでも安価で、後からフラグを on にした時に古い行が残らない。
   * memo の無効化はキャッシュ機能と無関係に取り込み直後の画面を最新にする。
   *
   * best-effort — 無効化の失敗で取り込み応答は落とさない (次の読みは版照会で
   * どのみち守られる)。
   *
   * **落とせるのは操作者自身のキャッシュ DO だけ** (Refs #554)。キャッシュを email
   * 単位の DO に分けたため、他人ぶんには手が届かない。ただし鮮度は条件付き再検証が
   * 担保しており (読みは毎回 版照会 → etag 不一致なら miss)、この delete は
   * 「上流の etag が動かなかった場合」に備えた保険という位置づけ。memo (60s、この DO
   * ローカル) の無効化は従来どおり全経路に効く。
   */
  private async invalidateKintaiUpstreamCache(
    months: string[],
    reason: string,
    cache?: UpstreamCacheClient | null,
  ): Promise<void> {
    try {
      for (const ym of months) {
        // 消し漏らすと取り込み直後に古い本文を配る (#633-4 の再発型)
        this.kintaiUpstreamMemo.delete(`daily:${ym}`);
        this.kintaiUpstreamMemo.delete(`kosoku-raw:${ym}`);
        // ★ Refs #633-4: 全項目版 (kintai/diff 用) の memo/永続キャッシュも同時に
        // 落とす。これを忘れると、取り込み直後でも /kintai/diff だけ古い
        // 応答を配り続ける (slim 側だけ最新になり、突合結果とズレる)。
        this.kintaiUpstreamMemo.delete(`kosoku-raw-full:${ym}`);
        this.kintaiUpstreamMemo.delete(`kintai-version:${ym}`);
        if (cache) {
          await cache.delete("daily", ym);
          await cache.delete("kosoku", ym);
          await cache.delete("kosoku-full", ym);
        }
      }
      console.log(JSON.stringify({ upstream_cache: "invalidated", reason, months, owner: Boolean(cache) }));
    } catch (err) {
      console.error(
        JSON.stringify({ upstream_cache: "invalidate-error", reason, error: describeUnknownError(err) }),
      );
    }
  }

  /**
   * kintai/fetch (取り込みボタン) 完了後の daily キャッシュ温め (Refs #543 PR-3)。
   *
   * 取り込みが持っている最新の daily 本文 (refresh=1 で取り直した rawText) を
   * **二度取りせず**そのまま格納する。ただし本文と版の対応がズレると「新しい
   * etag に古い本文」が hit し続ける事故になるため、**取り込み前後の版が一致した
   * 時だけ**格納する (etagBefore/etagAfter の二重確認)。ズレた・版が引けない時は
   * 行を消して次回 miss に倒す (invalidate 済みなので何もしない = 消えたまま)。
   *
   * kosoku 側はここで温めない — 読み経路 (loadKintaiTextWithCache) が miss 時に
   * write-through するため、次の読みが自然に格納する (二度取りもしない)。
   *
   * best-effort — 温めの失敗で取り込み応答は落とさない。
   */
  private async warmDailyCacheAfterIngest(
    reader: KintaiReader,
    ym: string,
    dailyText: string,
    etagBefore: string | null,
    cache: UpstreamCacheClient | null,
  ): Promise<void> {
    if (this.env.UPSTREAM_CACHE !== "on" || etagBefore === null || !cache) return;
    try {
      const etagAfter = await this.fetchKintaiVersionLive(reader, ym);
      if (etagAfter === null || etagAfter !== etagBefore) {
        // 取り込み中に版が動いた / 版が引けない — 温めを見送る (行は invalidate で
        // 消えているので、次の読みが版照会付きで作り直す)
        console.log(
          JSON.stringify({ upstream_cache: "warm-skip", ym, reason: etagAfter === null ? "version-failed" : "version-moved" }),
        );
        return;
      }
      const gz = await gzipText(dailyText);
      const stored = await cache.put("daily", ym, gz, await this.sha256Hex(gz), etagAfter);
      console.log(
        JSON.stringify({ upstream_cache: stored ? "warmed" : "size-skip", kind: "daily", ym, gz_bytes: gz.byteLength }),
      );
    } catch (err) {
      console.error(JSON.stringify({ upstream_cache: "warm-error", ym, error: describeUnknownError(err) }));
    }
  }

  /**
   * 手動キャッシュ warm (`POST /restraint-api/kintai/warm?month=YYYY-MM`、Refs #554)。
   *
   * 上流 (rust-ichibanboshi) をデプロイすると版 (etag) が動いて全月が miss になる
   * (ohishi-exp/rust-ichibanboshi#191)。次に画面を開いた人が 1.7MB × 2 種を月ぶん
   * 払うことになるので、**先に押しておける口**を用意する。cron ではなく手動なのは、
   * 上流キャッシュが DO ごと = `theearth-{会社}:{ユーザー}` ごとに分かれているため —
   * 押した本人の DO が温まり、その人が読むのも同じ DO になる。
   *
   * 1 リクエスト 1 ヶ月。複数月は front が**順番に**叩く (並列にすると 1.7MB 級の
   * 取得が重なり、上流の kosoku 同時実行キャップ (rust-ichibanboshi#188) と競合する)。
   * daily → kosoku も直列。
   *
   * 応答の `daily` / `kosoku` は `CacheStateTracker` の集約そのまま:
   * `hit` = 既に温まっていた / `miss` = 取り直して格納した / `live` = 版が引けず
   * キャッシュ不使用 (温まっていない)。`error` は上流取得に失敗した月。
   */
  private async handleKintaiWarm(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const ym = url.searchParams.get("month") ?? "";
    if (!/^\d{4}-\d{2}$/.test(ym)) {
      return dvrJsonError(400, "month は YYYY-MM で指定してください");
    }
    const cache = await this.remoteUpstreamCache(record.viewerEmail);
    if (!cache) {
      // フラグ off / email 不明。「壊れている」ではないので 200 で伝える
      return Response.json({ month: ym, enabled: false, daily: "off", kosoku: "off", ms: 0 });
    }
    const reader = await this.kintaiReaderFor(record.compId);
    if (!reader) return dvrJsonError(503, KINTAI_WORKER_UNAVAILABLE);
    const startedAt = Date.now();
    const dailyTracker = new CacheStateTracker();
    const kosokuTracker = new CacheStateTracker();

    const dailyText = await this.fetchKintaiDailyText({ reader, ym, tracker: dailyTracker, cache });
    const kosokuRaw = await this.fetchKosokuRaw(reader, ym, undefined, undefined, undefined, kosokuTracker, cache);

    const daily = dailyText === null ? "error" : dailyTracker.aggregate();
    const kosoku = kosokuRaw === null ? "error" : kosokuTracker.aggregate();
    const ms = Date.now() - startedAt;
    console.log(JSON.stringify({ upstream_cache: "warm-manual", month: ym, daily, kosoku, ms }));
    return Response.json({ month: ym, enabled: true, daily, kosoku, ms });
  }

  /**
   * `/api/kintai/daily` の上流本文 (テキスト) をキャッシュ経由で取る (Refs #554)。
   *
   * `buildKintaiSummariesLive` に inline で持っていたものを切り出した — 手動 warm
   * (`/restraint-api/kintai/warm`) が**読みと同じ経路・同じキャッシュ鍵**で温めるため。
   * URL と cache kind をここ 1 箇所に閉じておかないと、warm が別の行を作って
   * 「温めたのに次の読みが miss」になりかねない。
   */
  private fetchKintaiDailyText(opts: {
    reader: KintaiReader;
    ym: string;
    timer?: PhaseTimer;
    phase?: string;
    versionPhase?: string;
    tracker?: CacheStateTracker;
    cache?: UpstreamCacheClient | null;
  }): Promise<string | null> {
    const { reader, ym, timer, phase, versionPhase, tracker, cache } = opts;
    return this.loadKintaiTextWithCache({
      kind: "daily",
      ym,
      reader,
      timer,
      phase,
      versionPhase,
      tracker,
      cache,
      fetchLive: async () => {
        try {
          const res = await reader.read(`/api/kintai/daily?month=${encodeURIComponent(ym)}`);
          if (!res.ok) {
            console.error(JSON.stringify({ wage_report_kintai: "daily-error", month: ym, status: res.status }));
            return null;
          }
          const t = await res.text();
          // 応答サイズを計測に載せる (memo ヒット時はこの loader ごと呼ばれない = bytes 無し)
          if (phase) timer?.setBytes(phase, t.length);
          return t;
        } catch (err) {
          console.error(
            JSON.stringify({ wage_report_kintai: "daily-throw", month: ym, error: describeUnknownError(err) }),
          );
          return null;
        }
      },
    });
  }

  /**
   * `kosoku-daily` の上流生応答 (JSON parse 済み) を月単位で memo する (Refs #508)。
   *
   * wage-report (`loadKosokuShifts`) と `/restraint-api/kintai/kosoku-daily` 中継が
   * **同じ月を別々に取っていた**のを、この 1 本に統一する。`view=timecard` は画面
   * 経路の減量 (ohishi-exp/rust-ichibanboshi#164) — 消費側 (front の
   * `toKosokuDay` / relay の `parseKosokuDaily`) はどちらも欠けた数値を 0、欠けた
   * bool を false に落とすので slim 応答をそのまま食える。未対応の上流は未知 view を
   * 無視して全項目を返すため、デプロイ順序に制約はない。
   *
   * 取れなければ null (memo されず次回再試行)。
   */
  private fetchKosokuRaw(
    reader: KintaiReader,
    ym: string,
    timer?: PhaseTimer,
    phase?: string,
    versionPhase?: string,
    tracker?: CacheStateTracker,
    cache?: UpstreamCacheClient | null,
  ): Promise<unknown> {
    return this.memoKintaiUpstream(`kosoku-raw:${ym}`, async () => {
      const text = await this.loadKintaiTextWithCache({
        kind: "kosoku",
        ym,
        reader,
        timer,
        phase,
        versionPhase,
        tracker,
        cache,
        fetchLive: async () => {
          try {
            const upstream = await reader.read(`/api/kintai/kosoku-daily?month=${encodeURIComponent(ym)}&view=timecard`);
            if (!upstream.ok) {
              console.error(JSON.stringify({ kosoku_raw: "upstream-error", ym, status: upstream.status }));
              return null;
            }
            const t = await upstream.text();
            // 応答サイズを計測に載せる (memo ヒット時はこの loader ごと呼ばれない = bytes 無し)
            if (timer && phase) timer.setBytes(phase, t.length);
            return t;
          } catch (err) {
            console.error(JSON.stringify({ kosoku_raw: "error", ym, error: describeUnknownError(err) }));
            return null;
          }
        },
      });
      if (text === null) return null;
      try {
        return JSON.parse(text) as unknown;
      } catch (err) {
        console.error(JSON.stringify({ kosoku_raw: "error", ym, error: describeUnknownError(err) }));
        return null;
      }
    });
  }

  /**
   * `kosoku-daily` の上流生応答を**全項目版** (`view` 省略) で月単位 memo する
   * (Refs #633-4)。`fetchKosokuRaw` (`view=timecard`、画面経路の減量用) とは
   * **別物** — `/kintai/diff` (オンプレ⇔GCP突合) だけがこちらを使う。
   *
   * ★★ 分ける理由 (親の実測で確定した本番バグ、2026-08-04): `view=timecard` は
   * `rest_minus_minutes` 等 5 項目をキーごと欠く。突合は11分数を全部比較するため、
   * slim 応答を渡すと欠損を0扱いして存在しない差をでっち上げる (2026-06 実測:
   * 「値が違う」26件中23件がこの偽陽性だった)。
   *
   * `memoKintaiUpstream` のキー (`kosoku-raw-full:${ym}`) と DO SQLite 永続キャッシュ
   * の `CacheKind` (`"kosoku-full"`) を、どちらも `fetchKosokuRaw` の slim 経路
   * (`kosoku-raw:${ym}` / `"kosoku"`) と別にする — 混ぜると、他方の呼び出し
   * (wage-report / `/kintai/kosoku-daily` 中継) の memo/キャッシュと入れ替わって
   * 配信される事故になる。
   *
   * 取れなければ null (memo されず次回再試行)。
   */
  private fetchKosokuRawFull(
    reader: KintaiReader,
    ym: string,
    timer?: PhaseTimer,
    phase?: string,
    versionPhase?: string,
    tracker?: CacheStateTracker,
    cache?: UpstreamCacheClient | null,
  ): Promise<unknown> {
    return this.memoKintaiUpstream(`kosoku-raw-full:${ym}`, async () => {
      const text = await this.loadKintaiTextWithCache({
        kind: "kosoku-full",
        ym,
        reader,
        timer,
        phase,
        versionPhase,
        tracker,
        cache,
        fetchLive: async () => {
          try {
            const upstream = await reader.read(`/api/kintai/kosoku-daily?month=${encodeURIComponent(ym)}`);
            if (!upstream.ok) {
              console.error(JSON.stringify({ kosoku_raw_full: "upstream-error", ym, status: upstream.status }));
              return null;
            }
            const t = await upstream.text();
            if (timer && phase) timer.setBytes(phase, t.length);
            return t;
          } catch (err) {
            console.error(JSON.stringify({ kosoku_raw_full: "error", ym, error: describeUnknownError(err) }));
            return null;
          }
        },
      });
      if (text === null) return null;
      try {
        return JSON.parse(text) as unknown;
      } catch (err) {
        console.error(JSON.stringify({ kosoku_raw_full: "error", ym, error: describeUnknownError(err) }));
        return null;
      }
    });
  }

  /**
   * タイムカード側のサマリを**その場で組む** (2026-07-28 決定「R2 やめろ」)。
   *
   * これまでは `kintai/fetch` が R2 へ書いたサマリを wage-report が読んでいたため、
   * **取り込みを回すまで古い値が出続けていた** (実測: 乗務員 1108 / 2026-04 が
   * 打刻由来の 3 勤務・拘束 447h29m のまま。上流の kosoku-daily では 24 勤務・
   * 拘束 172h04m)。サマリは生イベントからいつでも作り直せる派生値なので、
   * **原本を持たない R2 を経由するのをやめて毎回組む**。
   *
   * 素材:
   * - 休暇・休日区分・打刻エラー … `/api/kintai/daily` (CakePHP 中継、上流が SQLite で
   *   read-through しているので 2 回目以降はミリ秒)
   * - 時間 … `/api/kintai/kosoku-daily` (打刻 + 休息、MariaDB 直読み)
   *
   * 前月ぶんも組む — 週40h の月初跨ぎ週が前月の日別を要るため。**前々月から前月へ
   * 跨いだ勤務までは拾わない** (前月の 1 日の週40h がわずかに小さく出るだけで、
   * 当月の賃金には効かない)。
   *
   * **取得先が未設定・上流が落ちている時は null を返す。** 以前はここで呼び出し側が
   * R2 (写し) へ落ちていたが、2026-08-03 決定 (#606-5) でそのフォールバックは撤去済み
   * — null は `loadWageReportSource` で「timecard 行を空にする」に直結する。
   * 握り潰さないよう、null を返す分岐にはそれぞれ理由を残す。
   */
  private async buildKintaiSummariesLive(
    compId: string,
    ym: string,
    prevYm: string,
    cache: UpstreamCacheClient | null,
    timer?: PhaseTimer,
    tracker?: CacheStateTracker,
    /** true なら `kosoku-daily` を**取らない** (Refs 2026-08-04)。`source=gcp` は
     * 時間を GCP `day_summaries` で丸ごと差し替えるので、ここで 1.7MB × 2 か月を
     * 取っても捨てるだけ。休暇・休日区分・打刻エラーは `/api/kintai/daily` 側から
     * 引くので、落としても GCP モードの出力は変わらない。 */
    skipKosoku = false,
  ): Promise<{
    current: Awaited<ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>>;
    prev: Awaited<ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>>;
    /** 当月の拘束を `kosoku-daily` から組めたか (Refs #980)。`null` は
     * 「取りに行っていない」= `skipKosoku` (`source=gcp`)。呼び出し側が応答に
     * 載せるので、**握り潰さずここから上げる** — 無いと「打刻だけで組んだ表」を
     * 画面が正常として出す (本番で 97 名ぶん発生、#980)。 */
    kosokuCurrent: KosokuShiftsState | null;
  } | null> {
    const reader = await this.kintaiReaderFor(compId);
    if (!reader) {
      console.error(JSON.stringify({ wage_report_kintai: "live-not-configured", comp_id: compId, ym }));
      return null;
    }

    const fetchDaily = async (
      month: string,
      phase: string,
      versionPhase: string,
    ): Promise<TimecardDailyRow[] | null> => {
      const text = await this.fetchKintaiDailyText({
        reader,
        ym: month,
        timer,
        phase,
        versionPhase,
        tracker,
        cache,
      });
      if (text === null) return null;
      try {
        const body = JSON.parse(text) as { rows?: unknown };
        return Array.isArray(body.rows) ? (body.rows as TimecardDailyRow[]) : null;
      } catch (err) {
        console.error(
          JSON.stringify({ wage_report_kintai: "daily-throw", month, error: describeUnknownError(err) }),
        );
        return null;
      }
    };

    // **同じ月を 2 度取らない。** 当月ぶんは「前月 + 当月」の勤務が要るが、前月ぶんも
    // 同じ前月を使い回せる。最初の版は 3 回取っており (1 回 1.7MB)、画面が
    // 「勤務を読み込んでいます…」から進まなくなった (2026-07-28 本番で発覚)
    const [dailyCurrent, dailyPrev, shiftsCurrent, shiftsPrev] = await Promise.all([
      measurePhase(timer, "daily-cur", () =>
        this.memoKintaiUpstream(`daily:${ym}`, () => fetchDaily(ym, "daily-cur", "version-cur")),
      ),
      // ★ `source=gcp` では前月の打刻を取らない (2026-08-04 実測)。前月の days は
      // 週40h の月初跨ぎ週にしか使わず、GCP モードではその時間も GCP で差し替わる。
      // theearth 側の前月サマリは `wage-source` から来るので、前月の行自体は消えない。
      // 失うのは「前月末の跨ぎ週にいるタイムカード専任者 (事務員) の祝日・会社指定休
      // 判定」だけ (日曜=法定休日は日付から出せる)。
      // 実測ではこれで daily-prev 2736ms / version-prev 2681ms / build-prev 2951ms が消える
      skipKosoku
        ? Promise.resolve(null)
        : measurePhase(timer, "daily-prev", () =>
            this.memoKintaiUpstream(`daily:${prevYm}`, () =>
              fetchDaily(prevYm, "daily-prev", "version-prev"),
            ),
          ),
      // kosoku の memo は fetchKosokuRaw の生応答層にある (Refs #508) — 画面の
      // `/kintai/kosoku-daily` 中継と同じ月を共有するため、ここでは重ねない
      skipKosoku
        ? Promise.resolve(null)
        : measurePhase(timer, "kosoku-cur", () =>
            this.loadKosokuShifts(reader, [ym], timer, "kosoku-cur", "version-cur", tracker),
          ),
      skipKosoku
        ? Promise.resolve(null)
        : measurePhase(timer, "kosoku-prev", () =>
            this.loadKosokuShifts(reader, [prevYm], timer, "kosoku-prev", "version-prev", tracker),
          ),
    ]);
    // 当月の勤務 = 前月から跨いだ分 + 当月分 (`kosokuPartsByDate` が当月に落ちる分だけ拾う)
    const kosokuCurrent = mergeKosokuShiftMaps(shiftsPrev?.shifts ?? null, shiftsCurrent?.shifts ?? null);
    // ★ 応答に載せる判定は **当月だけ**を見る (Refs #980)。上の merge は「片方が
    // null ならもう一方をそのまま返す」ので、**当月が落ちて前月だけ取れた時も
    // 非 null になる** — `kosokuCurrent` の真偽で判定すると「当月が取れた」と
    // 読めてしまう (既存の log の `kosoku` が今そうなっている)
    const kosokuState = kosokuShiftsState(shiftsCurrent);
    const kosokuPrev = shiftsPrev?.shifts ?? null;
    // 当月の `/api/kintai/daily` が取れないと賃金の素材が無い。R2 へは落とさず null
    // (呼び出し側で timecard 行が空になる、#606-5) — 握り潰さずここで理由を残す
    if (!dailyCurrent) {
      console.error(JSON.stringify({ wage_report_kintai: "live-daily-missing", comp_id: compId, ym }));
      return null;
    }

    const build = async (
      month: string,
      rows: TimecardDailyRow[] | null,
      shifts: Map<string, KosokuShift[]> | null,
    ) => {
      if (!rows) return { summaries: [], noDataDrivers: [] };
      const { schedules, approved, scopes, nightShift } = await this.loadKintaiInputs(compId, month);
      const scopeOf = (driverCd: string) => scopes.get(driverCd) ?? { branchCode: null, jobName: null };
      const { summaries } = summarizeTimecardMonth(rows, {
        yearMonth: month,
        dailyWorkMinutesFor: workScheduleMinutesResolver(schedules, scopes, month),
        approvedHolidayWork: approved,
        isClerical: (driverCd) => isClericalJob(scopeOf(driverCd).jobName),
        isNightShift: (driverCd) => nightShift.has(driverCd),
        today: formatJstDate(new Date()),
        ...(shifts
          ? {
              kosokuPartsFor: (driverCd: string) => {
                const s = shifts.get(driverCd);
                return s ? kosokuPartsByDate(s, month) : null;
              },
            }
          : {}),
      });
      return {
        summaries: summaries.map((data) => ({ data, fetchedAt: null, lastVerifiedAt: null })),
        noDataDrivers: [] as string[],
      };
    };

    const [current, prev] = await Promise.all([
      measurePhase(timer, "build-cur", () => build(ym, dailyCurrent, kosokuCurrent)),
      measurePhase(timer, "build-prev", () => build(prevYm, dailyPrev, kosokuPrev)),
    ]);
    console.log(
      JSON.stringify({
        wage_report_kintai: "live",
        comp_id: compId,
        ym,
        drivers: current.summaries.length,
        kosoku: kosokuCurrent ? "yes" : "no",
        // 「取れなかった」と「形が読めなかった」を log でも分ける (Refs #960) —
        // 後者は取り込み直しでは直らないので、調べる先が変わる
        kosoku_unreadable: shiftsCurrent?.unreadable === true,
        // ★ 既存の `kosoku` は**前月だけ取れた時も "yes"** になる (上の merge)。
        // 本番ログの追跡を切らないよう既存の値は変えず、当月だけを見た判定を足す
        // (これが応答に載る値、Refs #980)
        kosoku_current: kosokuState,
      }),
    );
    return { current, prev, kosokuCurrent: kosokuState };
  }

  /**
   * `kosoku-daily` を当月 + 前月ぶん取って乗務員CD 引きにまとめる (2026-07-28)。
   *
   * **取れなければ `shifts: null`** — 取り込み自体は止めず、呼び出し側が従来どおり
   * 打刻から組んだ上で warning を出す。片方だけ取れた場合は取れた方だけを使う (前月が
   * 落ちても当月の勤務は正しく、月初に跨いだ勤務が欠けるだけで済む)。
   *
   * **`unreadable` は「取れなかった」とは別** (Refs #960)。上流の応答が `drivers` 配列
   * でも `days` 配列でもない形だと `parseKosokuDaily` は空 Map を返すので、`shifts` は
   * null にならず呼び出し側は「取れた」と読む。結果、時間が全員ぶん静かに打刻由来へ
   * 落ちる。**取り込み直しでは直らない**ので警告も別文言にする — 判定は
   * **当月 (`months[0]`) だけ**を見る。前月は元々「取れなくても当月は正しい」扱いで、
   * 読めなくても失うのは月初に跨いだ勤務だけだから。
   *
   * timer/phase はフェーズ計測用 (Refs #543 PR-1、任意) — 応答サイズを phase に載せる。
   */
  private async loadKosokuShifts(
    reader: KintaiReader,
    months: string[],
    timer?: PhaseTimer,
    phase?: string,
    versionPhase?: string,
    tracker?: CacheStateTracker,
  ): Promise<{ shifts: Map<string, KosokuShift[]> | null; unreadable: boolean }> {
    const fetchMonth = async (ym: string): Promise<KosokuParseResult<KosokuShift[]> | null> => {
      // 賃金計算 (wage-report) の経路 — 画面の `/kintai/kosoku-daily` 中継と
      // 同じ生応答 memo を共有する (Refs #508)。view=timecard の slim 応答でも
      // parseKosokuDaily は欠けた数値を 0 に落とすので同じ形に畳める
      const body = await this.fetchKosokuRaw(reader, ym, timer, phase, versionPhase, tracker);
      return body == null ? null : parseKosokuDaily(body);
    };
    const results = await Promise.all(months.map(fetchMonth));
    // 当月 (先頭) が取れていないと時間が丸ごと出ないので、その時は諦める
    if (!results[0]) return { shifts: null, unreadable: false };
    const merged = new Map<string, KosokuShift[]>();
    for (const result of results) {
      if (!result) continue;
      for (const [driverCd, shifts] of result.map) {
        merged.set(driverCd, [...(merged.get(driverCd) ?? []), ...shifts]);
      }
    }
    return { shifts: merged, unreadable: results[0].unreadable };
  }

  /**
   * 突合用に `view=compare` で当月 + 前月を取る (Refs ohishi-exp/rust-ichibanboshi#157)。
   *
   * 既定の応答は 1 日 19 キー・全乗務員で **1.73 MB** あるが、突合が使うのは日付・拘束・
   * フェリー控除と暦日按分用の `parts` だけ。絞ると **256 KB (実測 6.8 分の 1)**。
   * この経路は社内から Cloudflare Tunnel を通るので、サイズがそのまま応答時間になる
   * (実測: DB 0.48 秒 / rust 0.46 秒 なのにブラウザで 14〜57 秒)。
   *
   * 前月も取るのは月初の暦日按分のため (前月から跨いだ勤務が当月 1 日に落ちる)。
   * **紙の再現値との差 (`paper_drift_by_date`) は当月の応答からだけ**読む — 紙も
   * この再現も月単位で閉じている (Refs ohishi-exp/rust-ichibanboshi#179)。
   * 取れなければ shifts は null (呼び出し側が ours 欠けとして突合を続ける)。
   *
   * **`oursUnreadable` は「取れなかった」とは別** (Refs #960)。当月の応答が `drivers`
   * 配列でも `days` 配列でもない形だと、shifts も日別マップ 6 本も**空だが null では
   * ない**ので、突合は「こちら側 0 分」を全乗務員・全日に置いて紙の値をまるごと差に
   * し、cause の実額も全部 0 になって差が「未説明」に化ける。判定は**当月だけ**を
   * 見る — 前月は元々「取れなくてもよい」補助で、日別マップも当月からしか読まない。
   */
  private async loadCompareKosoku(
    reader: KintaiReader,
    ym: string,
  ): Promise<{
    shifts: Map<string, KosokuShift[]> | null;
    /** 当月の応答がどちらの形にも当てはまらなかった (Refs #960)。 */
    oursUnreadable: boolean;
    paperDriftByDriver: Map<string, Map<string, number>>;
    paperOutsideByDriver: Map<string, Map<string, number>>;
    oursOutsideByDriver: Map<string, Map<string, number>>;
    minusUnkoByDriver: Map<string, Map<string, number>>;
    gapMidnightByDriver: Map<string, Map<string, number>>;
    ferryMinusByDriver: Map<string, Map<string, number>>;
  }> {
    const fetchMonth = async (month: string): Promise<unknown | null> => {
      try {
        const upstream = await reader.read(`/api/kintai/kosoku-daily?month=${encodeURIComponent(month)}&view=compare`);
        if (!upstream.ok) {
          console.error(
            JSON.stringify({ kintai_fetch_kosoku: "upstream-error", ym: month, status: upstream.status }),
          );
          return null;
        }
        return JSON.parse(await upstream.text());
      } catch (err) {
        console.error(
          JSON.stringify({ kintai_fetch_kosoku: "error", ym: month, error: describeUnknownError(err) }),
        );
        return null;
      }
    };
    const [curBody, prevBody] = await Promise.all([fetchMonth(ym), fetchMonth(prevYmOf(ym))]);
    const paperDriftByDriver =
      curBody == null ? new Map<string, Map<string, number>>() : parsePaperDriftByDriver(curBody).map;
    // 紙だけが数える勤務外の分も当月応答からだけ読む (Refs #546 / rust#182)
    const paperOutsideByDriver =
      curBody == null
        ? new Map<string, Map<string, number>>()
        : parsePaperOutsideByDriver(curBody).map;
    const oursOutsideByDriver =
      curBody == null
        ? new Map<string, Map<string, number>>()
        : parseOursOutsideByDriver(curBody).map;
    // 紙が引く 運行開始 → 始業 も当月応答からだけ読む (cause "minus-unko" の実額)
    const minusUnkoByDriver =
      curBody == null ? new Map<string, Map<string, number>>() : parseMinusUnkoByDriver(curBody).map;
    // 深夜を跨ぐ継ぎ目の暦日配分の差も当月応答からだけ読む (cause "gap-midnight" の実額)
    const gapMidnightByDriver =
      curBody == null
        ? new Map<string, Map<string, number>>()
        : parseGapMidnightByDriver(curBody).map;
    // フェリー控除の日別マップも当月応答からだけ読む (rust#181 — 勤務に貼れない日がある)
    const ferryMinusByDriver =
      curBody == null ? new Map<string, Map<string, number>>() : parseFerryMinusByDriver(curBody).map;
    // 当月が取れていないと時間が丸ごと出ないので、その時は諦める
    if (curBody == null) {
      return {
        shifts: null,
        // 取れなかっただけ。形が読めなかったわけではないので false (Refs #960)
        oursUnreadable: false,
        paperDriftByDriver,
        paperOutsideByDriver,
        oursOutsideByDriver,
        minusUnkoByDriver,
        gapMidnightByDriver,
        ferryMinusByDriver,
      };
    }
    const merged = new Map<string, KosokuShift[]>();
    // 当月の「形が読めたか」だけを呼び出し側へ運ぶ (Refs #960)
    const curParsed = parseKosokuDaily(curBody);
    for (const parsed of [curParsed, prevBody == null ? null : parseKosokuDaily(prevBody)]) {
      if (parsed == null) continue;
      for (const [driverCd, shifts] of parsed.map) {
        merged.set(driverCd, [...(merged.get(driverCd) ?? []), ...shifts]);
      }
    }
    return {
      shifts: merged,
      oursUnreadable: curParsed.unreadable,
      paperDriftByDriver,
      paperOutsideByDriver,
      oursOutsideByDriver,
      minusUnkoByDriver,
      gapMidnightByDriver,
      ferryMinusByDriver,
    };
  }

  // R2 突合マスタ (salary-cd-map) → 社員マスタの取り込み
  // (`POST /restraint-api/employee-master/import-cd-map`) は本番移行完了により
  // 撤去した (2026-07-25、Refs #367)。移行後は 27324455 が 183 名・75700192 は
  // R2 マスタ自体を持たない = `migratable` が両会社で false になったのを確認済み。
  // 社員の登録経路は「給与DBから取り込み」(`/api/kyuyo/employees`) と給与明細
  // CSV の「未登録 N 名をマスタへ登録」(PUT) の 2 本に一本化されている。

  /** month クエリ ("YYYY-MM") を検証して {year, month, ym} を返す。不正は null。 */
  private parseMonthParam(url: URL): { year: number; month: number; ym: string } | null {
    const m = (url.searchParams.get("month") ?? "").match(/^(\d{4})-(\d{2})$/);
    if (!m) return null;
    const year = parseInt(m[1], 10);
    const month = parseInt(m[2], 10);
    if (month < 1 || month > 12) return null;
    return { year, month, ym: `${m[1]}-${m[2]}` };
  }

  /** 指定月の summary latest 一覧を R2 から読む (wage-report と archive/summaries
   * の共通処理)。noData マーカーは summaries から分離して返す。
   *
   * `prefix` 省略時は theearth 由来 (`restraint/`)。タイムカード由来は同じ形の
   * サマリを別 prefix (`kintai/`) に置いてあるので、そちらを読む時だけ指定する
   * (Refs #424 PR-D)。 */
  private async loadMonthSummaries(
    bucket: R2Bucket,
    compId: string,
    ym: string,
    prefix: string = this.env.RESTRAINT_R2_PREFIX || "restraint",
  ): Promise<{
    summaries: Array<{ data: RestraintDriverSummary; fetchedAt: string | null; lastVerifiedAt: string | null }>;
    noDataDrivers: string[];
  }> {
    const objects = await this.listAllR2(bucket, `${prefix}/${compId}/${ym}/summary/`);
    const latests = objects.filter((o) => o.key.endsWith("/latest.json"));
    const summaries: Array<{ data: RestraintDriverSummary; fetchedAt: string | null; lastVerifiedAt: string | null }> = [];
    const noDataDrivers: string[] = [];
    // 乗務員ごとの latest.json は並列に読む — 逐次 GET だと乗務員数 × RTT で
    // 月表示が数秒かかる (同時接続数は runtime が自動で絞る)
    const loaded = await Promise.all(
      latests.map(async (meta) => {
        const obj = await bucket.get(meta.key);
        if (!obj) return null; // list 後に消えた場合はスキップ
        try {
          return { meta, parsed: JSON.parse(await obj.text()) as unknown };
        } catch {
          console.error(JSON.stringify({ restraint_archive: "broken-summary", key: meta.key }));
          return null;
        }
      }),
    );
    for (const entry of loaded) {
      if (!entry) continue;
      const { meta, parsed } = entry;
      const record = parsed as { noData?: unknown; driverCd?: unknown };
      if (record.noData === true) {
        noDataDrivers.push(typeof record.driverCd === "string" ? record.driverCd : "");
        continue;
      }
      // v1 summary (days なし) も読めるよう防御的に補完する
      const summary = parsed as RestraintDriverSummary & { days?: unknown };
      summaries.push({
        data: { ...summary, days: Array.isArray(summary.days) ? (summary.days as RestraintSummaryDay[]) : [] },
        fetchedAt: meta.customMetadata?.fetchedAt ?? null,
        lastVerifiedAt: meta.customMetadata?.lastVerifiedAt ?? null,
      });
    }
    summaries.sort((a, b) => a.data.driverCd.localeCompare(b.data.driverCd, undefined, { numeric: true }));
    return { summaries, noDataDrivers };
  }

  /** GET /restraint-api/archive/summaries?month=YYYY-MM — R2 の summary latest 一覧。 */
  private async handleArchiveSummaries(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const { summaries, noDataDrivers } = await this.loadMonthSummaries(bucket, record.compId, parsed.ym);
    return Response.json({ month: parsed.ym, summaries, no_data_drivers: noDataDrivers });
  }

  /** GET /restraint-api/archive/csv-list?month=YYYY-MM — 生 CSV (latest/版/履歴) の一覧。 */
  private async handleArchiveCsvList(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const base = `${prefix}/${record.compId}/${parsed.ym}/csv/`;
    const objects = await this.listAllR2(bucket, base);
    const entries = objects.map((o) => {
      const rel = o.key.slice(base.length); // "{range}/latest.csv" 等
      const [range, file] = [rel.slice(0, rel.lastIndexOf("/")), rel.slice(rel.lastIndexOf("/") + 1)];
      const kind = file === "latest.csv" ? "latest" : file === "history.jsonl" ? "history" : "version";
      return {
        key: o.key,
        range,
        file,
        kind,
        size: o.size,
        fetched_at: o.customMetadata?.fetchedAt ?? null,
        last_verified_at: o.customMetadata?.lastVerifiedAt ?? null,
      };
    });
    return Response.json({ month: parsed.ym, entries });
  }

  /** GET /restraint-api/archive/csv?key= — R2 の生 CSV 素通しダウンロード。
   * key は自 comp の csv 配下のみ許可する (他社 prefix・summary 等は 400)。 */
  private async handleArchiveCsvDownload(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const key = url.searchParams.get("key") ?? "";
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const allowed = `${prefix}/${record.compId}/`;
    if (!key.startsWith(allowed) || !key.includes("/csv/") || key.includes("..") || !key.endsWith(".csv")) {
      return dvrJsonError(400, "key が不正です (自社の拘束 CSV アーカイブのみ取得できます)");
    }
    const obj = await bucket.get(key);
    if (!obj) return dvrJsonError(404, "指定の CSV が見つかりません");
    const filename = key.slice(allowed.length).replace(/[^A-Za-z0-9._-]/g, "_");
    return new Response(obj.body, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=Shift_JIS",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
      },
    });
  }

  /** GET /restraint-api/archive/history?month=YYYY-MM&range= — 確認履歴 (JSONL) の閲覧。 */
  private async handleArchiveHistory(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const range = url.searchParams.get("range") ?? "all";
    if (!/^(all|\d{1,8}-\d{1,8})$/.test(range)) {
      return dvrJsonError(400, "range は all または {from}-{to} で指定してください");
    }
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const key = `${prefix}/${record.compId}/${parsed.ym}/csv/${range}/history.jsonl`;
    const obj = await bucket.get(key);
    if (!obj) return Response.json({ month: parsed.ym, range, entries: [] });
    const text = await obj.text();
    const entries = text
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        try {
          return JSON.parse(l) as unknown;
        } catch {
          return { raw: l };
        }
      });
    return Response.json({ month: parsed.ym, range, entries });
  }

  /** 指定 prefix 配下の月ディレクトリ (YYYY-MM) を降順で列挙する。 */
  private async listMonthDirs(bucket: R2Bucket, base: string): Promise<string[]> {
    const months: string[] = [];
    let cursor: string | undefined;
    do {
      const res: R2Objects = await bucket.list({ prefix: base, delimiter: "/", cursor });
      for (const p of res.delimitedPrefixes) {
        const m = p.slice(base.length).match(/^(\d{4}-\d{2})\/$/);
        if (m) months.push(m[1]);
      }
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    months.sort((a, b) => b.localeCompare(a));
    return months;
  }

  /** GET /restraint-api/archive/months — アーカイブが存在する月 (YYYY-MM) の
   * 一覧 (降順)。年月タブ UI と一括再計算・一括印刷の対象列挙に使う。R2 の
   * delimited list で月ディレクトリだけ拾う (wage-master 等の非月 prefix は除外)。
   * `kintai_months` はタイムカード取り込み済みの月 (別 prefix、月タブの
   * バッジ表示用。Refs #460)。 */
  private async handleArchiveMonths(record: TheearthSessionRecord): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const kintaiPrefix = this.env.KINTAI_R2_PREFIX || "kintai";
    const [months, kintaiMonths, ichibanSynced] = await Promise.all([
      this.listMonthDirs(bucket, `${prefix}/${record.compId}/`),
      this.listMonthDirs(bucket, `${kintaiPrefix}/${record.compId}/`),
      this.listIchibanSyncedMonths(record.compId),
    ]);
    return Response.json({
      months,
      kintai_months: kintaiMonths,
      ichiban_months: ichibanSynced.theearth,
      // timecard 側が ichiban へ同期済みの月 (#611 の無人同期、Refs #614)。
      // 「高速表示可」バッジの判定自体は theearth 基準のまま変えない (#606-5 で
      // timecard は live-build 一本化済み、同期の有無は表示速度に効かない) が、
      // 画面がどちらの source までバックフィルが進んでいるかを読めるようにする
      ichiban_months_timecard: ichibanSynced.timecard,
      // kintai 上流キャッシュ (daily+kosoku 両方) が揃っている月 — 月タブの
      // 「高速表示可」バッジの 2 段階表示用 (Refs #543 followup)。閲覧者自身の
      // キャッシュ DO に問い合わせる (Refs #554) — バッジは「自分にとって速いか」
      kintai_cached_months: await this.kintaiCachedMonths(record.viewerEmail),
    });
  }

  /** 「高速表示可」バッジ用: kintai 上流キャッシュが揃っている月 (Refs #543 followup)。
   * フラグ off / email 不明ではキャッシュが読まれない = 「速い」表示が嘘になるので空。
   * 失敗しても archive/months 自体は落とさない (バッジが弱表示になるだけ)。 */
  private async kintaiCachedMonths(email: string | undefined): Promise<string[]> {
    try {
      const cache = await this.remoteUpstreamCache(email);
      if (!cache) return [];
      return await cache.monthsWithBothKinds();
    } catch (err) {
      console.error(JSON.stringify({ upstream_cache: "months-error", error: describeUnknownError(err) }));
      return [];
    }
  }

  /** ichiban に拘束サマリが push 済みの月一覧、theearth と timecard の両方
   * (Refs #460、#614)。月タブの「高速表示可」バッジ (theearth 基準) と未同期時の
   * バックフィル案内、および timecard 側の無人同期 (#611) がどこまで進んでいるかの
   * 画面表示に使う。best-effort — 未設定・失敗は両方空 (バッジが出ないだけで
   * 月タブは従来どおり動く)。 */
  private async listIchibanSyncedMonths(compId: string): Promise<{ theearth: string[], timecard: string[] }> {
    const read = this.restraintReader(`/api/restraint/synced-months?comp=${encodeURIComponent(compId)}`);
    if (!read) {
      console.log(JSON.stringify({ restraint_synced_months: "skipped-not-configured", comp_id: compId }));
      return { theearth: [], timecard: [] };
    }
    try {
      const res = await read();
      if (!res.ok) {
        console.error(
          JSON.stringify({
            restraint_synced_months: "upstream-error",
            comp_id: compId,
            status: res.status,
            body: (await res.text()).slice(0, 200),
          }),
        );
        return { theearth: [], timecard: [] };
      }
      const raw = (await res.json()) as { entries?: unknown };
      if (!Array.isArray(raw.entries)) {
        console.error(JSON.stringify({ restraint_synced_months: "bad-shape", comp_id: compId }));
        return { theearth: [], timecard: [] };
      }
      const entries = raw.entries.filter(
        (e): e is { source: string, month: string } =>
          typeof e === "object" && e !== null
          && typeof (e as { source?: unknown }).source === "string"
          && typeof (e as { month?: unknown }).month === "string",
      );
      // source 別に集計する (#614) — 「高速表示可」の判定自体は theearth 基準の
      // ままだが (fan-out を支配するのは theearth 側)、timecard 側の無人同期
      // (#611) がどこまで進んでいるかも画面が読めるようにする
      const monthsOf = (source: "theearth" | "timecard") =>
        [...new Set(entries.filter((e) => e.source === source).map((e) => e.month))].sort((a, b) =>
          b.localeCompare(a)
        );
      const theearth = monthsOf("theearth");
      const timecard = monthsOf("timecard");
      console.log(
        JSON.stringify({
          restraint_synced_months: "ok",
          comp_id: compId,
          months: theearth.length,
          months_timecard: timecard.length,
        }),
      );
      return { theearth, timecard };
    } catch (err) {
      console.error(
        JSON.stringify({ restraint_synced_months: "error", comp_id: compId, error: describeUnknownError(err) }),
      );
      return { theearth: [], timecard: [] };
    }
  }

  /** POST /restraint-api/archive/resummarize?month=YYYY-MM — R2 に保存済みの
   * 生 CSV (`csv/{range}/latest.csv`) からサマリを再計算して保存し直す
   * (theearth には触らない)。summary スキーマの更新 (v1 → v2 の日別データ・
   * 派生指標追加など) を過去アーカイブへ適用する経路。
   *
   * **CSV 側の lastVerifiedAt / 確認履歴は更新しない** — theearth で内容を
   * 確認したわけではないため。書くのは summary の latest + 版だけ (内容が
   * 変わらなければ putVersionedR2 が版を増やさず lastVerifiedAt だけ進むが、
   * これは「保存済み CSV から同じサマリが再現された」ことの記録として正しい)。
   *
   * **timecard 版はこれの対になるものを作らない** (2026-08-03 判断、#614)。
   * ここでの再計算は「保存済みの生 CSV から表示用サマリを組み直す」もので、
   * timecard 側は `loadWageReportSource` が wage-report のたびに
   * `buildKintaiSummariesLive` で打刻 + kosoku-daily から毎回組み直しており
   * (#606-5、写しフォールバック無し)、再計算し直すべき「古い表示用サマリ」が
   * そもそも存在しない。突合・履歴用の写し (R2 kintai/ prefix・D1・ichiban) の
   * 更新は #611 の無人同期 (毎日 JST 4:00 の cron/restraint-sync) が担うため、
   * 手動再計算の口も要らない。 */
  private async handleArchiveResummarize(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const base = `${prefix}/${record.compId}/${parsed.ym}/csv/`;
    const objects = await this.listAllR2(bucket, base);
    const latests = objects.filter((o) => o.key.endsWith("/latest.csv"));
    const ts = restraintVersionTimestamp(new Date());
    let csvCount = 0;
    let summariesWritten = 0;
    let newVersions = 0;
    const errors: string[] = [];
    const d1Entries: RestraintD1Entry[] = [];
    for (const meta of latests) {
      const obj = await bucket.get(meta.key);
      if (!obj) continue;
      try {
        const text = new TextDecoder("shift_jis").decode(await obj.arrayBuffer());
        const report = parseRestraintCsv(text);
        const limit = report.maxRestraintHours !== null ? report.maxRestraintHours * 60 : null;
        const range = meta.key.slice(base.length, meta.key.length - "/latest.csv".length);
        const paths = restraintR2Paths(prefix, record.compId, parsed.year, parsed.month, range);
        for (const block of report.drivers) {
          const summary = summarizeRestraintDriver(block, limit);
          const body = stableSummaryBody(record.compId, parsed.year, parsed.month, summary);
          const wrote = await this.putVersionedR2(
            bucket,
            paths.summaryLatest(summary.driverCd),
            paths.summaryVersion(summary.driverCd, ts),
            body,
            "application/json",
            ts,
          );
          summariesWritten++;
          if (wrote.changed) {
            newVersions++;
            await this.pruneRestraintVersions(bucket, paths.summaryDir(summary.driverCd));
          }
          d1Entries.push({
            kind: "summary",
            summary,
            meta: { sha256: wrote.sha256, fetchedAt: wrote.fetchedAt, lastVerifiedAt: ts },
          });
        }
        csvCount++;
      } catch (err) {
        errors.push(`${meta.key}: ${describeUnknownError(err)}`);
        console.error(JSON.stringify({ restraint_resummarize: "error", key: meta.key, error: describeUnknownError(err) }));
      }
    }
    await this.upsertRestraintSummariesD1(record.compId, "theearth", parsed.ym, d1Entries);
    const restraintPush = await this.pushRestraintSummariesToIchiban(record.compId, "theearth", parsed.ym, d1Entries);
    // 上流キャッシュの無効化 (Refs #543 PR-3)。resummarize 自体は kintai 上流を
    // 変えないが、「操作者が再計算した = 表示を最新にしたい」合図なので、次の
    // kintai 読みを再検証に倒す (最新テキストは持っていないので put はしない)
    this.invalidateKintaiUpstreamCache([parsed.ym, prevYmOf(parsed.ym)], "resummarize");
    return Response.json({
      month: parsed.ym,
      csv_processed: csvCount,
      summaries_written: summariesWritten,
      summaries_new_version: newVersions,
      errors,
      // push の結果 (勤怠 Worker)。D1 へ全月 resummarize するとき
      // Worker 側が skipped・失敗でないことをここで確かめる (Refs ohishi-exp/rust-ichibanboshi#322)
      restraint_push: restraintPush,
    });
  }

  /** wage-report の素材 (当月+前月 × theearth+timecard のサマリ) を読む
   * (Refs #452 / rust-ichibanboshi#106 Phase 3c)。
   *
   * **theearth 側** (`current` / `prev`) はまず ichiban の
   * `GET /api/restraint/wage-source` を 1 fetch — Phase 3b の push が溜めた写しで、
   * 従来の R2 GET 約300本 (fan-out) を置き換える。フォールバックは 2 段
   * (theearth 側にのみ適用。timecard 側は下記の通り別扱い):
   *
   * - fetch 自体の失敗 / 未設定環境 → 全部 R2 (従来経路そのまま)
   * - fetch は成功したが特定の (source, 月) の**写しを信じられない** →
   *   その piece だけ R2 から読む。判定は `wageSourceMonthR2Fallback` (pure):
   *   未 push (`synced_at` null、過渡期・新月の初回) と、**push 済みなのに写しが
   *   summaries も no_data_drivers も空** (#812 — R2 に在るのに表が空になっていた)。
   *   理由はログのタグ (`r2-piece-fallback` / `r2-empty-copy-fallback`) で分かれる。
   *
   * **timecard 側** (`kintaiCurrent` / `kintaiPrev`) は **`buildKintaiSummariesLive`
   * の成否だけで決める** (2026-08-03 決定、#606-5 — 写しフォールバックを撤去)。
   * ichiban `wage-source` の `current_timecard`/`prev_timecard` も R2 (`kintai/`
   * prefix) も「`kintai/fetch` (取り込みボタン) が最後に押された時点の写し」でしか
   * なく、押し直す無人経路が無い (cron にも MCP にも `/restraint-api/kintai/fetch`
   * を叩く口が無い)。化石を読むと「493時間」「月まるごと空」のような値を
   * 「正しい拘束時間」として黙って表示しかねない (実測、#606-5)。
   * **live が失敗したら timecard 行は空にする** — 古い値を出すより欠ける方を選ぶ
   * (親判断)。失敗は `kintaiLive: false` で呼び出し側まで伝え、console.error でも
   * 残す (「黙って空」は不可)。
   */
  private async loadWageReportSource(
    bucket: R2Bucket,
    compId: string,
    ym: string,
    prevYm: string,
    cache: UpstreamCacheClient | null,
    timer?: PhaseTimer,
    tracker?: CacheStateTracker,
    /** `source=gcp` 用。`buildKintaiSummariesLive` の同名引数へそのまま渡す。 */
    skipKosoku = false,
    /** `KINTAI_COMP_ID` の会社でない (Refs #1133 c1133-8)。打刻はオンプレの 1 社ぶん
     * しか無いので live-build を呼ばず「空の月」にする — 失敗ではないので
     * `kintaiLive: true` (未設定の warning は呼び出し側が出す)。 */
    skipTimecard = false,
  ): Promise<{
    current: Awaited<ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>>;
    prev: Awaited<ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>>;
    kintaiCurrent: Awaited<ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>>;
    kintaiPrev: Awaited<ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>>;
    /** timecard 側 live-build の成否。false なら kintaiCurrent/kintaiPrev は
     * 空 (`{ summaries: [], noDataDrivers: [] }`)。呼び出し側 (`handleWageReport`)
     * は warnings 等で応答から観測できるようにすること (#606-5、握り潰し禁止)。 */
    kintaiLive: boolean;
    /** 当月の拘束を `kosoku-daily` から組めたか (Refs #980)。**`kintaiLive: false`
     * の時は `null`** — timecard 行が 1 行も無いので「打刻だけで組まれた表」自体が
     * 存在せず、`"no"` を返すと上の live 失敗の warning と別のことを言い出す。 */
    kintaiKosoku: KosokuShiftsState | null;
  }> {
    // タイムカード側は **R2 も ichiban の写しも読まず、live-build の成否だけで決める**
    // (2026-07-28「R2 やめろ」決定 → 2026-08-03 に写しフォールバックも撤去、#606-5)。
    // 上の docstring 参照。
    // ★ ここで await しない (2026-08-04 実測)。timecard 側 (打刻) と theearth 側
    // (`wage-source`) は互いに独立なのに直列で待っており、`source` が
    // kintai-live 1,762ms + wage-source 1,083ms = 2,855ms とほぼ完全な足し算に
    // なっていた。下の `resolveLive()` を await する場所まで走らせ続ける。
    const emptyKintaiMonth: Awaited<ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>> = {
      summaries: [],
      noDataDrivers: [],
    };
    const livePromise = skipTimecard
      ? Promise.resolve({ current: emptyKintaiMonth, prev: emptyKintaiMonth, kosokuCurrent: null })
      : measurePhase(timer, "kintai-live", () =>
          this.buildKintaiSummariesLive(compId, ym, prevYm, cache, timer, tracker, skipKosoku),
        );
    /** timecard 側の結果 (**1 度だけ**評価する — 失敗ログを二重に出さない)。 */
    let livePartsPromise: Promise<{
      kintaiCurrent: typeof emptyKintaiMonth;
      kintaiPrev: typeof emptyKintaiMonth;
      kintaiLive: boolean;
      kintaiKosoku: KosokuShiftsState | null;
    }> | null = null;
    const resolveLive = () => {
      livePartsPromise ??= livePromise.then((live) => {
        if (!live) {
          // 握り潰さない — buildKintaiSummariesLive 内で理由別ログ済みだが、ここでも
          // 「wage-report のこの応答は timecard 側が空になった」ことを明示しておく
          console.error(JSON.stringify({ wage_report_kintai: "live-failed-empty", comp_id: compId, ym }));
        }
        return {
          kintaiCurrent: live ? live.current : emptyKintaiMonth,
          kintaiPrev: live ? live.prev : emptyKintaiMonth,
          kintaiLive: live !== null,
          kintaiKosoku: live ? live.kosokuCurrent : null,
        };
      });
      return livePartsPromise;
    };
    const fromR2 = {
      current: () =>
        measurePhase(timer, "r2-theearth-cur", () => this.loadMonthSummaries(bucket, compId, ym)),
      prev: () =>
        measurePhase(timer, "r2-theearth-prev", () => this.loadMonthSummaries(bucket, compId, prevYm)),
    };
    const allR2 = async () => {
      const [current, prev, liveParts] = await Promise.all([
        fromR2.current(),
        fromR2.prev(),
        resolveLive(),
      ]);
      return { current, prev, ...liveParts };
    };

    const read = this.restraintReader(
      `/api/restraint/wage-source?comp=${encodeURIComponent(compId)}&month=${encodeURIComponent(ym)}`,
    );
    if (!read) {
      console.log(JSON.stringify({ wage_report_source: "r2-not-configured", comp_id: compId, ym }));
      return allR2();
    }

    let wire: WageSourceResponseWire;
    try {
      const res = await measurePhase(timer, "wage-source", read);
      if (!res.ok) {
        console.error(
          JSON.stringify({ wage_report_source: "upstream-error", comp_id: compId, ym, status: res.status }),
        );
        return allR2();
      }
      // JSON parse (本文受信込み) は fetch (ヘッダ到着まで) と分けて計る。
      // サイズは content-length があればそれを載せる (Tunnel 圧縮時は無いこともある)
      const contentLength = Number(res.headers.get("content-length"));
      if (timer && Number.isFinite(contentLength) && contentLength > 0) {
        timer.setBytes("wage-source-parse", contentLength);
      }
      const raw: unknown = await measurePhase(timer, "wage-source-parse", () => res.json());
      if (!isWageSourceResponse(raw)) {
        console.error(JSON.stringify({ wage_report_source: "bad-shape", comp_id: compId, ym }));
        return allR2();
      }
      wire = raw;
    } catch (err) {
      console.error(
        JSON.stringify({ wage_report_source: "fetch-error", comp_id: compId, ym, error: describeUnknownError(err) }),
      );
      return allR2();
    }

    // 写しを信じられない piece だけ R2 へ — **theearth 側のみ**。判定は pure な
    // `wageSourceMonthR2Fallback` (未 push / 写しが空、理由別タグはそこの docstring)。
    // timecard 側 (`wire.current_timecard` / `wire.prev_timecard`) はここでは一切読まない
    // (#606-5 — 上の docstring 参照。読むと化石スナップショットが表示に混ざる)
    const pick = async (
      month: WageSourceMonthWire,
      fallback: () => ReturnType<DtakoScraperRelayDO["loadMonthSummaries"]>,
      label: string,
    ) => {
      const reason = wageSourceMonthR2Fallback(month);
      if (reason === null) return wageSourceMonthToSummaries(month);
      console.log(JSON.stringify({ wage_report_source: reason, comp_id: compId, piece: label }));
      return fallback();
    };
    const [current, prev, liveParts] = await Promise.all([
      pick(wire.current_theearth, fromR2.current, `theearth:${ym}`),
      pick(wire.prev_theearth, fromR2.prev, `theearth:${prevYm}`),
      resolveLive(),
    ]);
    console.log(JSON.stringify({ wage_report_source: "ichiban", comp_id: compId, ym }));
    return { current, prev, ...liveParts };
  }

  /**
   * `wage-report?source=gcp` 用に GCP `kintai.day_summaries` を月ぶん読む。
   *
   * 経路は `/kintai/diff` の GCP 側とまったく同じ (勤怠 Worker の `relayKintaiDaySummaries`)
   * — `kosoku-daily` (MariaDB の読み) とは別の口なので混同しないこと。
   *
   * **取れなければ古い値へ倒さず Response (502) を返す。** ここでフォールバックすると
   * 「GCP を選んだのにオンプレの数字が出る」= 切り替えが効いていないのに効いたように
   * 見える状態になり、突合の道具として成立しない (#606-5 の「化石を黙って出さない」と
   * 同じ考え方)。
   *
   * 当月 (`months[0]`) だけは勤務の時間帯の重なり (`relayKintaiShiftOverlaps`、検証タブの
   * 条件3 の材料、Refs #1123) も同時に読む。こちらが落ちても同じく 502 にする。
   */
  private async loadGcpDayTimes(
    compId: string,
    months: readonly [string, ...string[]],
  ): Promise<
    | { byMonth: Map<string, Map<string, Map<string, GcpDayPart>>>; shiftOverlaps: Map<string, GcpShiftOverlap[]> }
    | Response
  > {
    const ctx = await this.buildKintaiRelayContext(compId, "wage_report_gcp", true);
    if (ctx instanceof Response) return ctx;
    type Loaded<T> = { label: string; month: string } & ({ value: T } | { error: string });
    const tryLoad = async <T>(label: string, month: string, load: () => Promise<T>): Promise<Loaded<T>> => {
      try {
        return { label, month, value: await load() };
      } catch (err) {
        const message = describeUnknownError(err);
        console.error(JSON.stringify({ wage_report_gcp: "error", comp_id: compId, month, source: label, error: message }));
        return { label, month, error: message };
      }
    };
    // ★ 月ごとに直列で取らない (2026-08-04 本番で「終わらない」実測)。この口は重く
    // (同じ口を1か月ぶん叩く /kintai/diff が約50秒)、2 か月を直列にすると倍積む。
    // daily / kosoku の生応答と同じ 60 秒 memo に載せる (Refs #508 と同型)。
    // 実測でここが GCP モード最大のフェーズ (1.8 秒) — 月を往復するだけで
    // 毎回取り直していた
    const [overlaps, ...fetched] = await Promise.all([
      tryLoad("shift-overlaps", months[0], () =>
        this.memoKintaiUpstream(`gcp-shift-overlaps:${months[0]}`, async () =>
          parseGcpShiftOverlaps(await relayKintaiShiftOverlaps(ctx.deps, { month: months[0] })),
        ),
      ),
      ...months.map((month) =>
        tryLoad("day-summaries", month, () =>
          this.memoKintaiUpstream(`gcp-day:${month}`, async () =>
            parseGcpDaySummaries(await relayKintaiDaySummaries(ctx.deps, { month })),
          ),
        ),
      ),
    ]);
    const failed = (f: { label: string; month: string; error: string }) =>
      dvrJsonError(502, `GCP ${f.label} (${f.month}) の取得に失敗しました: ${f.error}`);
    const byMonth = new Map<string, Map<string, Map<string, GcpDayPart>>>();
    for (const f of fetched) {
      if ("error" in f) return failed(f);
      byMonth.set(f.month, f.value);
    }
    if ("error" in overlaps) return failed(overlaps);
    return { byMonth, shiftOverlaps: overlaps.value };
  }

  /**
   * 給与 allowlist の関門 (Refs #951)。**通れば null、通らなければ返す Response。**
   *
   * `wage-snapshot` / `wage-range` が扱う `paid` は**給与大臣の実支給額**で、
   * `/api/kyuyo/payroll` と同じ値。なのにこの 2 本の認可は
   * `authorizeRestraintViewer` の **tenant 単位**だけで、`/api/kyuyo/*` に掛かって
   * いる **email allowlist を通っていなかった**。⇒ allowlist に載っている人が
   * 保存した瞬間、実支給額が **tenant 全員の読める場所へ移る**。
   * **「漏れ」ではなく「洗浄」**で、読み側だけ塞ぐと「見えないが汚せる」が残るので
   * **保存側にも同じ関門を掛ける** (しかも上流へ POST する**前**に)。
   *
   * ## ★ 転送するのは**リクエスト自身の Bearer** (`record.token` ではない)
   *
   * viewer 経路の `record.token` は `token ?? "viewer"`、theearth セッション経路の
   * それは **theearth のランダム token**。どちらもブラウザ JWT ではないので、
   * 上流に渡すと `active:false` で**静かに 401** になる。
   *
   * ## ★ dev 短絡 (`RESTRAINT_DEV_VIEWER_COMP`) は**意図的に素通しする**
   *
   * 消し忘れではない。あの短絡は `authorizeRestraintViewer` の入口で
   * **JWT ごと全部バイパス**しており (tenant 判定すら通さない)、**転送できる
   * ブラウザ JWT がそもそも存在しない**。ここだけ tenant より厳しくしても
   * security は 1 ミリも上がらず、**dev の実機確認ができなくなるだけ**。
   * `RESTRAINT_DEV_VIEWER_COMP` は `wrangler.toml` に 1 行も無く
   * (top-level / staging / preview のいずれにも無い)、`wrangler dev --var` で
   * しか入らないので、**本番系では発火しない**。
   */
  private async kyuyoAccessGate(request: Request): Promise<Response | null> {
    if (this.env.RESTRAINT_DEV_VIEWER_COMP) return null;
    const denial = await checkKyuyoAccess(this.env.AUTH_KYUYO, extractBearerToken(request.headers));
    return denial ? dvrJsonError(denial.status, denial.message) : null;
  }

  /**
   * POST /restraint-api/wage-snapshot — 画面が確定させた 1 か月ぶんを GCP へ中継する
   * (Refs ohishi-exp/nuxt-dtako-admin#677)。
   *
   * **relay は中身を検算しない。** 形の検証も金額の妥当性も受け側 (rust-ichibanboshi)
   * の責務で、ここがやるのは「認可済みの comp_id を差し込んで転送する」ことだけ。
   */
  private async handleWageSnapshotPut(
    record: TheearthSessionRecord,
    request: Request,
  ): Promise<Response> {
    const ctx = await this.buildKintaiRelayContext(record.compId, "wage_snapshot");
    if (ctx instanceof Response) return ctx;
    // **上流へ POST する前に**関門を通す — allowlist 外が Supabase に 1 行も
    // 書けないようにする (読み側だけ塞ぐと「見えないが汚せる」が残る、#951)
    const gate = await this.kyuyoAccessGate(request);
    if (gate) return gate;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    // 勤怠 Worker へ書く (Refs ohishi-exp/rust-ichibanboshi#322)。D1 は KINTAI_COMP_ID の会社のぶんしか
    // 無いので入口 (KINTAI_SINGLE_COMP_PATHS) で 1 社に絞り、テナントは kintaiWorkerFor が付ける
    try {
      return Response.json(await relayWageSnapshotPut(ctx.deps, record.compId, body));
    } catch (err) {
      const message = describeUnknownError(err);
      console.error(JSON.stringify({ wage_snapshot: "error", comp_id: record.compId, error: message }));
      return dvrJsonError(kintaiRelayFailStatus(err), `賃金スナップショットの保存に失敗しました: ${message}`);
    }
  }

  /**
   * GET /restraint-api/wage-range — 期間集計を GCP から読む
   * (Refs ohishi-exp/nuxt-dtako-admin#677)。
   *
   * `wage-report` と違い**この口は計算しない** — 保存済みを SUM して返すだけなので
   * 1 往復で終わる (期間分の `wage-report` は 1 か月 15〜64 秒 × 月数かかる)。
   */
  private async handleWageRange(
    record: TheearthSessionRecord,
    url: URL,
    request: Request,
  ): Promise<Response> {
    const ctx = await this.buildKintaiRelayContext(record.compId, "wage_range");
    if (ctx instanceof Response) return ctx;
    // tenant を通した後に email allowlist を AND する (#951)
    const gate = await this.kyuyoAccessGate(request);
    if (gate) return gate;
    try {
      return Response.json(await relayWageRangeGet(ctx.deps, record.compId, url.searchParams));
    } catch (err) {
      const message = describeUnknownError(err);
      console.error(JSON.stringify({ wage_range: "error", comp_id: record.compId, error: message }));
      return dvrJsonError(502, `期間集計の取得に失敗しました: ${message}`);
    }
  }

  /**
   * GET /restraint-api/min-wage-annual-report?from_year=&to_year=&driver=&format=json|pdf —
   * 最低賃金の不足と「就労調整金」による年の補填 (`min-wage-annual-report.ts`)。
   *
   * - `format=json` (既定): 期間集計タブの「年の補填」カード (driver 省略 = 会社の全員)
   * - `format=pdf` (driver 必須): 1 乗務員 × 複数年の年間レポート (1 年 1 ページ、A4 横)
   *
   * **門は `wage-range` と同じ** — tenant (入口の viewer 認可) → `KINTAI_SINGLE_COMP_PATHS` (1 社) →
   * 給与 allowlist (`kyuyoAccessGate`)。`paid` と給与大臣の支給額を返すので allowlist を外せない。
   * comp は引数で取らない (セッションの `record.compId`)。給与大臣へはリクエスト自身の
   * `Authorization` をそのまま渡す (`record.token` はブラウザ JWT でない)。
   */
  private async handleMinWageAnnualReport(
    record: TheearthSessionRecord,
    url: URL,
    request: Request,
  ): Promise<Response> {
    const ctx = await this.buildKintaiRelayContext(record.compId, "min_wage_annual_report");
    if (ctx instanceof Response) return ctx;
    const gate = await this.kyuyoAccessGate(request);
    if (gate) return gate;
    const browser = this.env.BROWSER;
    return respondAnnualReport({
      compId: record.compId,
      params: url.searchParams,
      db: this.env.DTAKO_DB,
      deps: ctx.deps,
      kyuyo: this.env.ICHIBAN_KYUYO,
      authorization: request.headers.get("authorization"),
      authMode: "browser",
      pdf: browser ? (html) => renderPdf(browser, html) : null,
      withoutNames: false,
      now: Date.now(),
    });
  }

  /** GET /restraint-api/wage-report?month=YYYY-MM — R2 の summary + マスタから
   * 時間給計算行を返す (Refs #244)。週40h の月初跨ぎ週のため前月 summary の
   * days も読み込む (無ければ跨ぎ週は当月分のみで近似し warning を返す)。
   *
   * **theearth (デジタコ) と timecard (タイムカード) の両方を読んで合流する**
   * (Refs #424 PR-D) — デジタコに乗らない本社事務員等はタイムカード側からしか
   * 出てこない。行には `source` が付く。`computeWageRow` / `classifyMonth` /
   * `compareSalaryMonth` はどちらの由来でも同じものを使う (タイムカード側が
   * `RestraintDriverSummary` 互換の形で保存されているため)。
   * **重複は timecard が勝つ** (2026-07-28 決定 — 賃金は打刻を根拠にする)。
   *
   * ## `?source=gcp` — 拘束時間ソースの切り替え (最低賃金チェック用)
   *
   * 省略時 (`current`) は**上の経路そのまま** = 従来の応答と 1 バイトも変わらない。
   * (例外: 行の `daily_work_minutes` を足した回だけ本文が 1 欄増え、全閲覧者の弱 ETag が
   * 1 回無効になった — 37条の基礎単価の分母、Refs #1133。)
   * `gcp` を渡した時だけ、合流後のサマリの**時間を GCP `kintai.day_summaries` 由来に
   * 差し替えて**から `computeWageRow` を回す (`gcp-day-summaries.ts`)。休暇・休日区分・
   * 運転/荷役などデジタコ側にしか無い項目は元のまま残る。
   *
   * GCP にその乗務員 × その月の行が 1 つも無い行は **0 分ではなく欠測** (`restraint_missing`)
   * にして返す — 0 に倒すと「拘束 0 の月」として最低賃金割れの判定が回ってしまう
   * (ユーザー決定 2026-08-04)。GCP の取得に失敗した時は**古い値へ倒さず 502** にする。 */
  private async handleWageReport(
    record: TheearthSessionRecord,
    url: URL,
    ifNoneMatch: string | null,
  ): Promise<Response> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const parsed = this.parseMonthParam(url);
    if (!parsed) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const { year, month, ym } = parsed;
    const restraintSource = url.searchParams.get("source") === "gcp" ? "gcp" : "current";
    // 打刻 (オンプレ) は KINTAI_COMP_ID の 1 社ぶんしか無く、GCP の day_summaries は
    // KINTAI_COMP_IDS の集合の会社ぶんある (KINTAI_COMPS_PATHS の docs)。wage-report 自体は
    // theearth 側が会社ごとに絞れているので止めず、`source=gcp` は集合の外を 403 (他社の分数で
    // 計算した値を出さない)、打刻の live-build は KINTAI_COMP_ID の 1 社の外で止める
    const kintaiScope = judgeFoldScope({ compId: record.compId, kintaiCompId: this.env.KINTAI_COMP_ID });
    const gcpScope = judgeFoldScope({
      compId: record.compId,
      kintaiCompId: this.env.KINTAI_COMP_ID,
      kintaiCompIds: this.env.KINTAI_COMP_IDS,
    });
    if (restraintSource === "gcp" && !gcpScope.inScope) {
      return dvrJsonError(403, KINTAI_SINGLE_COMP_FORBIDDEN);
    }
    // フェーズ計測 (Refs #543 PR-1)。挙動は変えない — ログ 1 行と Server-Timing だけ
    const timer = new PhaseTimer();
    // キャッシュの hit/miss/live を phase log の cacheState に載せる (Refs #543 PR-2)
    const tracker = new CacheStateTracker();
    // 上流キャッシュは閲覧者の email 単位 DO にある (Refs #554)。email が取れない
    // 経路 (theearth セッション) では null = 従来どおりライブ取得
    const wageCache = await this.remoteUpstreamCache(record.viewerEmail);

    const loadMaster = async <T>(
      name: "wage-master" | "min-wage" | "wage-config",
      normalize: (raw: unknown) => T,
      fallback: T,
    ): Promise<T> => {
      const obj = await bucket.get(this.wageMasterR2Paths(record.compId, name).latest);
      if (!obj) return fallback;
      try {
        return normalize(JSON.parse(await obj.text()));
      } catch (err) {
        console.error(`wage-report ${name} read error:`, err);
        return fallback;
      }
    };
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYm = `${prevYear}-${String(prevMonth).padStart(2, "0")}`;
    // タイムカード由来 (本社事務員等、デジタコに乗らない人) のサマリは
    // `loadWageReportSource` が live-build の成否だけで組む (#606-5、Refs #424 PR-D)
    // マスタ 3 種と当月・前月 summary は互いに独立なので一括並列で読む (月切替の体感に直結)
    const [
      wageMaster,
      minWageMaster,
      config,
      { current, prev, kintaiCurrent, kintaiPrev, kintaiLive, kintaiKosoku },
      gcpOverlay,
    ] =
      await Promise.all([
        timer.measure("master-wage", () =>
          loadMaster<WageMaster>("wage-master", normalizeWageMaster, { drivers: {} }),
        ),
        timer.measure("master-min-wage", () =>
          loadMaster<MinWageMaster>("min-wage", normalizeMinWageMaster, {
            prefectures: {},
            branchToPrefecture: {},
          }),
        ),
        timer.measure("master-config", () =>
          loadMaster<WageConfig>("wage-config", normalizeWageConfig, normalizeWageConfig(null)),
        ),
        timer.measure("source", () =>
          this.loadWageReportSource(
            bucket,
            record.compId,
            ym,
            prevYm,
            wageCache,
            timer,
            tracker,
            restraintSource === "gcp",
            !kintaiScope.inScope,
          ),
        ),
        // ★ GCP は素材読みと**同時**に走らせる (2026-08-04)。合流を待ってから足すと
        // 「通常の wage-report が全部終わってから + 50秒」になり体感で終わらない。
        // 素材読みとは独立 (compId と月しか要らない) なので待つ理由が無い
        restraintSource === "gcp"
          ? timer.measure("gcp-day-summaries", () => this.loadGcpDayTimes(record.compId, [ym, prevYm]))
          : Promise.resolve(null),
      ]);
    if (gcpOverlay instanceof Response) return gcpOverlay;
    const { noDataDrivers } = current;
    const endMerge = timer.begin("merge");
    // 同じ乗務員CD が両方に居たら timecard を採る (打刻を賃金の根拠にする、2026-07-28)
    const { merged, warnings } = mergeSummarySources(current.summaries, kintaiCurrent.summaries);
    // live-build 失敗は握り潰さない — timecard 行が空になっていることを応答の
    // warnings から観測できるようにする (#606-5。古い写しへは戻さない)
    if (!kintaiLive) {
      warnings.push(
        "タイムカード側の live-build に失敗したため、この月はタイムカード由来の行を表示していません"
          + " (古い写しにはフォールバックしません。取り込み先の疎通を確認してください)",
      );
    }
    // 未設定は「対象外」に丸めない (judgeFoldScope の docs、#944) — 本番で
    // KINTAI_COMP_ID が落ちた時に対象会社の打刻の行が黙って消えるのを防ぐ
    if (!kintaiScope.inScope && kintaiScope.reason === "not_configured") {
      warnings.push("KINTAI_COMP_ID が未設定のため打刻の行を組んでいません");
    }
    // 前月 days (週40h の月初跨ぎ週用) も同じ優先順で合流する — 当月と別の source を
    // 混ぜると跨ぎ週の実働が二重に積まれる
    const { merged: prevMerged } = mergeSummarySources(prev.summaries, kintaiPrev.summaries);
    // デジタコ側の未同期を握り潰さない (#712)。**theearth には無人同期が無い**ので、
    // 出さないと「打刻を持たない乗務員 (本社以外の営業所、#613) が丸ごと落ちた表」が
    // 正常に見える。実際に 3 週間気づかれなかった
    const unsynced = theearthUnsyncedWarning(ym, prevYm, current.summaries, prev.summaries, kintaiPrev.summaries);
    if (unsynced !== null) warnings.push(unsynced);

    if (merged.length > 0 && prevMerged.length === 0) {
      warnings.push(
        `前月 (${prevYm}) の summary がアーカイブに無いため、月初の跨ぎ週の週40h計算は当月分のみで近似しています`,
      );
    }
    endMerge();

    // 合流後のサマリの時間を GCP 由来に差し替える。当月と前月の両方を差し替える —
    // 片方だけだと月初の跨ぎ週で 2 つのソースの実働が混ざる
    const overlay = (entry: RestraintDriverSummary, forYm: string) =>
      gcpOverlay
        ? overlayGcpDayTimes(entry, gcpPartsFor(gcpOverlay.byMonth.get(forYm)!, entry.driverCd), forYm)
        : { summary: entry, missing: false };

    // 最低賃金の県は theearth の事業所名ではなく社員マスタの所属 (月末時点) で引く
    // (Refs #409 Phase 3)。D1 が無い / 読めない場合は空のまま = 従来どおり
    // theearth 事業所名 + defaultPrefecture のフォールバックで動く
    const {
      branches: employeeBranches,
      payKubun,
      names: employeeNames,
      dailyWorkMinutesFor,
    } = await timer.measure("branches", () =>
      this.branchByDriverCd(record.compId, ym),
    );

    // source=gcp だけ: 元行 (拘束時間管理表 / 打刻) が無くても GCP に当月の勤務がある
    // 乗務員を行にする (打刻をしない営業所の乗務員で拘束時間管理表も無い月、
    // gcpOnlyBaseSummaries の docs)。既定経路は何も足さない
    const gcpOnly = gcpOverlay
      ? gcpOnlyBaseSummaries(
          gcpOverlay.byMonth.get(ym)!,
          ym,
          merged.map((m) => m.entry.data.driverCd),
          employeeNames,
        ).map((data) => ({ entry: { data, fetchedAt: null, lastVerifiedAt: null }, source: "gcp" as const }))
      : [];
    const entries = [...merged, ...gcpOnly].sort(
      (a, b) => Number(a.entry.data.driverCd) - Number(b.entry.data.driverCd),
    );

    // 前月に元行がある乗務員はそちらを採る (後勝ちなので GCP-only を先に置く)
    const prevDaysByDriver = new Map<string, RestraintSummaryDay[]>(
      [...gcpOnly, ...prevMerged].map((m) => [m.entry.data.driverCd, overlay(m.entry.data, prevYm).summary.days]),
    );

    const endRows = timer.begin("rows");
    const rows = entries.map(({ entry, source }) => {
      const { summary, missing } = overlay(entry.data, ym);
      const wage = computeWageRow(
        summary,
        year,
        month,
        wageMaster,
        minWageMaster,
        config,
        prevDaysByDriver.get(entry.data.driverCd) ?? [],
        employeeBranches.get(entry.data.driverCd) ?? null,
        missing,
      );
      return {
        // ★ `source=gcp` では日別行 (`days`) を本文に載せない (2026-08-04 実測)。
        // 最低賃金チェックは `days` を読まない (日別表はタイムカードタブが
        // 既定ソースの `report` から作る) のに、112 名ぶんの日別が応答の大半を
        // 占めて約 1.1MB になっていた。計算 (`computeWageRow`) は days を使い切った
        // 後なので、落としても数字は 1 円も変わらない
        summary: gcpOverlay ? { ...summary, days: [] } : summary,
        /** 'theearth' (デジタコ) | 'timecard' (タイムカード) | 'gcp' (元行が無く GCP の勤務だけで
         * 組んだ行、source=gcp のときだけ)。画面のバッジ用 (PR-E)。 */
        source,
        /** 給与区分 (1=月給 / 2=日給 / 3=時給 / 4=その他)。社員マスタに無ければ null。
         * 給与比較が「基本給(計算)」の単価の掛け方を決めるのに使う (Refs #429)。 */
        pay_kubun: payKubun.get(entry.data.driverCd) ?? null,
        /** 1 日の所定 (分、所定マスタ = work_schedules)。37条の基礎単価 (日給の分母) に使う
         * (Refs #1133)。3 状態: 数値 = 引けた / `null` = 所定マスタを読めたが該当なし /
         * **キーを出さない** = 読めなかった (D1 binding 無し・読み失敗)。
         * **既定経路の本文もこの 1 欄ぶん増える** (全閲覧者の弱 ETag が 1 回無効になる。
         * 欄を足した理由はここ — 以後は 1 バイトも変えない)。 */
        ...(dailyWorkMinutesFor ? { daily_work_minutes: dailyWorkMinutesFor(entry.data.driverCd) } : {}),
        fetched_at: entry.fetchedAt,
        last_verified_at: entry.lastVerifiedAt,
        /** `source=gcp` で GCP 側にこの乗務員 × この月の行が無かった (= 欠測)。
         * **既定経路では列ごと出さない** — 既定の応答本文を 1 バイトも変えないため
         * (変えると全閲覧者の弱 ETag が 1 回無効になる)。 */
        ...(gcpOverlay ? { restraint_missing: missing } : {}),
        wage,
        // ★ 画面が叩くのはこの route (MCP `get_wage_report` とは別経路、Refs #1121-6/7)。
        // **`source=gcp` のときだけ**付ける (現行ソースでは検証しない — ユーザー決定、
        // Refs #1123。キーごと付けないので既定経路の本文は変わらない)。
        // MCP は `driver` 一致時だけ足す ("mode switch") のに対し、ここは**全行**に
        // 付ける — 画面 (検証タブ) が全乗務員ぶんの差分列を一度に出すため、
        // 呼び出し側で絞り込む余地が無い。判定は truncate 前の `summary`
        // (`days` を保ったまま) を渡す — クランプ判定は日別行を見るので、応答の
        // `summary.days` が `[]` になっても効かせる必要がある。条件3 の材料はその乗務員の
        // 勤務の重なりの組 (GCP 欠測の乗務員は null = 判定不能、組が無ければ [])。
        ...(gcpOverlay
          ? {
              invariants: checkWageInvariants(
                summary,
                wage.minutes,
                config,
                missing ? null : (gcpPartsFor(gcpOverlay.shiftOverlaps, entry.data.driverCd) ?? []),
              ),
            }
          : {}),
      };
    });
    endRows();
    const missingCount = rows.filter((r) => r.restraint_missing === true).length;
    if (missingCount > 0) {
      warnings.push(
        `GCP の日別サマリ (day_summaries) に ${missingCount} 名ぶんの ${ym} の行がありません`
          + " (該当行は欠測として金額を出していません — 0 分として最低賃金割れの判定はしません)",
      );
    }
    // 内容不変なら 304 で本文を送らない (Refs #543 PR-5)。304 でも計測は出す
    const { res, notModified } = await this.jsonWithEtag(
      {
        month: ym,
        // 既定経路は従来どおりのキーだけ返す (本文を変えない = ETag を無効にしない)
        ...(gcpOverlay ? { restraint_source: restraintSource } : {}),
        rows,
        no_data_drivers: noDataDrivers,
        /** 当月の拘束を `kosoku-daily` から組めたか (Refs #980)。
         * `"yes"` = 組めた / `"no"` = 上流から取れなかった / `"unreadable"` =
         * 応答は返ったが形が読めなかった / `null` = **判定していない**
         * (`source=gcp` は取りに行かない、live-build ごと失敗した)。
         *
         * ★ **`null` を「取れた」と読ませないこと。** 画面は `"no"` /
         * `"unreadable"` の時だけ注記を出し、`null` の 2 経路には別の表示がある
         * (GCP はソース切替の注記、live 失敗は下の warnings)。
         *
         * ★ 常に載せる (`restraint_source` のように gcp 経路だけ足す形にしない)。
         * **キーごと消すと「古い relay」と「取れた」が同じ見た目**になり、
         * この issue と同じ「黙って落とす」を作り直す。既定経路の本文が 1 度だけ
         * 変わる = 全閲覧者の弱 ETag が 1 回無効になるのは承知の上 (Refs #543 PR-5)。 */
        timecard_kosoku: kintaiKosoku,
        warnings,
        config,
      },
      ifNoneMatch,
    );
    return this.withPhaseTiming(
      gcpOverlay ? "wage-report-gcp" : "wage-report",
      ym,
      timer,
      tracker.aggregate(),
      res,
      notModified,
    );
  }

  /** SHA-256 の hex digest (R2 アーカイブの変化検知用)。 */
  private async sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      bytes instanceof Uint8Array ? (bytes as unknown as ArrayBuffer) : bytes,
    );
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** `latest` の customMetadata.sha256 と比較するバージョン管理 put:
   *
   * - **内容不変** → latest の `lastVerifiedAt` だけ今回時刻に更新して false を
   *   返す (version は増やさない)。「元の CSV は最終形が確定するまで変わりうる」
   *   ため、**いつの時点までこの値が合っていたか** を latest が常に持つ。
   * - **内容が変わった** → latest を上書き (fetchedAt = 今回) + `v-{ts}` 版を
   *   追加して true を返す。置き換えられた旧版はこの時点から
   *   RESTRAINT_VERSION_RETENTION_MS (7 日) 後に削除対象になる
   *   (pruneRestraintVersions)。 */
  private async putVersionedR2(
    bucket: R2Bucket,
    latestKey: string,
    versionKey: string,
    body: ArrayBuffer | string,
    contentType: string,
    fetchedAt: string,
  ): Promise<{ changed: boolean; sha256: string; fetchedAt: string }> {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    const hash = await this.sha256Hex(bytes);
    const latest = await bucket.head(latestKey);
    if (latest?.customMetadata?.sha256 === hash) {
      await bucket.put(latestKey, bytes, {
        httpMetadata: { contentType },
        customMetadata: { ...latest.customMetadata, lastVerifiedAt: fetchedAt },
      });
      // 内容不変なら fetchedAt は据え置き (D1 写しにも同じ値を流す)
      return { changed: false, sha256: hash, fetchedAt: latest.customMetadata?.fetchedAt ?? fetchedAt };
    }
    const options = {
      httpMetadata: { contentType },
      customMetadata: { sha256: hash, fetchedAt, lastVerifiedAt: fetchedAt },
    };
    await bucket.put(latestKey, bytes, options);
    await bucket.put(versionKey, bytes, options);
    return { changed: true, sha256: hash, fetchedAt };
  }

  /** サマリ写しを勤怠 Worker (`ichibanboshi-kintai` の D1) へ push する (Refs #452 / rust-ichibanboshi#106
   * Phase 3b、ohishi-exp/rust-ichibanboshi#322)。Service Binding `KINTAI` + `X-Kintai-Write-Token`。
   * **本番 (top-level) にだけ binding がある** — staging・preview は本番 KV・本番 D1 を共有するので
   * 足さない (足すと staging の操作が本番 D1 に書く)。
   *
   * best-effort: 到達不能・非 2xx でも取り込み自体は成功させる (R2 が正。欠けは resummarize の再実行で
   * 追い付ける)。結果は resummarize だけが応答に載せる (D1 の充足を確かめるため)。 */
  private async pushRestraintSummariesToIchiban(
    compId: string,
    source: WageReportSource,
    ym: string,
    entries: RestraintD1Entry[],
  ): Promise<Record<RestraintPushTargetName, RestraintPushResult>> {
    const bodies = buildRestraintPushBodies(compId, source, ym, entries);
    const kintaiBinding = this.env.KINTAI;
    const writeToken = await this.resolveRestraintPushSecret("kintai", this.env.KINTAI_WRITE_TOKEN);
    // 未設定環境 (staging・preview・ローカル dev) では push なしで動く — wage-source 側は
    // synced_at null になり、読みは R2 フォールバックのまま
    const kintai = await sendRestraintPushBodies(
      "kintai",
      kintaiBinding && writeToken
        ? {
            url: `${KINTAI_WORKER_BASE}/api/restraint/summaries`,
            headers: { "X-Kintai-Write-Token": writeToken },
            fetch: (u, init) => kintaiBinding.fetch(u, init),
          }
        : null,
      bodies,
    );
    return { kintai };
  }

  /**
   * 拘束サマリの読み (`synced-months`・`wage-source`) を 1 本投げる関数を返す。binding が無ければ `null`。
   *
   * 読み先は勤怠 Worker の D1 (Refs ohishi-exp/rust-ichibanboshi#322)。拘束サマリは `comp` を鍵に持ち、push も
   * 会社を問わず同じ D1 へ書くので、読みも会社で絞らない (`kintaiWorkerFor` を通さない)。
   */
  private restraintReader(path: string): (() => Promise<Response>) | null {
    const kintai = this.env.KINTAI;
    return kintai ? () => kintai.fetch(`${KINTAI_WORKER_BASE}${path}`) : null;
  }

  /** push の宛先の secret を読む。読めなければ空 (= その宛先は skipped-not-configured)。 */
  private async resolveRestraintPushSecret(target: RestraintPushTargetName, binding: unknown): Promise<string> {
    try {
      return await resolveSecretBinding(binding);
    } catch (err) {
      console.error(JSON.stringify({ restraint_push: "secret-error", target, error: describeUnknownError(err) }));
      return "";
    }
  }

  /** サマリ写しを D1 (restraint_driver_month + restraint_daily) へ upsert する
   * (Refs #452 PR-A)。best-effort — D1 未 binding・書き込み失敗でも取り込み自体は
   * 成功させる (R2 が正。欠けた分は PR-B のバックフィルで追い付ける)。
   *
   * batch は 1 乗務員分のステートメントを跨いで分割しない (DELETE→INSERT の
   * 総入れ替えが途中で切れると日別行が欠けたまま残るため)。 */
  private async upsertRestraintSummariesD1(
    compId: string,
    source: WageReportSource,
    ym: string,
    entries: RestraintD1Entry[],
  ): Promise<void> {
    const db = this.env.DTAKO_DB;
    if (!db || entries.length === 0) return;
    try {
      // 1 乗務員 ≈ 8 statement (delete + month + 日別 6 行 ×6)。乗務員単位を保った
      // まま 1 batch ≤ 40 statement 程度に畳む
      let buf: Array<{ sql: string; params: Array<string | number | null> }> = [];
      const flush = async () => {
        if (buf.length === 0) return;
        await db.batch(buf.map((s) => db.prepare(s.sql).bind(...s.params)));
        buf = [];
      };
      for (const entry of entries) {
        const statements = buildRestraintD1Statements(compId, source, ym, [entry]);
        if (buf.length > 0 && buf.length + statements.length > 40) await flush();
        buf.push(...statements);
      }
      await flush();
    } catch (err) {
      console.error(
        JSON.stringify({
          restraint_d1: "error",
          comp_id: compId,
          source,
          ym,
          entries: entries.length,
          error: describeUnknownError(err),
        }),
      );
    }
  }

  /** 確認履歴 (history.jsonl) に 1 行追記する。「unchanged」「no-data」も残す —
   * latest の lastVerifiedAt (最新値のみ) と違い、確認の時系列が全部残る。 */
  private async appendRestraintHistory(
    bucket: R2Bucket,
    historyKey: string,
    line: string,
  ): Promise<void> {
    const existing = await bucket.get(historyKey);
    const text = existing ? await existing.text() : null;
    await bucket.put(historyKey, appendHistoryJsonl(text, line), {
      httpMetadata: { contentType: "application/x-ndjson" },
    });
  }

  /**
   * `/kintai/diff` の結果 (フル) から「表示に要る分だけ」のスナップショットを組んで
   * R2 へ保存する (Refs #620-3)。`/restraint-fetch` の CSV/サマリ archive と同じ
   * 流儀 (`putVersionedR2`: latest + 内容が変わった時だけ `v-{ts}`、customMetadata
   * に sha256/fetchedAt/lastVerifiedAt) — 新しい保存方式は作らない。
   *
   * R2 未 binding の環境では保存をスキップし `null` を返す (突合自体は成功させる、
   * `saveRestraintToR2` と同じ判断)。呼び出し側はこの戻り値の有無で「保存できたか」
   * を判定し、できなくても失敗にはしない。
   */
  private async saveKintaiDiffCacheToR2(
    compId: string,
    ym: string,
    diff: KintaiDiffResult,
    observations: KintaiDiffObservations | null,
    observationsError: string | null,
  ): Promise<{ fetchedAt: string; lastVerifiedAt: string } | null> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return null;
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const paths = kintaiDiffCacheR2Paths(prefix, compId, ym);
    const snapshot = buildKintaiDiffCacheSnapshot(ym, diff, observations, observationsError);
    const now = restraintVersionTimestamp(new Date());
    const nowIso = new Date().toISOString();
    const result = await this.putVersionedR2(
      bucket,
      paths.latest,
      paths.version(now),
      JSON.stringify(snapshot),
      "application/json",
      nowIso,
    );
    if (result.changed) await this.pruneRestraintVersions(bucket, paths.dir);
    // lastVerifiedAt は「今回確認した時刻」そのもの (putVersionedR2 が unchanged
    // でも customMetadata.lastVerifiedAt を nowIso に更新するのと同じ意味)。
    return { fetchedAt: result.fetchedAt, lastVerifiedAt: nowIso };
  }

  /**
   * `saveKintaiDiffCacheToR2` が保存したスナップショットを読む (Refs #620-3)。
   * 突合は一切実行しない — R2 read だけの軽い口。
   *
   * `cached: false` (一度も保存されていない) と `cached: true, unreadable: true`
   * (保存はあるが JSON が壊れている等で読めなかった) を区別して返す — どちらも
   * 「差はありません」と混同してはいけない (module docs 冒頭 / #620-3 やること★)。
   */
  private async loadKintaiDiffCacheFromR2(
    compId: string,
    ym: string,
  ): Promise<
    | { cached: false }
    | { cached: true; unreadable: true }
    | {
        cached: true;
        unreadable: false;
        snapshot: KintaiDiffCacheSnapshot;
        fetchedAt: string | null;
        lastVerifiedAt: string | null;
      }
  > {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return { cached: false };
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const paths = kintaiDiffCacheR2Paths(prefix, compId, ym);
    const obj = await bucket.get(paths.latest);
    if (!obj) return { cached: false };
    let parsed: KintaiDiffCacheSnapshot | null;
    try {
      parsed = parseKintaiDiffCacheSnapshot(JSON.parse(await obj.text()));
    } catch {
      parsed = null;
    }
    if (!parsed) return { cached: true, unreadable: true };
    return {
      cached: true,
      unreadable: false,
      snapshot: parsed,
      fetchedAt: obj.customMetadata?.fetchedAt ?? null,
      lastVerifiedAt: obj.customMetadata?.lastVerifiedAt ?? null,
    };
  }

  /** 新しい版を書いた後の掃除: `{dir}/v-*` を list して、後継版の出現から
   * 7 日を過ぎた旧版を削除する (最新版は常に残る、選定は pure な
   * pickSupersededVersionKeys)。 */
  private async pruneRestraintVersions(bucket: R2Bucket, dir: string): Promise<void> {
    const listed = await bucket.list({ prefix: `${dir}/v-` });
    const stale = pickSupersededVersionKeys(listed.objects.map((o) => o.key), new Date());
    for (const key of stale) {
      await bucket.delete(key);
    }
    if (stale.length > 0) {
      console.log(JSON.stringify({ restraint_r2: "pruned", dir, deleted: stale.length }));
    }
  }

  /** 取得できた拘束時間管理表 CSV (Shift_JIS 生バイト) + 乗務員別サマリ JSON を
   * R2 にバージョン管理付きで保存する (Refs #241、key 設計は restraintR2Paths の
   * doc 参照)。waitUntil 前提の best-effort — 保存失敗でユーザーへの応答は落とさ
   * ない (console.error → Workers Observability / Tail Worker で追う)。 */
  private async saveRestraintToR2(
    compId: string,
    params: RestraintCsvParams,
    csvBytes: ArrayBuffer,
    summaries: RestraintDriverSummary[],
  ): Promise<void> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return; // R2 未 binding の環境ではアーカイブなし (取得自体は成功させる)
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const range = restraintDriverRangeLabel(params);
    const paths = restraintR2Paths(prefix, compId, params.year, params.month, range);
    const ts = restraintVersionTimestamp(new Date());
    try {
      const csvResult = await this.putVersionedR2(
        bucket,
        paths.csvLatest,
        paths.csvVersion(ts),
        csvBytes,
        "text/csv; charset=Shift_JIS",
        ts,
      );
      if (csvResult.changed) await this.pruneRestraintVersions(bucket, paths.csvDir);
      await this.appendRestraintHistory(
        bucket,
        paths.csvHistory,
        restraintHistoryLine(
          ts,
          csvResult.changed ? "new-version" : "unchanged",
          csvResult.sha256,
          csvBytes.byteLength,
        ),
      );
      let summariesWrote = 0;
      const d1Entries: RestraintD1Entry[] = [];
      for (const summary of summaries) {
        const body = stableSummaryBody(compId, params.year, params.month, summary);
        const wrote = await this.putVersionedR2(
          bucket,
          paths.summaryLatest(summary.driverCd),
          paths.summaryVersion(summary.driverCd, ts),
          body,
          "application/json",
          ts,
        );
        if (wrote.changed) {
          summariesWrote++;
          await this.pruneRestraintVersions(bucket, paths.summaryDir(summary.driverCd));
        }
        d1Entries.push({
          kind: "summary",
          summary,
          meta: { sha256: wrote.sha256, fetchedAt: wrote.fetchedAt, lastVerifiedAt: ts },
        });
      }
      const ym = `${params.year}-${String(params.month).padStart(2, "0")}`;
      await this.upsertRestraintSummariesD1(compId, "theearth", ym, d1Entries);
      await this.pushRestraintSummariesToIchiban(compId, "theearth", ym, d1Entries);
      console.log(
        JSON.stringify({
          restraint_r2: "done",
          key: paths.csvLatest,
          csv_new_version: csvResult.changed,
          summaries_total: summaries.length,
          summaries_new_version: summariesWrote,
        }),
      );
    } catch (err) {
      console.error(
        JSON.stringify({ restraint_r2: "error", key: paths.csvLatest, error: describeUnknownError(err) }),
      );
    }
  }

  /** 「該当データがありません」だった確認も R2 に残す (Refs #241 — 途中入社・
   * 休職・未集計などで正当にありうる状態。未取得と区別するため、確認履歴に
   * `no-data` 行を追記し、乗務員単体取得なら summary 側にも noData マーカーを
   * 版管理付きで置く)。waitUntil 前提の best-effort。 */
  private async saveRestraintNoDataToR2(compId: string, params: RestraintCsvParams): Promise<void> {
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return;
    const prefix = this.env.RESTRAINT_R2_PREFIX || "restraint";
    const range = restraintDriverRangeLabel(params);
    const paths = restraintR2Paths(prefix, compId, params.year, params.month, range);
    const ts = restraintVersionTimestamp(new Date());
    try {
      await this.appendRestraintHistory(
        bucket,
        paths.csvHistory,
        restraintHistoryLine(ts, "no-data", null, null),
      );
      // 乗務員単体 (from=to) なら summary にも noData マーカーを残す (全乗務員
      // 取得では「誰が居なかったか」を列挙できないため履歴のみ)
      if (params.driverFrom !== "" && params.driverFrom === params.driverTo) {
        const body = stableNoDataSummaryBody(compId, params.year, params.month, params.driverFrom);
        const wrote = await this.putVersionedR2(
          bucket,
          paths.summaryLatest(params.driverFrom),
          paths.summaryVersion(params.driverFrom, ts),
          body,
          "application/json",
          ts,
        );
        if (wrote.changed) await this.pruneRestraintVersions(bucket, paths.summaryDir(params.driverFrom));
        const ym = `${params.year}-${String(params.month).padStart(2, "0")}`;
        const noDataEntries: RestraintD1Entry[] = [
          {
            kind: "no-data",
            driverCd: params.driverFrom,
            meta: { sha256: wrote.sha256, fetchedAt: wrote.fetchedAt, lastVerifiedAt: ts },
          },
        ];
        await this.upsertRestraintSummariesD1(compId, "theearth", ym, noDataEntries);
        await this.pushRestraintSummariesToIchiban(compId, "theearth", ym, noDataEntries);
      }
      console.log(JSON.stringify({ restraint_r2: "no-data", key: paths.csvHistory }));
    } catch (err) {
      console.error(
        JSON.stringify({ restraint_r2: "error", key: paths.csvHistory, error: describeUnknownError(err) }),
      );
    }
  }

  /** GET /restraint-api/report?year=&month=&driverFrom=&driverTo= — F-ERS2010 の
   * CSV を取得してパース済み JSON で返す。「該当データがありません」(未集計月・
   * 在籍しない乗務員CD) は 200 の `{no_data: true}` (エラーではない)。フロントは
   * 乗務員×月のループでこれを逐次呼ぶ (並列化しない — theearthQueue が直列化する
   * が、順序と進捗表示のためフロントも直列で呼ぶ想定)。 */
  private async handleRestraintReport(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const params = this.parseRestraintQuery(url);
    try {
      validateRestraintParams(params);
    } catch (err) {
      if (err instanceof RestraintParamError) return dvrJsonError(400, err.message);
      throw err;
    }
    return this.callReportAction(record, "拘束時間管理表の取得", async (jar) => {
      const csv = await downloadRestraintCsv(jar, params);
      if (csv === null) {
        // 「データなし」も確認結果として R2 に残す (途中入社・休職と正当にありうる)
        this.ctx.waitUntil(this.saveRestraintNoDataToR2(record.compId, params));
        return { no_data: true };
      }
      const { report, summaries, saved } = this.archiveRestraintCsv(record.compId, params, csv);
      // 保存は応答をブロックしない
      this.ctx.waitUntil(saved);
      return { no_data: false, report, summaries };
    });
  }

  /**
   * 取得した拘束時間管理表 CSV をパース・集計して R2 (版管理) / D1 / 勤怠 Worker へ保存し、
   * その月と前月の上流キャッシュを無効化する。画面の `/restraint-api/report` と無人の
   * `/cron/theearth-restraint` が共有する。**パース失敗は throw** (どちらの呼び手も失敗として返す)。
   * `/restraint-api/csv` は生 CSV を返す経路でパース失敗を縮退させるので、ここは使わない。
   * `saved` は呼び手が待つか `waitUntil` に渡す。
   */
  private archiveRestraintCsv(
    compId: string,
    params: RestraintCsvParams,
    csv: RestraintCsvResult,
  ): { report: ReturnType<typeof parseRestraintCsv>; summaries: RestraintDriverSummary[]; saved: Promise<void> } {
    const report = parseRestraintCsv(csv.text);
    const limitMinutes = report.maxRestraintHours !== null ? report.maxRestraintHours * 60 : null;
    const summaries = report.drivers.map((d) => summarizeRestraintDriver(d, limitMinutes));
    const ym = `${params.year}-${String(params.month).padStart(2, "0")}`;
    const saved = this.saveRestraintToR2(compId, params, csv.bytes, summaries).then(() =>
      this.invalidateKintaiUpstreamCache([ym, prevYmOf(ym)], "restraint-report"),
    );
    return { report, summaries, saved };
  }

  /**
   * POST /cron/theearth-restraint — body `{comp_id, month: "YYYY-MM"}`。theearth の拘束時間管理表
   * (F-ERS2010) を **DTAKO_ACCOUNTS の資格情報で**全乗務員一括 1 回取り、画面「拘束CSV取得」と
   * 同じ保存 (`archiveRestraintCsv`) をする。人の theearth ログインが要らない無人版で、
   * 会社は `comp_id` の DTAKO_ACCOUNTS 行 (`resolveAccount`) に限る。
   *
   * - `opts.calc` (`/cron/theearth-restraint-calc`) のときは、取る前に F-ERS2012 で全事業所・全乗務員を
   *   集計し直す (`calculateRestraint`)。CSV は theearth が最後に集計した結果しか返さないので、
   *   就業時間管理マスターを変えた月はこちらを使う。応答に `calculated` (事業所ごとの乗務員数と、
   *   集計前に「未」だった乗務員CD) を足す
   * - theearth は同一アカウントの並行アクセスで hang するので `enqueueScrape` で直列化する
   * - 無人ログインは同じアカウントを使う人のセッションを蹴りうる。応答の
   *   `theearth_logins` / `theearth_kicked` に残す (`run_dtako_reimport` と同じ)
   * - 該当データ無し (未集計の月・在籍者なし) は 200 の `{no_data: true}` で、画面と同じく
   *   「確認した結果データなし」として R2 に残す
   * - この DO は `scraper-comp-{comp}` なので、無効化する上流キャッシュはこの DO のぶんだけ
   *   (`handleCronRestraintResummarize` と同じ)。拘束×賃金が読む R2 の拘束サマリは即座に新しくなる
   */
  private async handleCronTheearthRestraint(request: Request, opts: { calc?: boolean } = {}): Promise<Response> {
    const parsed = await parseCronCompMonthBody(
      request,
      opts.calc ? "/cron/theearth-restraint-calc" : "/cron/theearth-restraint",
    );
    if (parsed instanceof Response) return parsed;
    const ym = this.parseMonthParam(parsed.url);
    if (!ym) return dvrJsonError(400, "month は YYYY-MM で指定してください");
    const compId = parsed.record.compId;
    const account = await this.resolveAccount(compId);
    if (!account) {
      return Response.json({ error: `comp_id=${compId} が DTAKO_ACCOUNTS に見つかりません` }, { status: 500 });
    }
    const params: RestraintCsvParams = { year: ym.year, month: ym.month, driverFrom: "", driverTo: "" };
    return this.enqueueScrape(async () => {
      const jobState = this.makeTheearthLoginJobState();
      const login = () => ({
        theearth_logins: jobState.logins.length,
        theearth_kicked: jobState.logins.some((l) => l.kicked),
      });
      try {
        const { calc, csv } = await this.withTheearthLoginSession(account, jobState, async (jar) => ({
          // 集計してから取る — CSV は theearth が最後に集計した結果しか返さない
          calc: opts.calc ? await calculateRestraint(jar, params) : undefined,
          csv: await downloadRestraintCsv(jar, params),
        }));
        const calculated = calc && {
          calculated: calc.map((b) => ({
            branch: b.branchName,
            drivers: b.drivers.length,
            uncalculated_before: b.drivers.filter((d) => !d.calculatedBefore).map((d) => d.driverCd),
          })),
        };
        if (csv === null) {
          await this.saveRestraintNoDataToR2(compId, params);
          return Response.json({ comp_id: compId, month: ym.ym, ...calculated, no_data: true, drivers: 0, ...login() });
        }
        const { summaries, saved } = this.archiveRestraintCsv(compId, params, csv);
        await saved;
        return Response.json({ comp_id: compId, month: ym.ym, ...calculated, no_data: false, drivers: summaries.length, ...login() });
      } catch (err) {
        console.error(JSON.stringify({ theearth_restraint: "failed", calc: opts.calc === true, comp_id: compId, month: ym.ym, error: describeUnknownError(err) }));
        const message = err instanceof TheearthClientError ? err.message : `拘束時間管理表の${opts.calc ? "集計・" : ""}取り込みに失敗しました (${describeUnknownError(err)})`;
        return Response.json({ error: message, ...login() }, { status: 502 });
      }
    });
  }

  /** GET /restraint-api/csv?year=&month=&driverFrom=&driverTo= — F-ERS2010 の
   * 生 CSV (Shift_JIS) を素通しダウンロードする (handleReportZip と同型)。
   * 該当データ無しは 404。 */
  private async handleRestraintCsv(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const params = this.parseRestraintQuery(url);
    try {
      validateRestraintParams(params);
    } catch (err) {
      if (err instanceof RestraintParamError) return dvrJsonError(400, err.message);
      throw err;
    }
    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const csv = await downloadRestraintCsv(jar, params);
      // cookie 書き戻しはヘッダ送出をブロックしない (handleDvrFile と同じ理由)。
      this.ctx.waitUntil(
        this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
          ...record,
          cookies: Array.from(jar.cookies.entries()),
        }),
      );
      if (csv === null) {
        this.ctx.waitUntil(this.saveRestraintNoDataToR2(record.compId, params));
        return dvrJsonError(404, "該当データがありません (未集計の年月、または該当乗務員なし)");
      }
      // 生 CSV 素通し経路でもサマリを抽出してアーカイブする (パース失敗は
      // アーカイブ側の縮退のみ — ユーザーへの CSV 応答は落とさない)
      let archiveSummaries: RestraintDriverSummary[] = [];
      try {
        const archiveReport = parseRestraintCsv(csv.text);
        const archiveLimit =
          archiveReport.maxRestraintHours !== null ? archiveReport.maxRestraintHours * 60 : null;
        archiveSummaries = archiveReport.drivers.map((d) => summarizeRestraintDriver(d, archiveLimit));
      } catch (err) {
        console.error(JSON.stringify({ restraint_r2: "parse-skip", error: describeUnknownError(err) }));
      }
      this.ctx.waitUntil(this.saveRestraintToR2(record.compId, params, csv.bytes, archiveSummaries));
      const range = params.driverFrom ? `${params.driverFrom}-${params.driverTo}` : "all";
      const month = String(params.month).padStart(2, "0");
      // 上流キャッシュの無効化 (Refs #543 PR-3)。resummarize と同じ理由 —
      // CSV 取込は kintai 上流を変えないが、次の kintai 読みを再検証に倒す
      const csvYm = `${params.year}-${month}`;
      this.invalidateKintaiUpstreamCache([csvYm, prevYmOf(csvYm)], "restraint-csv");
      return new Response(csv.bytes, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=Shift_JIS",
          "content-disposition": `attachment; filename="restraint_${params.year}${month}_${range}.csv"`,
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      console.error("Restraint csv error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `拘束時間管理表 CSV の取得に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  // -------------------------------------------------------------------------
  // /net780-api/* — theearth F-VOS3020 検索 + NET780 生データ一括ダウンロード
  // (Refs #302)。credential pass-through / theearth セッション共有は
  // /restraint-api と同じ。実機確定知見は ./theearth-net780-client.ts のヘッダ
  // コメントおよび theearth-venus skill の「3要素解析データ (NET780 生データ)
  // ダウンロード F-VOS3020[VehicleComDataDownLoad]」節参照。
  // -------------------------------------------------------------------------

  private async handleNet780Api(request: Request, url: URL): Promise<Response> {
    const routing = resolveTheearthRouting(request.headers);
    if (!routing) {
      return dvrJsonError(400, "X-Theearth-Comp-Id / X-Theearth-User-B64 ヘッダが不正です");
    }
    // 同一 ASP.NET セッションへの並行リクエストはセッションロックで hang/500 する
    // ため、他の theearth 系エンドポイントと同じキューで直列化する。
    return this.theearthQueue.enqueue(() => this.dispatchNet780Api(request, url, routing));
  }

  private async dispatchNet780Api(request: Request, url: URL, routing: TheearthRouting): Promise<Response> {
    if (url.pathname === "/net780-api/login" && request.method === "POST") {
      return this.handleTheearthLogin(request, routing);
    }

    const stored = await this.ctx.storage.get<TheearthSessionRecord>(THEEARTH_SESSION_KEY);
    const token = extractBearerToken(request.headers);
    const record = isTheearthSessionValid(stored, token, routing, Date.now()) ? stored! : null;
    if (!record) {
      return dvrJsonError(401, "セッションが無効か期限切れです。再ログインしてください");
    }

    if (url.pathname === "/net780-api/logout" && request.method === "POST") {
      await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/net780-api/search" && request.method === "GET") {
      return this.handleNet780Search(record, url);
    }
    if (url.pathname === "/net780-api/download" && request.method === "POST") {
      return this.handleNet780Download(record, request);
    }
    if (url.pathname === "/net780-api/r2-view" && request.method === "GET") {
      return this.handleNet780R2View(record.compId, url);
    }
    if (url.pathname === "/net780-api/history" && request.method === "GET") {
      return this.handleNet780History(record.compId, url);
    }
    return dvrJsonError(404, "不明なエンドポイントです");
  }

  /** GET /net780-api/search?operationDateFrom=&operationDateTo=&driverCdFrom=&
   * driverCdTo=&vehicleCdFrom=&vehicleCdTo= — F-GOS0030 の絞込を適用して
   * F-VOS3020 の一覧 (最大30件) を取得する。 */
  private async handleNet780Search(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const params: Net780SearchParams = {
      operationDateFrom: url.searchParams.get("operationDateFrom") || undefined,
      operationDateTo: url.searchParams.get("operationDateTo") || undefined,
      driverCdFrom: url.searchParams.get("driverCdFrom") || undefined,
      driverCdTo: url.searchParams.get("driverCdTo") || undefined,
      vehicleCdFrom: url.searchParams.get("vehicleCdFrom") || undefined,
      vehicleCdTo: url.searchParams.get("vehicleCdTo") || undefined,
    };
    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const rows = await searchNet780(jar, params);
      this.ctx.waitUntil(
        this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
          ...record,
          cookies: Array.from(jar.cookies.entries()),
        }),
      );
      return Response.json({ rows });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      if (err instanceof Net780ParamError) {
        return dvrJsonError(400, err.message);
      }
      console.error("Net780 search error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `NET780 検索に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** POST /net780-api/download — body `{targets: [{operationNo, startDateTime}]}`
   * (常に1件) を選択した運行の NET780 生データ zip をそのままストリーム素通し
   * する (`handleReportZip` と同型)。複数運行の一括ダウンロードは、後から
   * 個別運行を安全に取り出せない ZIP (`operationCount > 1`) を生んでしまう
   * ため廃止した — フロント側で選択件数分この endpoint を順に呼ぶ (Refs #299)。
   * ダウンロード postback は HTTP 503 の再現性が高い (theearth-net780-client.ts
   * ヘッダコメント参照) ため、数回リトライする。 */
  private async handleNet780Download(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { targets?: unknown };
    try {
      body = (await request.json()) as { targets?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const targets = Array.isArray(body.targets) ? (body.targets as Net780DownloadTarget[]) : [];
    if (targets.length !== 1) {
      return dvrJsonError(
        400,
        `NET780 ダウンロードは1件ずつ実行してください (受領: ${targets.length}件) — ` +
          "個別運行の再取得を保証するため一括ダウンロードは廃止しました",
      );
    }
    try {
      validateNet780DownloadTargets(targets);
    } catch (err) {
      if (err instanceof Net780ParamError) return dvrJsonError(400, err.message);
      throw err;
    }

    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      // HTTP 503 等の一時的な不安定さ (theearth-net780-client.ts 実機確定) は
      // 間隔を空けてリトライする (`retryNet780Download`、無人アーカイブ
      // `runNet780ArchiveBatch` と共通)。session 切れ・それ以外のエラーは即座に諦める。
      const zip = await retryNet780Download(() => downloadNet780Zip(jar, targets));
      this.ctx.waitUntil(
        this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
          ...record,
          cookies: Array.from(jar.cookies.entries()),
        }),
      );
      // ダウンロードできた ZIP をそのまま R2 にアーカイブする (Refs #302 続き)。
      // 応答をブロックしない best-effort — 保存失敗はログのみ。
      this.ctx.waitUntil(this.saveNet780ToR2(record.compId, targets, zip));
      return new Response(zip, {
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="net780-${targets[0]!.operationNo}.zip"`,
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      console.error("Net780 download error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `NET780 ダウンロードに失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** ダウンロードできた NET780 ZIP (常に単一運行、Refs #299) を R2 にアーカイブ
   * する。ZIP 本体は内容の SHA-256 で dedup 保存し、operationNo からその ZIP を
   * 指すポインタ index を (常に上書きで) 書く — NET780 生データは過去の運行
   * 記録で内容が変わらないため、restraint 系のような版管理は不要。
   * waitUntil 前提の best-effort — 保存失敗でユーザーへの応答は落とさない。
   *
   * **既知の罠 (実害確認済み、2026-07-19)**: `upsertNet780Catalog` (D1 書き込み)
   * は以前この関数内部でさらに `this.ctx.waitUntil(...)` を呼ぶ二重ネスト構造
   * だった。この関数自体が既に呼び出し元 (`handleNet780Download`) の
   * `this.ctx.waitUntil(this.saveNet780ToR2(...))` で実行される非同期処理なので、
   * 内部でさらに `waitUntil` に登録すると、この関数の Promise が resolve した
   * 時点でまだ内側の D1 書き込みが完了していない可能性があり、その場合 DO
   * インスタンスが処理を打ち切ってしまう。実機で確認したところ R2 書き込み
   * (`await` で直列化済み) は毎回成功するのに D1 書き込みだけが消えるという
   * 症状が実際に発生した (`dtako_uploads` に対象 operation_no の行が一切
   * 作られない)。`await` で直列化し、この関数自体の完了を D1 書き込み完了まで
   * 待つようにして解消した。
   *
   * 戻り値は保存の成否 (Refs #760 の 26)。ブラウザ経路 (`handleNet780Download`)
   * は従来どおり無視する (best-effort のまま) が、無人アーカイブ
   * (`runNet780ArchiveBatch`) は `ok: false` をその運行の `status: "error"` に
   * 載せる — 保存できていないのに `archived` と報告しないため。例外は従来どおり
   * ここで握って投げない。 */
  private async saveNet780ToR2(
    compId: string,
    targets: Net780DownloadTarget[],
    zipBytes: ArrayBuffer,
    /** この時刻 (ISO) を過ぎたら消してよい。null = 消さない (`deleteExpiredNet780Zips`) */
    expiresAt: string | null = null,
  ): Promise<{ ok: true; zipKey: string; dedup: boolean } | { ok: false; error: string }> {
    const bucket = this.env.DTAKO_R2;
    // R2 未 binding の環境ではアーカイブなし (ダウンロード自体は成功させる)
    if (!bucket) return { ok: false, error: "R2 (DTAKO_R2) が未設定です" };
    const prefix = this.env.NET780_R2_PREFIX || "net780";
    const paths = net780R2Paths(prefix, compId);
    const fetchedAt = new Date().toISOString();
    try {
      const sha256 = await this.sha256Hex(zipBytes);
      const zipKey = paths.zipObject(sha256);
      const existing = await bucket.head(zipKey);
      if (!existing) {
        await bucket.put(zipKey, zipBytes, {
          httpMetadata: { contentType: "application/zip" },
          customMetadata: { sha256, fetchedAt },
        });
      }
      for (const target of targets) {
        await bucket.put(
          paths.indexObject(target.operationNo),
          net780R2IndexBody({
            zipKey,
            startDateTime: target.startDateTime,
            fetchedAt,
            operationCount: targets.length,
          }),
          { httpMetadata: { contentType: "application/json" } },
        );
        await this.upsertNet780Catalog(compId, target, zipKey, fetchedAt, targets.length, expiresAt);
      }
      console.log(
        JSON.stringify({ net780_r2: "done", zipKey, operations: targets.length, dedup: !!existing }),
      );
      return { ok: true, zipKey, dedup: !!existing };
    } catch (err) {
      const error = describeUnknownError(err);
      console.error(JSON.stringify({ net780_r2: "error", error }));
      return { ok: false, error };
    }
  }

  /** D1 検索カタログ (`dtako_uploads`、Refs #299) に NET780 の1行を upsert する。
   * 車番 (vehicle_cd) は theearth F-VOS3020 の検索結果グリッドに含まれない
   * (`lblVehicleName` のみ、車輌CD自体は無い) ため NULL のまま — 検索は
   * vehicle_name の部分一致 + driver_cd1 の完全一致で行う想定。comp_id
   * (theearth 会社ID) で書き込み、検索側も必ずこれで絞り込んでテナント間の
   * 混在を防ぐ。`operationCount` も書き込み、`operation_count !== 1` の行は
   * by-operation.get.ts (Nitro、`/operations` タブ用) が個別抽出不可として
   * 拒否する — r2-view (この DO) 側の同種ガードと揃える (実害: 2026-07-18、
   * 複数運行 archive の zip を由来不明のまま返し parse エラーになった)。
   * D1 はあくまで再構築可能なインデックスなので、binding 未設定や書き込み
   * 失敗は内部で catch してログのみに留め、呼び出し元 (`saveNet780ToR2`) には
   * 例外を伝播させない (best-effort)。呼び出し元はこの完了を `await` する
   * (二重 `waitUntil` ネストで完了が保証されない不具合があったため、Refs
   * `saveNet780ToR2` のコメント)。 */
  private async upsertNet780Catalog(
    compId: string,
    target: Net780DownloadTarget,
    zipKey: string,
    fetchedAt: string,
    operationCount: number,
    expiresAt: string | null,
  ): Promise<void> {
    const db = this.env.DTAKO_DB;
    if (!db) return;
    try {
      await db
        .prepare(
          `INSERT INTO dtako_uploads
             (dataset, schema_version, comp_id, vehicle_name, driver_cd1, driver_name1, operation_no, start_datetime, r2_key, uploaded_at, operation_count, expires_at)
           VALUES ('net780', '1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(dataset, operation_no) WHERE operation_no IS NOT NULL DO UPDATE SET
             comp_id = excluded.comp_id,
             vehicle_name = excluded.vehicle_name,
             driver_cd1 = excluded.driver_cd1,
             driver_name1 = excluded.driver_name1,
             start_datetime = excluded.start_datetime,
             r2_key = excluded.r2_key,
             uploaded_at = excluded.uploaded_at,
             operation_count = excluded.operation_count,
             expires_at = excluded.expires_at`,
        )
        .bind(
          compId,
          target.vehicleName ?? null,
          target.driverCd1 ?? null,
          target.driverName1 ?? null,
          target.operationNo,
          target.startDateTime,
          zipKey,
          fetchedAt,
          operationCount,
          expiresAt,
        )
        .run();
    } catch (err) {
      console.error(JSON.stringify({ net780_d1: "error", error: describeUnknownError(err) }));
    }
  }

  /** GET /net780-api/history?vehicleName=&driverCd1= — D1 検索カタログ
   * (`dtako_uploads`、Refs #299) から過去にダウンロード済みの運行を検索する。
   * vehicleName は部分一致、driverCd1 は完全一致。両方省略時は直近200件を返す。
   * comp_id (theearth 会社ID) で必ず絞り込み、他社データが混在しないようにする。
   * D1 未 binding は 503 (検索機能そのものが使えないので、R2/theearth 側の
   * 動作には影響しない)。 */
  private async handleNet780History(compId: string, url: URL): Promise<Response> {
    const db = this.env.DTAKO_DB;
    if (!db) {
      return dvrJsonError(503, "検索カタログ (DTAKO_DB) が未設定です");
    }
    const vehicleName = url.searchParams.get("vehicleName")?.trim() || null;
    const driverCd1 = url.searchParams.get("driverCd1")?.trim() || null;

    const conditions = ["dataset = 'net780'", "comp_id = ?"];
    const params: unknown[] = [compId];
    if (vehicleName) {
      conditions.push("vehicle_name LIKE ? ESCAPE '\\'");
      params.push(`%${vehicleName.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (driverCd1) {
      conditions.push("driver_cd1 = ?");
      params.push(driverCd1);
    }

    try {
      const result = await db
        .prepare(
          `SELECT operation_no, vehicle_name, driver_cd1, driver_name1, start_datetime, r2_key, uploaded_at
           FROM dtako_uploads
           WHERE ${conditions.join(" AND ")}
           ORDER BY uploaded_at DESC
           LIMIT 200`,
        )
        .bind(...params)
        .all();
      return Response.json({ rows: result.results ?? [] });
    } catch (err) {
      console.error(JSON.stringify({ net780_history: "error", error: describeUnknownError(err) }));
      return dvrJsonError(502, "検索カタログの取得に失敗しました");
    }
  }

  /** GET /net780-api/r2-view?operationNo= — 過去に**単一運行として**
   * ダウンロード済みの operationNo なら theearth に再アクセスせず R2
   * アーカイブから ZIP をそのまま返す (`extractSingleOperationZip` +
   * `parseNet780Zip` はフロント側で従来どおり実行、フォーマットは
   * ダウンロード直後の ZIP と同一)。`operationCount > 1` は Refs #299 で
   * ダウンロードを1件ずつに変更する前 (旧 handleNet780Download) が複数選択を
   * 一括で archive していた名残 — そうした旧 archive は安全に対象運行だけを
   * 取り出せない (Net780R2Index のコメント参照) ため 404 と同様にフォールバック
   * させる。未アーカイブも 404 — 呼び出し側は通常の /net780-api/download に
   * フォールバックすること。 */
  private async handleNet780R2View(compId: string, url: URL): Promise<Response> {
    const operationNo = url.searchParams.get("operationNo") ?? "";
    if (!/^\d{22}$/.test(operationNo)) {
      // ★ **利用者の入力ミスとして書かない** (Refs #1041/#1011)。運行NO を手で入れる画面は
      // 無く、ここへ来る `operationNo` は画面が運行詳細 (`/operations/{unko_no}`) の
      // route param をそのまま渡している — 「22桁の数値で指定してください」と
      // 言われても**利用者には直しようが無い**。書くのは「この形の運行NO では
      // NET780 を引けない」まで。
      //
      // ★ **前半分の `server/api/net780/by-operation.get.ts` の 400 と揃える** (Refs #1038)。
      // あちらの JSDoc がこの `handleNet780R2View` を名指しで「同じガード」と書いているのに
      // 片割れだけ直った状態になっていた。
      //
      // ★ **ASCII に寄せる必要は無い** — `dvrJsonError` は本文 JSON (`{error: …}`) を返すので、
      // 非 ASCII が落ちる #886 の reason phrase の穴は踏まない (同じ #1038 でも
      // `statusMessage` を ASCII にしたのは h3 の `createError` を使う側だけの事情)。
      //
      // ★ **桁の検査は緩めない。**本番 `/api/operations` 全件 **8,037 件が 22 桁 / 23 桁 0 件**
      // (2026-08-28 実測、読むだけ)。変えるのは文言だけ。
      return dvrJsonError(
        400,
        "NET780 のアーカイブは 22 桁の運行NO でしか引けません (受け取った operationNo はその形ではありません)。運行NO は画面が渡しているので、利用者の入力の誤りではありません。",
      );
    }
    const bucket = this.env.DTAKO_R2;
    if (!bucket) return dvrJsonError(503, "R2 (DTAKO_R2) が未設定です");
    const prefix = this.env.NET780_R2_PREFIX || "net780";
    const paths = net780R2Paths(prefix, compId);
    const indexObj = await bucket.get(paths.indexObject(operationNo));
    if (!indexObj) {
      return dvrJsonError(404, "R2 にアーカイブがありません (まだダウンロードされていません)");
    }
    const index = (await indexObj.json()) as { zipKey: string; operationCount: number };
    if (index.operationCount > 1) {
      return dvrJsonError(
        404,
        "R2 アーカイブは複数運行の一括ダウンロードのため、この運行単体では安全に取り出せません",
      );
    }
    const zipObj = await bucket.get(index.zipKey);
    if (!zipObj) {
      return dvrJsonError(404, "R2 のアーカイブ本体が見つかりません (index との不整合)");
    }
    return new Response(zipObj.body, {
      headers: {
        "content-type": "application/zip",
        "cache-control": "no-store",
      },
    });
  }

  /** report 系 API 呼び出しの共通ラッパ (callDvrVenus と同型): cookie 書き戻し +
   * セッション切れ 401 / パラメータ不正 400 / その他 502 のマッピング。 */
  private async callReportAction<T>(
    record: TheearthSessionRecord,
    errorLabel: string,
    fn: (jar: CookieJar) => Promise<T>,
  ): Promise<Response> {
    const jar: CookieJar = { cookies: new Map(record.cookies) };
    try {
      const result = await fn(jar);
      await this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
        ...record,
        cookies: Array.from(jar.cookies.entries()),
      });
      return Response.json(result);
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      if (err instanceof ReportParamError) {
        return dvrJsonError(400, err.message);
      }
      console.error(`Report ${errorLabel} error:`, err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `${errorLabel}に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** GET /daily-report-api/list?from=&to=&vehicleFrom=&vehicleTo=&driverFrom=&driverTo= — F-DES1010
   * 全ページ収集。from/to は "YYYY/MM/DD HH:mm" 形式 (harvestDailyReport の
   * HarvestRange)。読取日ソートが降順設定になっているか (`sortOk`) も併せて返す —
   * false の場合フロント側で「表示条件指定を確認してください」の警告を出す想定
   * (SKILL.md 早期打ち切りの前提)。
   *
   * F-GOS0030 の絞込条件は取得のたびに一時適用して、取得後は必ず元へ戻す
   * (`withDisplayNarrow` 参照、アカウント単位の共有設定のため)。読取日 range は
   * **常に** from/to で上書きする (共有設定に残留した読取日下限が一覧グリッドを
   * 絞り、期間外検索がエラーなく 0 件になる事故の再発防止)。vehicleFrom/vehicleTo
   * (車輌CD、両方揃った時のみ) はこれに加えて車輌絞込も適用する。絞込は btnUpdate
   * 応答 (= `firstPageHtml`) にしか反映されないため、それを harvest の 1 ページ目に
   * 流し込む。2 ページ目以降のページャ postback で絞込が維持されるかは未検証
   * (実データが 1 ページに収まり確認不能だった) なので、返す直前に車輌CD range で
   * 防御的にフィルタして「絞れていない行が混ざる」事故を塞ぐ (期間は
   * harvestDailyReport が常に workEndDateTime でフィルタ済み)。
   *
   * 同一 theearth セッションへの並行リクエストはセッションロックで hang/500 する
   * ため、必ず逐次実行する (Promise.all で並列化しない)。 */
  private handleReportList(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    const vehicleFrom = url.searchParams.get("vehicleFrom");
    const vehicleTo = url.searchParams.get("vehicleTo");
    const driverFrom = url.searchParams.get("driverFrom");
    const driverTo = url.searchParams.get("driverTo");
    return this.callReportAction(record, "運転日報の取得", async (jar) => {
      // 並び順チェック (F-GOS0030) は表示用の事前確認に過ぎない (早期打ち切りの
      // 安全性は harvestDailyReport 側の単調非増加ランタイム検証が守る) ため、
      // ここが 500 でも一覧取得全体を落とさない (staging 2026-07-10 に F-GOS0030
      // が HTTP 500 を返し続けて一覧が全滅した事象への対処)。sortOk=null で
      // 「確認できなかった」をフロントに伝える。セッション切れだけは即 401 に
      // したいので rethrow する。
      let sortOk: boolean | null = null;
      try {
        sortOk = await verifyReadNoDescending(jar);
      } catch (err) {
        if (err instanceof VenusSessionExpiredError) throw err;
        console.error("Report list sort check error (degraded to sortOk=null):", err);
      }
      // 読取日絞込は常に適用する。F-GOS0030 (アカウント共有設定) に残留した読取日
      // 下限 (実機で "26/4/29〜" を確認) が一覧グリッド自体を絞るため、明示上書き
      // しないと残留値より前の期間の検索がエラーなく 0 件になる (Refs #524)。
      const narrow: DisplayNarrow = { readDate: { from, to } };
      if (vehicleFrom && vehicleTo) narrow.vehicle = { from: vehicleFrom, to: vehicleTo };
      // 乗務員CD range (両方揃った時のみ)。グリッドが対象乗務員の行だけになり、
      // ページ送り数が激減する (全社 950 行 → 1 名 ~20 行、Refs #536)。結果の
      // 取りこぼし防止のため防御的な後段フィルタは掛けない (theearth 側の条件が
      // 乗務員2 にも一致し得るため。front 側の絞込表示がそのまま最終形になる)。
      if (driverFrom && driverTo) narrow.driver = { from: driverFrom, to: driverTo };
      const harvested = await withDisplayNarrow(
        jar,
        narrow,
        (narrowJar, firstPageHtml) =>
          harvestDailyReport(narrowJar, { from, to }, undefined, undefined, firstPageHtml),
      );
      if (vehicleFrom && vehicleTo) {
        const lo = Number(vehicleFrom);
        const hi = Number(vehicleTo);
        const rows = harvested.filter((r) => {
          const cd = r.vehicleCd === null ? Number.NaN : Number(r.vehicleCd);
          return cd >= lo && cd <= hi;
        });
        return { rows, sortOk };
      }
      return { rows: harvested, sortOk };
    });
  }

  /** GET /daily-report-api/expense?opeNo=&startOpe= — F-DES1012 給油行の現在値。 */
  private handleReportExpenseForm(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const opeNo = url.searchParams.get("opeNo") ?? "";
    const startOpe = url.searchParams.get("startOpe") ?? "";
    return this.callReportAction(record, "経費入力フォームの取得", async (jar) => {
      // theearth セッションに残る「読み込み済み運行」を解放してから開く (別運行の
      // グリッドが返る事故の根治、releaseLoadedOperation の doc 参照。Refs #540)
      await releaseLoadedOperation(jar);
      return getExpenseForm(jar, opeNo, startOpe);
    });
  }

  /** POST /daily-report-api/expense/save — `btnExpenceEditSetting` postback で
   * 給油行 1 件を登録する (body は SaveFuelRowParams)。 */
  private async handleReportExpenseSave(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: SaveFuelRowParams;
    try {
      body = (await request.json()) as SaveFuelRowParams;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    return this.callReportAction(record, "給油行の登録", (jar) => saveFuelRow(jar, body));
  }

  /** POST /daily-report-api/expense/add — 新規行テンプレート (`itxt*`) +
   * `btnInsertButton` postback で給油行を 1 件追加する (body は AddFuelRowParams、
   * 給油 0 件の運行でも追加できる)。 */
  private async handleReportExpenseAdd(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: AddFuelRowParams;
    try {
      body = (await request.json()) as AddFuelRowParams;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    return this.callReportAction(record, "給油行の追加", (jar) => addFuelRow(jar, body));
  }

  /** POST /daily-report-api/expense/delete — `lstFuel_btnDeleteButton_<N>` postback で
   * 給油行 1 件を削除する (body は DeleteFuelRowParams、Refs #280)。 */
  private async handleReportExpenseDelete(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: DeleteFuelRowParams;
    try {
      body = (await request.json()) as DeleteFuelRowParams;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    return this.callReportAction(record, "給油行の削除", (jar) => deleteFuelRow(jar, body));
  }

  /** POST /daily-report-api/expense/recalculate — `btnScore` postback で評価点を
   * 再集計する (body は `{opeNo, startOpe}`)。`recalculateExpense` (→
   * `recalculateByScore`) は GET の前に無条件で `unlockOperation` を呼ぶ
   * (Refs #633-23)。`btnInitialize` は他ユーザーの正当な編集ロックも解除しうる
   * ため、応答 (`unlocked`) に加えて構造化ログにも必ず出す。 */
  private async handleReportExpenseRecalculate(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { opeNo?: unknown; startOpe?: unknown };
    try {
      body = (await request.json()) as { opeNo?: unknown; startOpe?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const opeNo = typeof body.opeNo === "string" ? body.opeNo : "";
    const startOpe = typeof body.startOpe === "string" ? body.startOpe : "";
    return this.callReportAction(record, "評価点再集計", async (jar) => {
      const result = await recalculateExpense(jar, opeNo, startOpe);
      console.log(
        JSON.stringify({
          daily_report_expense_recalculate: "ok",
          ope_no: opeNo,
          theearth_unlocked: result.unlocked,
        }),
      );
      return result;
    });
  }

  /** POST /daily-report-api/expense/link-sys — `btnScore` (再集計) → `btnLinkSys`
   * (システム連動開始) の連鎖 postback (body は `{opeNo, startOpe}`)。theearth 側に
   * データを連動させる本番アクション。成功シグナル観測のため worker 側で log を厚く出す。 */
  private async handleReportSystemLink(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { opeNo?: unknown; startOpe?: unknown };
    try {
      body = (await request.json()) as { opeNo?: unknown; startOpe?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const opeNo = typeof body.opeNo === "string" ? body.opeNo : "";
    const startOpe = typeof body.startOpe === "string" ? body.startOpe : "";
    return this.callReportAction(record, "システム連動開始", (jar) => startSystemLink(jar, opeNo, startOpe));
  }

  /** GET /daily-report-api/zip — F-NOS3010 の編集後 csvdata.zip を browser に
   * ストリーム素通しする (handleDvrFile と同型、JSON でなく binary body なので
   * callReportAction ではなく専用 handler にしてある)。2 つの指定方法がある:
   *
   * - `?opeNo=&startOpe=` — **単一運行のみ** の zip (運行データ選択モード、Refs #203)
   * - `?from=&to=` — 日付範囲 ("YYYY-MM-DD"、downloadCsvZip の CsvDateRange) */
  private async handleReportZip(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const opeNo = url.searchParams.get("opeNo") ?? "";
    const startOpe = url.searchParams.get("startOpe") ?? "";
    const startDate = url.searchParams.get("from") ?? "";
    const endDate = url.searchParams.get("to") ?? "";
    const jar: CookieJar = { cookies: new Map(record.cookies) };
    const filenameSuffix = opeNo ? opeNo : record.compId;
    try {
      const bytes = opeNo
        ? await downloadOperationCsvZip(jar, { opeNo, startOpe })
        : await downloadEditedZip(jar, { startDate, endDate });
      // cookie 書き戻しはヘッダ送出をブロックしない (handleDvrFile と同じ理由)。
      this.ctx.waitUntil(
        this.ctx.storage.put<TheearthSessionRecord>(THEEARTH_SESSION_KEY, {
          ...record,
          cookies: Array.from(jar.cookies.entries()),
        }),
      );
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="csvdata-${filenameSuffix}.zip"`,
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      if (err instanceof VenusSessionExpiredError) {
        await this.ctx.storage.delete(THEEARTH_SESSION_KEY);
        return dvrJsonError(401, THEEARTH_SESSION_EXPIRED_MESSAGE);
      }
      if (err instanceof ReportParamError) {
        return dvrJsonError(400, err.message);
      }
      console.error("Report zip error:", err);
      const message =
        err instanceof TheearthClientError
          ? err.message
          : `csvdata.zip の取得に失敗しました (${describeUnknownError(err)})`;
      return dvrJsonError(502, message);
    }
  }

  /** POST /daily-report-api/unlock — F-DES1010 の行選択 + `btnInitialize`
   * postback で、対象運行 1 件だけの編集ロックを解除する (全ロック一括解放では
   * ない、cdp-pair 実機確認、Refs #183)。 */
  private async handleReportUnlock(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { opeNo?: unknown; startOpe?: unknown };
    try {
      body = (await request.json()) as { opeNo?: unknown; startOpe?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const opeNo = typeof body.opeNo === "string" ? body.opeNo : "";
    const startOpe = typeof body.startOpe === "string" ? body.startOpe : "";
    return this.callReportAction(record, "編集制御解除", async (jar) => {
      await unlockOperation(jar, { opeNo, startOpe });
      return { ok: true };
    });
  }

  /** GET /daily-report-api/work?opeNo=&startOpe= — F-DES1013 作業行の現在値
   * (Refs #170)。 */
  private handleReportWorkForm(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const opeNo = url.searchParams.get("opeNo") ?? "";
    const startOpe = url.searchParams.get("startOpe") ?? "";
    return this.callReportAction(record, "作業入力フォームの取得", async (jar) => {
      await releaseLoadedOperation(jar);
      return getWorkForm(jar, opeNo, startOpe);
    });
  }

  /** POST /daily-report-api/work/edit-start — 対象行の `btnEditButton` postback で
   * 編集モードにし、編集モード行の現在値を返す (body は `{opeNo, startOpe,
   * ctrlIndex}`、Refs #170)。応答ページは storage に保存して保存 postback で再利用。 */
  private async handleReportWorkEditStart(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { opeNo?: unknown; startOpe?: unknown; ctrlIndex?: unknown };
    try {
      body = (await request.json()) as { opeNo?: unknown; startOpe?: unknown; ctrlIndex?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const opeNo = typeof body.opeNo === "string" ? body.opeNo : "";
    const startOpe = typeof body.startOpe === "string" ? body.startOpe : "";
    const ctrlIndex = typeof body.ctrlIndex === "number" ? body.ctrlIndex : -1;
    return this.callReportAction(record, "作業行の編集開始", async (jar) => {
      const { row, editHtml } = await startWorkRowEdit(jar, { opeNo, startOpe, ctrlIndex });
      await this.ctx.storage.put<WorkEditPageRecord>(REPORT_WORK_EDIT_PAGE_KEY, {
        opeNo,
        startOpe,
        ctrlIndex,
        html: editHtml,
        savedAt: Date.now(),
      });
      return { row };
    });
  }

  /** POST /daily-report-api/work/save — 編集モード行の値を書き換えて
   * `btnUpdateButton` postback で保存する (body は SaveWorkRowParams、Refs #170)。
   * postback には handleReportWorkEditStart が保存した編集モードページを使う。 */
  private async handleReportWorkSave(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: SaveWorkRowParams;
    try {
      body = (await request.json()) as SaveWorkRowParams;
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const page = await this.ctx.storage.get<WorkEditPageRecord>(REPORT_WORK_EDIT_PAGE_KEY);
    if (!page || page.opeNo !== body.opeNo || page.startOpe !== body.startOpe || page.ctrlIndex !== body.ctrlIndex) {
      return dvrJsonError(409, "作業行の編集開始情報がありません — 行の「編集」からやり直してください");
    }
    if (Date.now() - page.savedAt > REPORT_REVISE_PAGE_TTL_MS) {
      await this.ctx.storage.delete(REPORT_WORK_EDIT_PAGE_KEY);
      return dvrJsonError(409, "作業行の編集開始から時間が経ちすぎています — 行の「編集」からやり直してください");
    }
    return this.callReportAction(record, "作業行の更新", async (jar) => {
      const result = await saveWorkRowFromPage(jar, page.html, body);
      await this.ctx.storage.delete(REPORT_WORK_EDIT_PAGE_KEY);
      return result;
    });
  }

  /** POST /daily-report-api/work/recalculate — F-DES1013 の `btnScore` postback で
   * 作業時間を再集計する (DriverState1〜5Min が更新される。body は `{opeNo, startOpe}`)。
   * `recalculateWork` (→ `recalculateByScore`) は GET の前に無条件で
   * `unlockOperation` を呼ぶ (Refs #633-23、ユーザー指示: 死んだセッションが
   * 残したロックで弾かれるより先に解除して普通に通る方が正しい)。`btnInitialize`
   * は他ユーザーの正当な編集ロックも解除しうるため、応答 (`unlocked`) に加えて
   * 構造化ログにも必ず出す。 */
  private async handleReportWorkRecalculate(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { opeNo?: unknown; startOpe?: unknown };
    try {
      body = (await request.json()) as { opeNo?: unknown; startOpe?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const opeNo = typeof body.opeNo === "string" ? body.opeNo : "";
    const startOpe = typeof body.startOpe === "string" ? body.startOpe : "";
    return this.callReportAction(record, "作業時間再集計", async (jar) => {
      const result = await recalculateWork(jar, opeNo, startOpe);
      console.log(
        JSON.stringify({
          daily_report_work_recalculate: "ok",
          ope_no: opeNo,
          theearth_unlocked: result.unlocked,
        }),
      );
      return result;
    });
  }

  /** GET /daily-report-api/second-driver?opeNo=&startOpe= — 2マン運行の 2 人目
   * (`{ second: { cd, name } | null }`、1 人乗務は null)。読むだけ。 */
  private handleReportSecondDriver(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const opeNo = url.searchParams.get("opeNo") ?? "";
    const startOpe = url.searchParams.get("startOpe") ?? "";
    return this.callReportAction(record, "2 人目の乗務員の取得", async (jar) => ({
      second: await getSecondDriver(jar, opeNo, startOpe),
    }));
  }

  /** GET /daily-report-api/revise?opeNo=&startOpe= — F-DES1011 乗務員CD 等の現在値
   * (Refs #171)。取得時のページ HTML を DO storage に保存し、登録 postback で
   * 再利用する (F-DES1011 は最初の GET でだけ運行データがロードされるため、
   * 登録時に fresh GET し直すと初期値が空で返る。staging 実機 2026-07-10)。 */
  private handleReportReviseForm(record: TheearthSessionRecord, url: URL): Promise<Response> {
    const opeNo = url.searchParams.get("opeNo") ?? "";
    const startOpe = url.searchParams.get("startOpe") ?? "";
    return this.callReportAction(record, "運行データ修正フォームの取得", async (jar) => {
      await releaseLoadedOperation(jar);
      const { form, pageHtml } = await getReviseFormPage(jar, opeNo, startOpe);
      await this.ctx.storage.put<RevisePageRecord>(REPORT_REVISE_PAGE_KEY, {
        opeNo,
        startOpe,
        html: pageHtml,
        savedAt: Date.now(),
      });
      return form;
    });
  }

  /** POST /daily-report-api/revise/save — `btnReg` postback で乗務員CD を登録する
   * (body は `{opeNo, startOpe, driver1}`、Refs #171)。postback には
   * handleReportReviseForm が保存した取得時ページを使う。無い/古い/別運行の
   * 場合はフォームの開き直しを促す (fresh GET へのフォールバックはしない —
   * 初期値が空のページを送って既存データを消す事故を防ぐ)。 */
  private async handleReportReviseSave(record: TheearthSessionRecord, request: Request): Promise<Response> {
    let body: { opeNo?: unknown; startOpe?: unknown; driver1?: unknown };
    try {
      body = (await request.json()) as { opeNo?: unknown; startOpe?: unknown; driver1?: unknown };
    } catch {
      return dvrJsonError(400, "JSON body が必要です");
    }
    const opeNo = typeof body.opeNo === "string" ? body.opeNo : "";
    const startOpe = typeof body.startOpe === "string" ? body.startOpe : "";
    const driver1 = typeof body.driver1 === "string" ? body.driver1 : "";

    const page = await this.ctx.storage.get<RevisePageRecord>(REPORT_REVISE_PAGE_KEY);
    if (!page || page.opeNo !== opeNo || page.startOpe !== startOpe) {
      return dvrJsonError(409, "運行データ修正フォームの取得情報がありません — モーダルを開き直してください");
    }
    if (Date.now() - page.savedAt > REPORT_REVISE_PAGE_TTL_MS) {
      await this.ctx.storage.delete(REPORT_REVISE_PAGE_KEY);
      return dvrJsonError(409, "運行データ修正フォームの取得から時間が経ちすぎています — モーダルを開き直してください");
    }
    return this.callReportAction(record, "乗務員の登録", async (jar) => {
      const result = await saveDriverFromPage(jar, page.html, { opeNo, startOpe, driver1 });
      // 使用済み viewstate は再利用しない (二重送信・stale postback 防止)。
      await this.ctx.storage.delete(REPORT_REVISE_PAGE_KEY);
      return result;
    });
  }

  /** GET /daily-report-api/masters — 事業所/車輌/乗務員マスタ (VenusBridge
   * `Request_NetDvrFuncInitValue`、/dvr-api/masters と同一実装)。乗務員CD →
   * 名称の live 解決と検索フォーム用 (Refs #171)。 */
  private handleReportMasters(record: TheearthSessionRecord): Promise<Response> {
    return this.callReportAction(record, "マスタの取得", (jar) => getDvrMasters(jar));
  }

  /** `/scraper-zip/:compId/:requestId` — 1回だけ取得できる zip ダウンロード。 */
  private async handleZipDownload(url: URL): Promise<Response> {
    const parts = url.pathname.split("/").filter(Boolean); // ["scraper-zip", compId, requestId]
    const requestId = parts[2];
    if (!requestId) return new Response("Bad Request", { status: 400 });

    const record = await this.ctx.storage.get<StoredZip>(`zip:${requestId}`);
    if (!record) {
      return new Response("Not Found (期限切れ、または既にダウンロード済みです)", { status: 404 });
    }
    await this.ctx.storage.delete(`zip:${requestId}`);

    return new Response(record.bytes, {
      status: 200,
      headers: {
        "content-type": record.contentType ?? "application/zip",
        "content-disposition": `attachment; filename="${record.filename ?? `csvdata-${record.compId}.zip`}"`,
      },
    });
  }

  /** DO storage に溜まった期限切れ zip を掃除する (ダウンロードされずに放置された
   * ケース)。戻り値は `alarm()` の構造化ログと再スケジュール判定 (`remaining` が
   * 0 より大きければ次の掃除を予約する) に使う。 */
  private async sweepExpiredZips(): Promise<{ swept: number; remaining: number }> {
    const all = await this.ctx.storage.list<StoredZip>({ prefix: "zip:" });
    const now = Date.now();
    let swept = 0;
    for (const [key, record] of all) {
      if (now - record.createdAt > ZIP_TTL_MS) {
        await this.ctx.storage.delete(key);
        swept += 1;
      }
    }
    return { swept, remaining: all.size - swept };
  }

  /** `scrape-queue` から pop した 1 件を実行する。account が解決できない
   * (KV から消えた等) 場合はここで failed にして queue を進める。実行そのものは
   * `enqueueScrape` (`scrapeQueue`) を経由させ、同一 DO インスタンス生存中の
   * WS 手動スクレイプ (`runHttpScrapeJob`) との排他を維持する (Refs #205-55 H2 —
   * WS 手動は DO が死ねば接続も切れるので再開可能性は不要だが、生存中の排他は
   * これまで通り必要)。 */
  private async runQueuedScrapeJob(item: QueuedScrapeItem): Promise<void> {
    if (item.kind === "etc_card_rescan") return this.runQueuedEtcCardRescan(item);
    if (item.kind === "net780_watch") return this.runQueuedNet780Watch(item);
    const account = await this.resolveAccount(item.compId);
    if (!account) {
      await recordScrapeJob(this.ctx.storage, item.jobKey, {
        state: "failed",
        error: `comp_id=${item.compId} が DTAKO_ACCOUNTS に見つかりません (alarm drain 時点)`,
      });
      return;
    }
    await this.enqueueScrape(() =>
      this.runCronDtakoScrape(
        account,
        { startDate: item.startDate, endDate: item.endDate },
        item.jobKey,
        item.daily === true,
      ),
    );
  }

  /** 2 つの用途 (① ZIP TTL 掃除、② `/cron/dtako` キューの drain) が同居する
   * (Refs #205-55)。Cloudflare の DO alarm は 1 スロットしか持てず「何のために
   * 起きたか」をプラットフォームから受け取れない — 既存の ZIP 掃除も元々
   * 「理由を問わず毎回やる」設計だった。それを踏襲し、**毎回両方やる**。
   * 構造化ログ 1 行で「今回何をしたか」を判別できるようにする (条件5)。 */
  async alarm(): Promise<void> {
    const zip = await this.sweepExpiredZips();

    // 孤児回収 (条件4)。次に pop する job を実行する**前**に必ず先着させる —
    // 前回の alarm() 呼び出しが `scrape-running` をクリアする前に死んだ孤児が
    // あれば、ここで安全側に倒す (壊す前なら再投入、壊した後/不明なら failed)。
    const orphan = await recoverOrphan(this.ctx.storage);
    if (orphan.interruptedRescan && this.env.DTAKO_DB) {
      await this.noteEtcCardRescan(orphan.interruptedRescan.rescanId, {
        kind: "interrupted",
        acceptedAt: new Date(orphan.interruptedRescan.acceptedAt),
      });
    }

    let queueDrained: string | null = null;
    const next = await popNextScrapeQueueItem(this.ctx.storage);
    if (next) {
      await setRunningPointer(this.ctx.storage, next);
      try {
        await this.runQueuedScrapeJob(next);
      } finally {
        await clearRunningPointer(this.ctx.storage);
      }
      queueDrained = next.jobKey;
    }

    const queueRemaining = ((await this.ctx.storage.get<QueuedScrapeItem[]>(SCRAPE_QUEUE_KEY)) ?? []).length;
    console.log(
      JSON.stringify({
        scrape_alarm: true,
        zip_swept: zip.swept,
        zip_remaining: zip.remaining,
        orphan_recovered: orphan.recovered,
        orphan_failed: orphan.failed,
        orphan_after_ingest: orphan.interruptedAfterIngest,
        orphan_rescan_interrupted: orphan.interruptedRescan?.jobKey ?? null,
        queue_drained: queueDrained,
        queue_remaining: queueRemaining,
      }),
    );

    // 再スケジュール: キューが残っていれば即再発火 (drain 優先)。空なら期限切れ
    // 待ちの zip が残っている時だけ ZIP_TTL_MS 後に予約する。両方無ければ alarm
    // を張らない (元の idle 挙動のまま)。
    if (queueRemaining > 0) {
      await this.ctx.storage.setAlarm(Date.now());
    } else if (zip.remaining > 0) {
      await this.ctx.storage.setAlarm(Date.now() + ZIP_TTL_MS);
    }
  }

  private sendSafely(ws: WebSocket, payload: Record<string, unknown>): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ソケットが既に閉じている場合は無視 (browser 側が先に切断したケース)
    }
  }

  private closeSafely(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  /**
   * WS ハンドシェイクは 101 で成立させ、`{event:"error"}` で理由を 1 件送ってから
   * 閉じる。502 等の HTTP エラーで返すと browser 側 (`app/utils/api.ts` の
   * `triggerScrapeStream`) は「メッセージ 0 件で切断」しか観測できず、
   * `handshake failed (comp_id 不正 / 認証エラー等)` という**実際の原因と無関係な
   * 推測文言**を表示してしまう (2026-07-30 の調査で 2 社分のエラーがこれだった)。
   */
  private rejectWithReason(message: string): Response {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.sendSafely(server, { event: "error", message });
    this.closeSafely(server, 1011, "upstream unavailable");
    return new Response(null, { status: 101, webSocket: client });
  }

  // browser → dtako-scraper 方向は現状不要 (トリガー時のパラメータは接続 URL の
  // query string で完結する) が、将来 client からの中断指示等に備えて no-op で持つ。
  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // 現状 browser → upstream の転送は不要。
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    ws.close(code, reason);
    this.upstream?.close();
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error("DtakoScraperRelayDO WebSocket error:", error);
    ws.close(1011, "Internal error");
    this.upstream?.close();
  }
}
