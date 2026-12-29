/**
 * 給与比較 (拘束時間×賃金計算) tool 本体。すべて read-only、R2 直読み。
 *
 * ロジックは `workers/dtako-scraper-relay/src/dtako-scraper-relay-do.ts` の
 * `handleWageReport` / `loadMonthSummaries` / `handleArchiveMonths` を、DO
 * instance (`this.env`) 依存を外して移植したもの (新規実装しない)。
 */
import { z } from "zod";
import {
  checkWageInvariants,
  computeWageRow,
  minWageForBranch,
  normalizeMinWageMaster,
  normalizeWageConfig,
  normalizeWageMaster,
  type MinWageMaster,
  type WageConfig,
  type WageMaster,
} from "../../../dtako-scraper-relay/src/restraint-wage";
import {
  parseRestraintCsv,
  restraintR2Paths,
  type RestraintDriverSummary,
  type RestraintSummaryDay,
} from "../../../dtako-scraper-relay/src/theearth-restraint-client";
import { resolveSecretBinding } from "../../../dtako-scraper-relay/src/cron";
import {
  gcpPartsFor,
  overlayGcpDayTimes,
  parseGcpDaySummaries,
  parseGcpShiftOverlaps,
  type GcpDayPart,
  type GcpShiftOverlap,
} from "../../../dtako-scraper-relay/src/gcp-day-summaries";
import { OPE_NO_RE, START_OPE_RE } from "../../../dtako-scraper-relay/src/theearth-report-client";
import { inHokkaido, noDriver, NET780_REVIEW_STATUSES, REVIEW_NOTE_MAX } from "../../../dtako-scraper-relay/src/net780-review";
import { CRON_BATCH_MAX_ITEMS } from "../../../dtako-scraper-relay/src/cron-batch";
import {
  SCRAPE_ERROR_LIST_DEFAULT_LIMIT,
  SCRAPE_ERROR_LIST_MAX_LIMIT,
} from "../../../dtako-scraper-relay/src/scrape-error-reader";
import { EVIDENCE_BODY_PREFIX_MAX } from "../../../dtako-scraper-relay/src/theearth-client";
import {
  crossMonthMinutesByDate,
  kosokuPartsByDate,
  parseKosokuDaily,
  parseFerryMinusByDriver,
  parseGapMidnightByDriver,
  parseMinusUnkoByDriver,
  parseOursOutsideByDriver,
  parsePaperDriftByDriver,
  parsePaperOutsideByDriver,
  prevYmOf,
  type KosokuShift,
} from "../../../dtako-scraper-relay/src/kosoku-daily";
import {
  compareTimecardMonth,
  compareTimecardMonthAll,
  parsePdfJson,
  pdfJsonError,
  summarizeCompareResults,
  type CompareResult,
  type CompareSummaryRow,
} from "../../../dtako-scraper-relay/src/timecard-compare";
import {
  DEFAULT_DEST_AREA,
  DEFAULT_LEGS_PER_DRIVER_MONTH,
  DEFAULT_RUNS_PER_DRIVER_MONTH,
  DEST_AREAS,
  breakEvenLegsPerDay,
  estimateCalibrationRatio,
  haulSpeedKmh,
  hourlyWageYen,
  rebuildDeadheadSpeedKmh,
  rebuiltDeadheadKm,
  rebuiltDepotDiffKm,
  rebuiltRuns,
  requiredDrivers,
  restraintHours,
  runsForLegsPerDay,
  sensitivityGrid,
  summarizeDotoRebuild,
} from "../kushiro-doto-rebuild";
import type {
  DepotPoints,
  RebuildOperationInput,
  RebuildTotals,
  SensitivityInput,
  SensitivityRow,
} from "../kushiro-doto-rebuild";
import { DEPOT_KEYS, deadheadFuelYen } from "../kushiro-loading-legs";
import { DEPOTS, isValidLatLng } from "../../../dtako-scraper-relay/src/depot-distance";
import type { DepotKey } from "../../../dtako-scraper-relay/src/depot-distance";
import type { Env } from "../env";
import {
  companiesListPrefix,
  monthsListPrefix,
  summaryListPrefix,
  wageMasterR2Paths,
} from "../r2/keys";
import { getJson, listAllR2, listDelimitedPrefixes } from "../r2/read";
import { McpContentResult, type ToolCaller, type ToolEntry } from "./registry";

function r2Prefix(env: Env): string {
  return env.RESTRAINT_R2_PREFIX || "restraint";
}

const noArgs = z.object({}).strict();

// ===== list_companies ========================================================

/** デジタコ (theearth) の会社コード。給与 (給与大臣) 側の4桁会社コードとは別体系
 *  (1対多) で、桁数も固定ではない (実例: 本番テナントで8桁 "27324455")。
 *  R2 の compId ディレクトリ名を "会社コード" として素通しするだけなので、
 *  数字であること以外は決め打ちしない。 */
const COMP_ID_PATTERN = /^\d{1,20}$/;

export const listCompaniesTool = {
  name: "list_companies",
  description:
    "給与比較アーカイブに存在する会社コード (デジタコ側の数値ID。桁数は会社により異なる) の一覧を返す。" +
    "list_months / get_wage_report / get_restraint_summary の company 引数に使う。",
  inputSchema: noArgs,
  execute: async (env: Env) => {
    const prefixes = await listDelimitedPrefixes(env.DTAKO_R2, companiesListPrefix(r2Prefix(env)));
    const base = companiesListPrefix(r2Prefix(env));
    const companies = prefixes
      .map((p) => p.slice(base.length).replace(/\/$/, ""))
      .filter((c) => COMP_ID_PATTERN.test(c))
      .sort();
    return { companies };
  },
} satisfies ToolEntry<typeof noArgs>;

// ===== list_months ===========================================================

const listMonthsArgs = z
  .object({ company: z.string().regex(COMP_ID_PATTERN).describe("会社コード (デジタコ側の数値ID、list_companies から取得)") })
  .strict();

export const listMonthsTool = {
  name: "list_months",
  description: "指定した会社について、給与比較アーカイブが存在する年月 (YYYY-MM) の一覧を降順で返す。",
  inputSchema: listMonthsArgs,
  execute: async (env: Env, args) => {
    const base = monthsListPrefix(r2Prefix(env), args.company);
    const prefixes = await listDelimitedPrefixes(env.DTAKO_R2, base);
    const months = prefixes
      .map((p) => p.slice(base.length).match(/^(\d{4}-\d{2})\/$/))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => m[1]!)
      .sort((a, b) => b.localeCompare(a));
    return { company: args.company, months };
  },
} satisfies ToolEntry<typeof listMonthsArgs>;

// ===== shared: month summary loader (loadMonthSummaries 移植) ================

interface LoadedSummary {
  data: RestraintDriverSummary;
  fetched_at: string | null;
  last_verified_at: string | null;
}

async function loadMonthSummaries(
  env: Env,
  compId: string,
  ym: string,
): Promise<{ summaries: LoadedSummary[]; noDataDrivers: string[] }> {
  const objects = await listAllR2(env.DTAKO_R2, summaryListPrefix(r2Prefix(env), compId, ym));
  const latests = objects.filter((o) => o.key.endsWith("/latest.json"));
  const summaries: LoadedSummary[] = [];
  const noDataDrivers: string[] = [];
  const loaded = await Promise.all(
    latests.map(async (meta) => {
      const parsed = await getJson<unknown>(env.DTAKO_R2, meta.key);
      if (parsed === null) return null;
      return { meta, parsed };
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
    const summary = parsed as RestraintDriverSummary & { days?: unknown };
    summaries.push({
      data: { ...summary, days: Array.isArray(summary.days) ? (summary.days as RestraintSummaryDay[]) : [] },
      fetched_at: meta.customMetadata?.fetchedAt ?? null,
      last_verified_at: meta.customMetadata?.lastVerifiedAt ?? null,
    });
  }
  summaries.sort((a, b) => a.data.driverCd.localeCompare(b.data.driverCd, undefined, { numeric: true }));
  return { summaries, noDataDrivers };
}

function parseYm(ym: string): { year: number; month: number } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

const monthArgsShape = {
  company: z.string().regex(COMP_ID_PATTERN).describe("会社コード (デジタコ側の数値ID、list_companies から取得)"),
  month: z.string().regex(/^\d{4}-\d{2}$/).describe("対象年月 (YYYY-MM、list_months から取得)"),
};

// ===== get_wage_report ========================================================

/** 拘束時間の出どころ (画面の `RestraintSourceKey` と同じ値域、Refs #675)。 */
const RESTRAINT_SOURCES = ["current", "gcp"] as const;

/** 省略時の既定。**画面 (最低賃金チェック) の既定と揃える** — 揃っていないと
 * 同じ会社・月・乗務員で MCP と画面が違う数字を返し、MCP を根拠に判断できない。 */
const DEFAULT_RESTRAINT_SOURCE = "gcp" as const;

const getWageReportArgs = z
  .object({
    ...monthArgsShape,
    source: z
      .enum(RESTRAINT_SOURCES)
      .optional()
      .describe(
        "拘束時間の出どころ。省略時は gcp (最低賃金チェック画面の既定と同じ)。" +
          "gcp = GCP kintai.day_summaries の拘束時間だけを差し替えて再計算 " +
          "(休暇・休日区分・運転/荷役は current のまま) / " +
          "current = theearth 拘束時間管理表 (運行ベース) + オンプレ kosoku-daily (打刻ベース) " +
          "の合流で GCP は 1 行も混ざらない",
      ),
    driver: z
      .string()
      .optional()
      .describe(
        "乗務員CD。**`get_restraint_summary` の `driver` (行を絞り込むフィルタ) とは挙動が違う** " +
          "— こちらは行を絞り込まない (rows は常に会社の全乗務員ぶんのまま)。指定すると、" +
          "driverCd が一致する行にだけ `invariants` (既に決まっている不変条件のチェック結果: " +
          "実働と表区分合計の差分 / 実働≤拘束 / 勤務の時間帯の重なりが無い (GCP kintai.shifts の保存値の比較)。" +
          "閾値を新しく決める異常検知 " +
          "(最低賃金額との比較・割増率の法定判定・前月比/他乗務員比較) はここに含まない) を追加する。" +
          "invariants は source=gcp のときだけ付く (current では driver を指定しても付かない)。" +
          "省略時は invariants を一切計算せず、どの行にも付かない (全乗務員ぶん (100名超) " +
          "計算すると応答が重くなるため)。該当する乗務員が居ない月は、どの行にも付かない",
      ),
  })
  .strict();

/**
 * relay の GCP 読み取りの口 (`/kintai-relay/{day-summaries,shift-overlaps}`) を
 * 1 か月ぶん読んで JSON にする。失敗は `GCP <口> (<月>): …` で名指しする。
 *
 * ★ callRelay へは寄せない — 月ごと・口ごとに Promise.all で回し、失敗の名指しに
 * 月と口が要る。定型の `relay: …` にすると、どの月が落ちたか消える。
 */
async function fetchGcpMonth(
  env: Env,
  kind: "day-summaries" | "shift-overlaps",
  month: string,
): Promise<unknown> {
  const relay = env.SCRAPER_RELAY;
  if (!relay) throw new Error("SCRAPER_RELAY binding が未設定です (source=gcp には relay が要ります)");
  const secret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!secret) throw new Error("INTERNAL_SHARED_SECRET が未設定です");
  const q = new URLSearchParams({ month });
  const res = await relay.fetch(`https://relay.internal/kintai-relay/${kind}?${q}`, {
    headers: { "X-Alc-Proxy-Secret": secret },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`GCP ${kind} (${month}): status ${res.status}: ${body.slice(0, 200)}`);
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error(`GCP ${kind} (${month}): parse failed: ${body.slice(0, 200)}`);
  }
}

/**
 * GCP `kintai.day_summaries` を月ぶん読む (`get_kintai_day_summaries` と同じ口)。
 * relay 側 `loadGcpDayTimes` (`dtako-scraper-relay-do.ts`) の MCP 版。
 *
 * 月を直列で取らない — この口は 1 か月で数十秒かかることがあり、当月+前月を
 * 直列にすると倍積む (relay 側が 2026-08-04 の本番実測で踏んだ)。
 */
async function loadGcpDayParts(
  env: Env,
  months: readonly string[],
): Promise<Map<string, Map<string, Map<string, GcpDayPart>>>> {
  const fetched = await Promise.all(
    months.map(async (month) => ({
      month,
      map: parseGcpDaySummaries(await fetchGcpMonth(env, "day-summaries", month)),
    })),
  );
  return new Map(fetched.map((f) => [f.month, f.map]));
}

/**
 * GCP の勤務の時間帯の重なり (`kintai.shifts` を上流が自己結合したもの) を 1 か月ぶん
 * 読む (Refs #1123)。検証の条件3 の材料。relay 側 `loadGcpDayTimes` が当月ぶんだけ
 * 同時に読むのと同じ。
 */
async function loadGcpShiftOverlaps(env: Env, month: string): Promise<Map<string, GcpShiftOverlap[]>> {
  return parseGcpShiftOverlaps(await fetchGcpMonth(env, "shift-overlaps", month));
}

export const getWageReportTool = {
  name: "get_wage_report",
  description:
    "指定した会社・年月の賃金計算結果を、拘束時間サマリと突き合わせた行の配列で返す " +
    "(拘束時間×賃金マスタから computeWageRow で再計算。給与明細実績との突合は含まない — " +
    "サーバー側に給与明細アーカイブが存在しないため)。" +
    "拘束時間の出どころは `source` で選べ、**省略時は画面と同じ gcp**。" +
    "source=gcp では日別行 (summary.days) を落とす (計算は days を使い切った後なので数字は変わらない)。" +
    "`driver` (乗務員CD) を指定すると、該当行にだけ不変条件チェック `invariants` を追加する " +
    "(実働と表区分合計の差分 / 実働≤拘束 / 勤務の時間帯の重なりが無い (GCP kintai.shifts の保存値の比較、" +
    "重なりがあれば最初の組の時間帯と組数を shiftOverlap に載せる)。" +
    "閾値を新しく決める異常検知は含まない)。invariants は source=gcp のときだけ付く。",
  inputSchema: getWageReportArgs,
  execute: async (env: Env, args) => {
    const source = args.source ?? DEFAULT_RESTRAINT_SOURCE;
    const parsed = parseYm(args.month);
    if (!parsed) throw new Error("month は YYYY-MM で指定してください");
    const { year, month } = parsed;

    const loadMaster = async <T>(
      name: "wage-master" | "min-wage" | "wage-config",
      normalize: (raw: unknown) => T,
      fallback: T,
    ): Promise<T> => {
      const raw = await getJson<unknown>(env.DTAKO_R2, wageMasterR2Paths(r2Prefix(env), args.company, name).latest);
      if (raw === null) return fallback;
      try {
        return normalize(raw);
      } catch {
        return fallback;
      }
    };

    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYm = `${prevYear}-${String(prevMonth).padStart(2, "0")}`;

    const [wageMaster, minWageMaster, config, current, prev, gcp] = await Promise.all([
      loadMaster<WageMaster>("wage-master", normalizeWageMaster, { drivers: {} }),
      loadMaster<MinWageMaster>("min-wage", normalizeMinWageMaster, { prefectures: {}, branchToPrefecture: {} }),
      loadMaster<WageConfig>("wage-config", normalizeWageConfig, normalizeWageConfig(null)),
      loadMonthSummaries(env, args.company, args.month),
      loadMonthSummaries(env, args.company, prevYm),
      // 素材読みとは独立 (月しか要らない) なので待たずに並列で走らせる
      source === "gcp"
        ? Promise.all([loadGcpDayParts(env, [args.month, prevYm]), loadGcpShiftOverlaps(env, args.month)])
        : Promise.resolve(null),
    ]);
    const gcpByMonth = gcp?.[0] ?? null;

    // 拘束時間を GCP 由来に差し替える。**当月と前月の両方**を差し替えること —
    // 片方だけだと月初の跨ぎ週 (週40h) で 2 つのソースの実働が混ざる
    // (relay 側 handleWageReport と同じ手順、Refs #675)。
    const overlay = (entry: RestraintDriverSummary, forYm: string) =>
      gcpByMonth
        ? overlayGcpDayTimes(entry, gcpPartsFor(gcpByMonth.get(forYm)!, entry.driverCd), forYm)
        : { summary: entry, missing: false };

    const prevDaysByDriver = new Map<string, RestraintSummaryDay[]>(
      prev.summaries.map((s) => [s.data.driverCd, overlay(s.data, prevYm).summary.days]),
    );

    const warnings: string[] = [];
    if (current.summaries.length > 0 && prev.summaries.length === 0) {
      warnings.push(
        `前月 (${prevYm}) の summary がアーカイブに無いため、月初の跨ぎ週の週40h計算は当月分のみで近似しています`,
      );
    }

    const rows = current.summaries.map((s) => {
      const { summary, missing } = overlay(s.data, args.month);
      const wage = computeWageRow(
        summary,
        year,
        month,
        wageMaster,
        minWageMaster,
        config,
        prevDaysByDriver.get(s.data.driverCd) ?? [],
        null,
        missing,
      );
      return {
        // source=gcp では日別行を本文に載せない (relay 側と同じ、Refs #675)。
        // 112 名ぶんの日別が応答の大半 (実測 1.1MB 超) を占めるのに、賃金計算は
        // days を使い切った後なので落としても数字は 1 円も変わらない。
        summary: gcpByMonth ? { ...summary, days: [] } : summary,
        fetched_at: s.fetched_at,
        last_verified_at: s.last_verified_at,
        // GCP 側にこの乗務員 × この月の行が無かった (= 欠測)。**0 分ではない**ので
        // missing を computeWageRow に渡せば、関数側が金額を出さない (null にする)。
        ...(gcpByMonth ? { restraint_missing: missing } : {}),
        wage,
        // driver は行を絞り込むフィルタではない (get_restraint_summary の driver とは
        // 挙動が違う、rows は常に全乗務員ぶんのまま) — 一致した行にだけ invariants を足す
        // mode switch。summary は truncate 前のもの (source=gcp でも days を保ったまま)
        // を渡すので、クランプ判定 (日別行を見る) は source に関わらず効く。
        // ★ relay の HTTP route (画面が叩く方、dtako-scraper-relay-do.ts の
        // handleWageReport) は同じ関数を (source=gcp の) **全行**に付ける。ここを driver 限定の
        // ままにするのは意図的 (Refs #1121-7) — 画面は全乗務員ぶんの差分列を
        // 一度に出すが、この MCP tool を全行にすると 112 名で応答が 1.1MB 超に
        // 膨らむ。呼び分けの理由は restraint-wage.ts の checkWageInvariants の
        // doc comment が正本。**source=gcp のときだけ** (現行ソースでは検証しない、Refs #1123)。
        // 条件3 の材料はその乗務員の勤務の重なりの組 (GCP 欠測は null = 判定不能、組が無ければ [])。
        ...(gcpByMonth && args.driver !== undefined && s.data.driverCd === args.driver
          ? {
              invariants: checkWageInvariants(
                summary,
                wage.minutes,
                config,
                missing ? null : (gcpPartsFor(gcp![1], s.data.driverCd) ?? []),
              ),
            }
          : {}),
      };
    });

    // どちらのソースで計算したかを必ず載せる — 応答だけ見て画面と突き合わせられるように
    return {
      month: args.month,
      restraint_source: source,
      rows,
      no_data_drivers: current.noDataDrivers,
      warnings,
    };
  },
} satisfies ToolEntry<typeof getWageReportArgs>;

// ===== get_restraint_summary ==================================================

const getRestraintSummaryArgs = z
  .object({
    ...monthArgsShape,
    driver: z.string().optional().describe("乗務員CD で絞り込む (省略時は全員)"),
  })
  .strict();

export const getRestraintSummaryTool = {
  name: "get_restraint_summary",
  description: "指定した会社・年月の拘束時間サマリ (乗務員別) をそのまま返す。driver 指定で1名に絞り込める。",
  inputSchema: getRestraintSummaryArgs,
  execute: async (env: Env, args) => {
    const { summaries, noDataDrivers } = await loadMonthSummaries(env, args.company, args.month);
    const rows = args.driver
      ? summaries.filter((s) => s.data.driverCd === args.driver)
      : summaries;
    return { month: args.month, rows, no_data_drivers: noDataDrivers };
  },
} satisfies ToolEntry<typeof getRestraintSummaryArgs>;

// ===== get_restraint_days ====================================================

const getRestraintDaysArgs = z
  .object({
    ...monthArgsShape,
    driver: z.string().regex(/^\d{1,10}$/).describe("乗務員CD (数字)"),
  })
  .strict();

/**
 * theearth の拘束時間管理表 (F-ERS2010) の **1 人ぶんの日別の行をそのまま** 返す (始業時刻・終業時刻・
 * 運転・荷役・休憩・拘束・休息・実働・摘要と、ヘッダと同順の生の列)。
 *
 * relay が取り込んだ CSV (`run_theearth_restraint_fetch` / 画面「拘束CSV取得」) を R2 から読み、relay と同じ
 * パーサ (`parseRestraintCsv`) で読む。**読むだけで theearth にもログインしない。** `get_restraint_summary` は
 * 日別の分だけを持ち始業・終業が無いので、勤怠 Worker の勤務と 1 本ずつ突き合わせるときはこちらを使う。
 */
export const getRestraintDaysTool = {
  name: "get_restraint_days",
  description:
    "theearth の拘束時間管理表 (F-ERS2010) の 1 人ぶんの日別の行をそのまま返す (始業時刻・終業時刻・運転・荷役・休憩・" +
    "拘束時間小計/合計・休息・実働・時間外・深夜・摘要、ヘッダと同順の生の列 columns)。" +
    "relay が取り込んだ CSV を R2 から読むだけで、theearth にはログインしない (取り込みは run_theearth_restraint_fetch)。" +
    "get_restraint_summary には始業・終業が無いので、勤務ごとに突き合わせるときはこちらを使う。",
  inputSchema: getRestraintDaysArgs,
  execute: async (env: Env, args: z.infer<typeof getRestraintDaysArgs>) => {
    const [year, month] = args.month.split("-").map(Number) as [number, number];
    const key = restraintR2Paths(r2Prefix(env), args.company, year, month, "all").csvLatest;
    const obj = await env.DTAKO_R2.get(key);
    if (!obj) {
      throw new Error(
        `R2 に拘束時間管理表 CSV がありません (${key})。run_theearth_restraint_fetch で取り込んでください`,
      );
    }
    const report = parseRestraintCsv(new TextDecoder("shift_jis").decode(await obj.arrayBuffer()));
    const block = report.drivers.find((d) => d.driverCd === args.driver);
    if (!block) {
      throw new Error(`拘束時間管理表 (${args.month}) に乗務員 ${args.driver} がいません`);
    }
    return {
      month: args.month,
      driver: block.driverCd,
      driver_name: block.driverName,
      branch_name: block.branchName,
      fetched_at: obj.customMetadata?.fetchedAt ?? null,
      header: block.header,
      days: block.days,
      totals: block.totals,
    };
  },
} satisfies ToolEntry<typeof getRestraintDaysArgs>;

// ===== get_kosoku_events ======================================================

const getKosokuEventsArgs = z
  .object({
    driver: z
      .string()
      .regex(/^\d{1,10}$/)
      .describe("乗務員CD (数字。上流が必須にしているため省略不可)"),
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("対象年月 (YYYY-MM)"),
  })
  .strict();

/** 上流 (rust-ichibanboshi) の応答本文をエラーメッセージに載せる長さ。
 *  原因が読める程度に切る (CF Access のログイン HTML 等が丸ごと来ることがある)。 */
const UPSTREAM_EXCERPT = 300;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 勤怠 Worker (`KINTAI` binding) を叩いて勤怠の読み (`/api/kintai/*`) の JSON を返す。
 *
 * **握り潰さない** — binding 未設定・接続不能・非 2xx・非 JSON をそれぞれ原因の分かる
 * メッセージにして throw する。
 */
function fetchIchibanJson(env: Env, pathWithQuery: string): Promise<unknown> {
  return fetchIchibanWorkerJson(env.KINTAI, KINTAI_WORKER, pathWithQuery);
}

/**
 * 上流への fetch を実行し、例外・非 2xx・非 JSON をそれぞれ原因の分かるメッセージにして
 * throw する (握り潰さない)。`label` は文言の主語 (「<label> へ接続できません」等)。
 */
async function readUpstreamJson(doFetch: () => Promise<Response>, label: string): Promise<unknown> {
  let res: Response;
  try {
    res = await doFetch();
  } catch (err) {
    // 握り潰さず原因を返す (Worker 側の障害・Service Binding 断)
    throw new Error(`${label} へ接続できません: ${describeError(err)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${label} が ${res.status} を返しました: ${text.slice(0, UPSTREAM_EXCERPT)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    // CF Access の認証画面 HTML が返るケース (Service Token 失効時に踏む)
    throw new Error(`${label} の応答が JSON ではありません: ${text.slice(0, UPSTREAM_EXCERPT)}`);
  }
}

type WorkerTarget = { binding: string; host: string; label: string };

/** 一番星 Worker。一番星 6 本 (health / employees / vehicles / sales/departments / sales・costs の
 *  vehicle-daily) を読む。 */
const ICHIBAN_WORKER: WorkerTarget = {
  binding: "ICHIBAN_DB",
  host: "ichibanboshi-ichiban",
  label: "一番星 Worker",
};

/** 勤怠 Worker。`fetchIchibanJson` の読み (`/api/kintai/*`) を binding があればこちらで読む。 */
const KINTAI_WORKER: WorkerTarget = {
  binding: "KINTAI",
  host: "ichibanboshi-kintai",
  label: "勤怠 Worker",
};

/**
 * rust-ichibanboshi の Worker を Service Binding で叩いて JSON を返す (一番星と勤怠で共用)。
 * CF Access ヘッダ・Authorization は付けない (Service Binding 専用 Worker で認可なし、
 * Refs ohishi-exp/rust-ichibanboshi#322)。host は binding では使われないダミー。
 */
async function fetchIchibanWorkerJson(
  binding: Env["ICHIBAN_DB"],
  target: WorkerTarget,
  pathWithQuery: string,
): Promise<unknown> {
  if (!binding || typeof binding.fetch !== "function") {
    throw new Error(`${target.label} の Service Binding (${target.binding}) が未設定です`);
  }
  return readUpstreamJson(
    () =>
      binding.fetch(
        new Request(`https://${target.host}${pathWithQuery}`, {
          method: "GET",
          headers: { Accept: "application/json" },
        }),
      ),
    target.label,
  );
}

export const getKosokuEventsTool = {
  name: "get_kosoku_events",
  description:
    "指定した乗務員・年月の、打刻 (タイムカード) と運行イベントの**生の時系列**を時刻順に返す " +
    "(拘束時間の打刻基準化 Phase 1、Refs #470)。集計しないので、同日2運行・打刻と運行のズレ・" +
    "細切れ休憩・休息の長さといったパターンを実データで数えるのに使う。" +
    "source は timecard (打刻) / dtako (運行の確定イベント) / dtako_events (デジタコ生イベント) の3種。" +
    "end_datetime は区間を持つ dtako_events 由来の行だけ非 null。" +
    "**注意: dtako_events の区間は入れ子** (運転の中に一般道/高速道などの道路種別が入る) なので、" +
    "区間長を素朴に合計すると二重計上になる。",
  inputSchema: getKosokuEventsArgs,
  execute: async (env: Env, args) => {
    if (!parseYm(args.month)) throw new Error("month は YYYY-MM で指定してください");
    const parsed = await fetchIchibanJson(
      env,
      `/api/kintai/events?month=${encodeURIComponent(args.month)}` +
        `&driver=${encodeURIComponent(args.driver)}`,
          );
    const rows = (parsed as { rows?: unknown }).rows;
    return { month: args.month, driver: args.driver, rows: Array.isArray(rows) ? rows : [] };
  },
} satisfies ToolEntry<typeof getKosokuEventsArgs>;

// ===== get_rest_diff =========================================================

const getRestDiffArgs = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("対象年月 (YYYY-MM)"),
    driver: z
      .string()
      .regex(/^\d{1,10}$/)
      .optional()
      .describe("乗務員CD (数字)。**省略すると全乗務員** — 1 回で対象が全部出る"),
  })
  .strict();

export const getRestDiffTool = {
  name: "get_rest_diff",
  description:
    "同じ運行について `time_card_dtako` 由来の休息と `dtako_events` 由来の休息を突き合わせ、" +
    "**ずれている運行を名指しで返す** (Refs ohishi-exp/rust-ichibanboshi#205 の 41)。" +
    "オンプレ (CakePHP) の `_setbyUnkoNo` は INSERT しかしないため、デジタコ側が休息を切り直しても " +
    "`time_card_dtako` は追従せず**古い行が残る**。残ると勤務の切れ目が増えて拘束・休憩が狂う。" +
    "ここに出た運行は旅費編集画面の「勤務時間再登録」(yhonda-ohishi/nginx#792) を押せば直る。" +
    "**driver は省略可** — 省略すると月ぶんの対象が全部出る。" +
    "items[] は {unko_no, driver_cds, run_date, dtako_rest_rows, dtako_events_rest_intervals, " +
    "dtako_only, dtako_events_only}。`dtako_only` が古い行の疑い、`dtako_events_only` が未反映の疑い。" +
    "items は max_items (500) で切られるが、`total` と乗務員別内訳 `by_driver` は**切る前の総数**。" +
    "**判定には一切入らない観測用**で、拘束の値そのものは変えない。",
  inputSchema: getRestDiffArgs,
  execute: async (env: Env, args) => {
    if (!parseYm(args.month)) throw new Error("month は YYYY-MM で指定してください");
    const driver = args.driver ? `&driver=${encodeURIComponent(args.driver)}` : "";
    return await fetchIchibanJson(
      env,
      `/api/kintai/rest-diff?month=${encodeURIComponent(args.month)}${driver}`,
    );
  },
} satisfies ToolEntry<typeof getRestDiffArgs>;

// ===== get_timecard_diff =====================================================

const getTimecardDiffArgs = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("対象年月 (YYYY-MM)"),
    driver: z
      .string()
      .regex(/^\d{1,10}$/)
      .optional()
      .describe("乗務員CD (数字)。省略すると全乗務員を突合する"),
    tolerance_minutes: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("拘束の許容誤差 (分)。既定 1 — 秒→分の丸め方の違いで 1 分ずれるため"),
    only_anomalies: z
      .boolean()
      .optional()
      .describe(
        "差分も異常も無い乗務員を落とし、各乗務員の days も該当日だけに絞る (既定 true)。" +
          "false にすると全乗務員×全暦日を返すので応答が大きくなる",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "mode=summary で返す乗務員の数 (既定 20)。**未説明 (unknown) の多い順**に絞る。" +
          "落とした行も totals には入るので、全体の数字は変わらない",
      ),
    mode: z
      .enum(["days", "summary"])
      .optional()
      .describe(
        "days (既定) = 日別を返す。summary = 日別を落として乗務員ごとに 1 行 " +
          "(status 別日数 / mismatch の diff 幅 / 月合計 / anomaly 件数) にし、" +
          "営業所名を添える。全乗務員を一括で見るときは summary から入る",
      ),
  })
  .strict();

/** `summary` モードで乗務員に添える所属。給与比較アーカイブ (R2) 由来。 */
interface DriverIdentity {
  driverName: string;
  branchName: string;
}

/**
 * 給与比較アーカイブから `乗務員CD → 氏名・営業所` を引く (Refs #501 A)。
 *
 * 突合の `name` は **nginx 側の氏名**なので、`ours-only` の乗務員 (nginx のタイムカード
 * 表に出ない人) は空になる。誰が落ちているのか読めないと分類できないので、こちら側の
 * アーカイブから補う。
 *
 * **アーカイブが無くても突合自体は返す** — 会社の解決も R2 の読み取りも失敗したら
 * 空の Map を返し、`branchName` は null になるだけにする。
 */
async function loadDriverIdentities(env: Env, ym: string): Promise<Map<string, DriverIdentity>> {
  const out = new Map<string, DriverIdentity>();
  try {
    const base = companiesListPrefix(r2Prefix(env));
    const prefixes = await listDelimitedPrefixes(env.DTAKO_R2, base);
    const companies = prefixes
      .map((p) => p.slice(base.length).replace(/\/$/, ""))
      .filter((c) => COMP_ID_PATTERN.test(c));
    for (const compId of companies) {
      const { summaries } = await loadMonthSummaries(env, compId, ym);
      for (const s of summaries) {
        const cd = Number(s.data.driverCd);
        if (!Number.isFinite(cd)) continue;
        // 乗務員CD の正規化は突合側 (`String(Number(...))`) に合わせる
        out.set(String(cd), {
          driverName: s.data.driverName,
          branchName: s.data.branchName,
        });
      }
    }
  } catch {
    return new Map();
  }
  return out;
}

/** `summary` モードの 1 行。突合の畳んだ行に、こちら側の氏名・営業所を足したもの。 */
type TimecardDiffSummaryRow = CompareSummaryRow & {
  /** こちら側 (拘束時間管理表) の氏名。アーカイブに無ければ null。 */
  oursName: string | null;
  /** 営業所名。アーカイブに無ければ null。 */
  branchName: string | null;
};

/** `summary` モードの既定の返却件数。全乗務員だと 8 万文字を超えて読み手に載らない。 */
const SUMMARY_DEFAULT_LIMIT = 20;

/**
 * 全乗務員ぶんの合計 (Refs #501)。**絞り込みの前に**数えるので、`limit` を変えても
 * ここは動かない。
 *
 * 今回の目標は差を全部検知することなので、見るべきは `unknown_days` — **既知の規則で
 * 説明が付かなかった日数**。ここが 0 になるまでが検知の仕事。
 */
function summaryTotals(rows: readonly TimecardDiffSummaryRow[]) {
  const causeDays: Record<string, number> = {};
  let unknownDays = 0;
  let unknownMinutes = 0;
  let anomalyCount = 0;
  for (const row of rows) {
    // `causeDays` は 0 件の原因を載せない = 生えている鍵の値は必ず数。
    // `Partial<Record<..>>` の型どおりに `?? 0` を書くと到達しない分岐が残る
    for (const [cause, days] of Object.entries(row.causeDays) as Array<[string, number]>) {
      causeDays[cause] = (causeDays[cause] ?? 0) + days;
    }
    unknownDays += row.unknownCount;
    unknownMinutes += row.unknownMinutes;
    anomalyCount += row.anomalyCount;
  }
  return {
    drivers: rows.length,
    cause_days: causeDays,
    unknown_days: unknownDays,
    unknown_minutes: unknownMinutes,
    anomaly_count: anomalyCount,
  };
}

/**
 * 未説明の多い順に並べる。同数なら残差の大きい順 (符号は問わない — 過大も過少も
 * 同じだけ調べる価値がある)。
 */
function byUnknownDesc(a: TimecardDiffSummaryRow, b: TimecardDiffSummaryRow): number {
  if (b.unknownCount !== a.unknownCount) return b.unknownCount - a.unknownCount;
  return Math.abs(b.unknownMinutes) - Math.abs(a.unknownMinutes);
}

/**
 * `ours-only` の日数を営業所ごとに数える (Refs #501 A)。
 *
 * `ours-only` = こちらに実績があるのに nginx のタイムカード表に居ない日。実測 2026-03
 * では 47 名 / 1083 日あり、その主因は**大阪営業所が社内タイムカードを打っていない**こと
 * だった (nginx の `createPdf` は打刻のある人しか PDF に載せない)。営業所で割ると
 * 「紙と比べられない群」と「本当にこちらの欠落」を分けられる。
 */
function oursOnlyByBranch(
  rows: readonly TimecardDiffSummaryRow[],
): Array<{ branchName: string | null; drivers: number; days: number }> {
  const acc = new Map<string, { branchName: string | null; drivers: number; days: number }>();
  for (const row of rows) {
    const days = row.statusDays["ours-only"];
    if (days === 0) continue;
    const key = row.branchName ?? "";
    const cur = acc.get(key) ?? { branchName: row.branchName, drivers: 0, days: 0 };
    cur.drivers += 1;
    cur.days += days;
    acc.set(key, cur);
  }
  return [...acc.values()].sort((a, b) => b.days - a.days);
}

/** 突合結果の 1 日が「見るべき日」か。 */
function isNotableDay(d: CompareResult["days"][number]): boolean {
  if (d.anomalies.length > 0) return true;
  return d.status !== "match" && d.status !== "within-tolerance" && d.status !== "both-empty";
}

export const getTimecardDiffTool = {
  name: "get_timecard_diff",
  description:
    "社内 CakePHP のタイムカード表 (PDF) の拘束と、こちらの打刻基準の拘束を**暦日ごとに突き合わせて**返す " +
    "(Refs #492)。driver 省略で全乗務員を一括チェックできる。" +
    "既定 (only_anomalies=true) では差分も異常も無い乗務員を落とし、各乗務員の days も該当日だけに絞る。" +
    "status は match / within-tolerance (許容誤差内) / mismatch / nginx-only / ours-only / both-empty。" +
    "**残業は比較しない** — nginx 側は旅費由来+手入力の加算補正、こちらは所定超で定義が別物のため。" +
    "anomalies は nginx 側のデータ異常で、負の拘束 (negative-kosoku / negative-kosoku-type、" +
    "yhonda-ohishi/nginx#783)・1 日 1440 分超・月次集計欄の負値を拾う。**差分と独立に出る** " +
    "(両者が一致していても nginx 側が負なら報告される)。" +
    "**全乗務員を見るときは mode=summary から入る** — 日別を落として 1 行にし、" +
    "`totals` (原因別日数・未説明日数) を添えたうえで**未説明の多い順に既定 20 名**だけ返す (limit で変更可)。" +
    "totals と ours_only_by_branch は絞り込む前の全乗務員で数えるので limit を変えても動かない。" +
    "こちら側の氏名・営業所と `ours_only_by_branch` (ours-only 日数の営業所別内訳) を添える。" +
    "そこで見当を付けてから driver 指定で日別に掘る。" +
    "**こちら側 (オンプレ kosoku-daily) の応答は driver 指定の有無で形が変わる** " +
    "(省略時 `{drivers:[...]}` / 指定時 `{driver, days:[...]}` で `drivers` が無い) — 両方読む。" +
    "`ours_unreadable` が true ならどちらの形にも当てはまらず読めなかったということで、" +
    "こちら側の 0 分は「本当に 0 分」ではない。**紙 (nginx) 側とは別の口**なのでそちらは無事だが、" +
    "差分も cause 別の実額 (unknown を含む) も当てにならないので、この結果で紙を疑わないこと。" +
    "get_kintai_diff の `onprem_unreadable` と同じ条件を、この tool の `ours` 語彙に揃えたもの " +
    "(ここは紙もオンプレなので `onprem_` ではどちら側か分からない)。",
  inputSchema: getTimecardDiffArgs,
  execute: async (env: Env, args) => {
    if (!parseYm(args.month)) throw new Error("month は YYYY-MM で指定してください");
    const onlyAnomalies = args.only_anomalies ?? true;
    const driver = args.driver ? String(Number(args.driver)) : null;

    // こちら側は前月も要る — 前月から跨いだ勤務が当月 1 日に落ちるため、
    // 取らないと月初が過少になる
    const prevYm = prevYmOf(args.month);
    // **突合は `view=compare` で取る** (Refs ohishi-exp/rust-ichibanboshi#157)。
    // 既定の応答は 1 日 19 キー・全乗務員で 1.73 MB あるが、突合が使うのは日付・拘束・
    // フェリー控除と暦日按分用の parts だけ。絞ると 256 KB (実測 6.8 分の 1) になる。
    // この経路は社内から Cloudflare Tunnel を通るので、サイズがそのまま応答時間になる
    const kosokuQuery = (ym: string) =>
      `/api/kintai/kosoku-daily?month=${encodeURIComponent(ym)}&view=compare`;
    const [pdfBody, curBody, prevBody] = await Promise.all([
      fetchIchibanJson(
        env,
        `/api/kintai/pdf-json?month=${encodeURIComponent(args.month)}` +
          (driver ? `&driver=${encodeURIComponent(driver)}` : ""),
      ),
      fetchIchibanJson(env, kosokuQuery(args.month)),
      fetchIchibanJson(env, kosokuQuery(prevYm)),
    ]);

    // 当月 + 前月を乗務員CD ごとに連結してから暦日按分する。relay の
    // `mergeKosokuShiftMaps` を使わないのは、あちらが「取得失敗 = null」を扱う
    // 都合で null を返しうる型になっており、ここでは起きない分岐が残るため
    const shifts = new Map<string, KosokuShift[]>();
    // **当月の応答の形が読めたか**だけを応答へ載せる (Refs #960)。読めていないと
    // shifts も日別マップ 6 本も空だが、空は「こちら側 0 分」と見分けが付かない
    const curParsed = parseKosokuDaily(curBody);
    for (const parsed of [curParsed, parseKosokuDaily(prevBody)]) {
      for (const [driverCd, driverShifts] of parsed.map) {
        shifts.set(driverCd, [...(shifts.get(driverCd) ?? []), ...driverShifts]);
      }
    }
    const oursByDriver = new Map<string, Map<string, { restraintMinutes: number }>>();
    // 月境界を跨ぐ勤務由来の分 — 紙は月内の打刻だけで対を組むため月を跨ぐ勤務が
    // どちらの月にも載らない。cause "month-boundary" の説明に使う (Refs #501)
    const crossMonthByDriver = new Map<string, Map<string, number>>();
    for (const [driverCd, driverShifts] of shifts) {
      oursByDriver.set(driverCd, kosokuPartsByDate(driverShifts, args.month));
      crossMonthByDriver.set(driverCd, crossMonthMinutesByDate(driverShifts, args.month));
    }
    // 紙の再現値との差 (cause "rounding" の実額) — 当月の応答からだけ読む
    // (Refs ohishi-exp/rust-ichibanboshi#179)
    const paperDriftByDriver = parsePaperDriftByDriver(curBody).map;
    // 紙だけが数える勤務外の分 (cause "paper-outside" の実額、Refs #546 / rust#182)
    const paperOutsideByDriver = parsePaperOutsideByDriver(curBody).map;
    // こちらだけが数える時間 (cause "ours-outside" の実額、鏡像)
    const oursOutsideByDriver = parseOursOutsideByDriver(curBody).map;
    // 紙が引く 運行開始 → 始業 (cause "minus-unko" の実額、Refs #546 / rust#182)
    const minusUnkoByDriver = parseMinusUnkoByDriver(curBody).map;
    // 深夜を跨ぐ継ぎ目の暦日配分の差 (cause "gap-midnight" の実額、Refs #546)
    const gapMidnightByDriver = parseGapMidnightByDriver(curBody).map;
    // フェリー控除の日別マップ (rust#181) — 勤務に貼れない日があるのでマップ優先
    const ferryMinusByDriver = parseFerryMinusByDriver(curBody).map;
    // ★ 読めなかったときだけ本文が入る (Refs #960)。get_kintai_diff の `note` と同じ
    // 扱い — tool 説明を読み直さなくても、応答そのものから「0 分は 0 分ではない」と
    // 分かるようにする。**「取れなかった」ではなく「形が読めなかった」**なので、
    // 取り込み直しでは直らない (直すのは上流の応答の形)
    const oursUnreadableNote = curParsed.unreadable
      ? "**ours_unreadable: true — こちら側 (オンプレ kosoku-daily) の応答の形が読めなかった** " +
        "(drivers 配列も driver 指定形の days 配列も無かった)。こちら側は全乗務員・全日が " +
        "0 分になり、紙 (nginx) の値がまるごと差として出る。差分も cause 別の実額 " +
        "(unknown を含む) も当てにならないので、この結果で紙を疑わないこと。" +
        "取り込み直しでは直らない — 上流の応答の形が変わっている。"
      : "";
    // nginx はエラーも HTTP 200 + `{error}` で返す (nginx#784)。素通しすると
    // 「差なし」に見えるので必ず表に出す
    const upstreamError = pdfJsonError(pdfBody);
    if (upstreamError) throw new Error(`タイムカードPDF API: ${upstreamError}`);
    const nginxByDriver = parsePdfJson(pdfBody, args.month);

    let results: CompareResult[];
    if (driver) {
      results = [
        compareTimecardMonth({
          month: args.month,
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
          toleranceMinutes: args.tolerance_minutes,
        }),
      ];
    } else {
      results = compareTimecardMonthAll({
        month: args.month,
        nginxByDriver,
        oursByDriver,
        crossMonthByDriver,
        paperOutsideByDriver,
        oursOutsideByDriver,
        minusUnkoByDriver,
        gapMidnightByDriver,
        paperDriftByDriver,
        ferryMinusByDriver,
        toleranceMinutes: args.tolerance_minutes,
        onlyAnomalies,
      });
    }
    // 日別を落として 1 行にする。only_anomalies=true でも 129 名で 54 万文字返り、
    // 読み手の context に載らなかった (Refs #501 F)
    if (args.mode === "summary") {
      const identities = await loadDriverIdentities(env, args.month);
      const rows: TimecardDiffSummaryRow[] = summarizeCompareResults(results).map((row) => {
        const id = identities.get(row.driverCd);
        return {
          ...row,
          oursName: id?.driverName ?? null,
          branchName: id?.branchName ?? null,
        };
      });
      // 合計と営業所別は**絞り込む前**の全行で数える — limit は読む量を減らす
      // だけで、全体像を変えてはいけない
      const totals = summaryTotals(rows);
      const branches = oursOnlyByBranch(rows);
      const limit = args.limit ?? SUMMARY_DEFAULT_LIMIT;
      const shown = [...rows].sort(byUnknownDesc).slice(0, limit);
      return {
        month: args.month,
        driver,
        onlyAnomalies,
        mode: "summary" as const,
        drivers: rows.length,
        ours_unreadable: curParsed.unreadable,
        note: oursUnreadableNote,
        totals,
        ours_only_by_branch: branches,
        /** 未説明の多い順。`limit` で切った残りの件数。 */
        omitted: rows.length - shown.length,
        results: shown,
      };
    }

    // 全暦日を返すと 130 名 × 31 日で読み手の context を食い潰す。既定では
    // 「見るべき日」だけに絞る (件数は mismatchCount / anomalies に残る)
    const trimmed = onlyAnomalies
      ? results.map((r) => ({ ...r, days: r.days.filter(isNotableDay) }))
      : results;

    return {
      month: args.month,
      driver,
      onlyAnomalies,
      mode: "days" as const,
      drivers: trimmed.length,
      ours_unreadable: curParsed.unreadable,
      note: oursUnreadableNote,
      results: trimmed,
    };
  },
} satisfies ToolEntry<typeof getTimecardDiffArgs>;

/** server.ts が McpServer に登録する全 tool。inputSchema が異なるため
 *  `ToolEntry<z.ZodTypeAny>` に揃えて束ねる (cf-access-mcp と同じパターン)。 */

// ── relay を叩く共通部分 (callRelay) ──────────────────────────────────────────

/** `callRelay` の任意引数。**既定値は持たせない** (末端の `??` が `undefined` を受ける)。 */
type CallRelayOptions = {
  /** 省略すると POST (`body` を JSON で送る)。`"GET"` を渡すと本文を送らない。 */
  method?: "GET";
  /** 失敗本文を切る長さ。省略すると 200。 */
  maxChars?: number;
};

/**
 * relay を叩いて 2xx の Response を返す (binding 確認 → secret 解決 → fetch → 非 2xx は本文つきで throw)。
 * `X-Alc-Proxy-Secret` はここで足す。JSON を読む口は {@link callRelay}、PDF (バイト列) は
 * `get_min_wage_annual_report` がこれを直接使う。
 */
async function fetchRelay(
  env: Env,
  path: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  maxChars: number,
): Promise<Response> {
  const relay = env.SCRAPER_RELAY;
  if (!relay) throw new Error("SCRAPER_RELAY binding が未設定です");
  const secret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
  if (!secret) throw new Error("INTERNAL_SHARED_SECRET が未設定です");
  const res = await relay.fetch(`https://relay.internal${path}`, {
    ...init,
    headers: { ...init.headers, "X-Alc-Proxy-Secret": secret },
  });
  if (!res.ok) throw new Error(`relay: status ${res.status}: ${(await res.text()).slice(0, maxChars)}`);
  return res;
}

/**
 * relay (SCRAPER_RELAY service binding) を叩く共通部分 (Refs #1052 / #1102)。
 *
 * binding 確認 → secret 解決 → fetch → 非 2xx は本文つきで throw → JSON.parse か throw、
 * までを 1 本に畳む。この 11〜13 行が 14 箇所に複製されていたのを #1102 で寄せた。
 *
 * **認可判断には一切触らない。** どの scope を要求するかは tool オブジェクト側の
 * `requiresScope` が持っているので、fetch 本体をここへ通しても write / read の区別は
 * 1 ミリも動かない — **だから write tool も寄せてある。**
 *
 * #1052 には「既存 tool 側をこのヘルパへ寄せる書き換えは**しない**」と書いてあったが、
 * あれは「2 tool を足す PR で範囲外の tool の認可段に手を出さない」という**その PR の
 * scope の線引き**であって、恒久的な安全不変条件ではなかった。#1102 で取り消した。
 * 併せて、read-only を強制する要素が 1 つも無い (ただ叩くだけ) 名前の嘘を消すため
 * `callRelayReadOnly` から改名した。
 */
async function callRelay(
  env: Env,
  path: string,
  body?: unknown,
  opts?: CallRelayOptions,
): Promise<unknown> {
  // ★ **既定は 200 のまま**。2000 (RELAY_ERROR_MAX_CHARS) が要るのは
  // run_driver_master_sync / run_vehicle_state_sync の 2 site だけで、**全体を広げない** —
  // 広げると残り 15 site の挙動が黙って変わる。
  const maxChars = opts?.maxChars ?? 200;
  const res = await fetchRelay(
    env,
    path,
    opts?.method === "GET"
      ? { method: "GET", headers: {} }
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    maxChars,
  );
  const responseBody = await res.text();
  try {
    return JSON.parse(responseBody) as unknown;
  } catch {
    throw new Error(`relay: parse failed: ${responseBody.slice(0, maxChars)}`);
  }
}

// ── run_kintai_relay ──────────────────────────────────────────────────────────

const runKintaiRelayArgs = z.object({
  month: z
    .string()
    .optional()
    .describe("窓の最後の月 (YYYY-MM)。省略すると JST の当月"),
  month_count: z
    .number()
    .int()
    .optional()
    .describe("窓の月数 (既定 2 = 当月 + 前月、上限 12)"),
  apply: z
    .boolean()
    .optional()
    .describe("**true で初めて GCP に書く**。省略時は変わる件数を数えるだけ"),
});

/**
 * 打刻をオンプレ → GCP へ**窓ぶんまるごと**運ぶ (Refs ohishi-exp/rust-ichibanboshi#205 の 04b)。
 *
 * **運ぶロジックはここに無い。** relay の `POST /kintai-relay/run` を service binding
 * 越しに叩くだけで、署名の突き合わせは受け側 (`kintai_push::plan_window`)、tenant の
 * 解決は relay 側 (KV `dtako_accounts`)。ここは MCP の認証付き入口を出すだけ —
 * 人間に `INTERNAL_SHARED_SECRET` を手渡さずに起動できるようにするのが目的。
 */
export const runKintaiRelayTool = {
  name: "run_kintai_relay",
  description:
    "社内 MariaDB の打刻を GCP 側 (Supabase kintai.*) へ運ぶ " +
    "(Refs ohishi-exp/rust-ichibanboshi#205 の 04b)。" +
    "**apply を付けない限り 1 行も書かない** — 変わる件数だけ返る (既定)。" +
    "窓 (既定 = 当月 + 前月) をまるごと 1 回で運ぶので、**呼び直しは要らない**。" +
    "毎回まるごと送り直すのは 始業/終業 が後から直るため。" +
    "書き込みは受け側の日単位署名が守るので、変わった日しか書かれない — " +
    "daysWritten が 0 なら「変わっていない」であって「動かなかった」ではない。" +
    "misplaced が 0 でなければ運び方が壊れている。" +
    "unknownStates が空でなければ上流に DDL の CHECK に無い state が来ている。" +
    "timings に各レグの所要時間 (ms) が入る (onprem*Ms との差が Tunnel の往復ぶん)。",
  inputSchema: runKintaiRelayArgs,
  // **write tool。** 打刻を本番 Supabase に書きうるので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runKintaiRelayArgs>) => {
    if (args.month !== undefined && !parseYm(args.month)) {
      throw new Error("month は YYYY-MM で指定してください");
    }
    return await callRelay(env, "/kintai-relay/run", {
      month: args.month,
      month_count: args.month_count,
      apply: args.apply === true,
    });
  },
};

// ── run_dtako_scrape / get_dtako_scrape_status ────────────────────────────────

const runDtakoScrapeArgs = z
  .object({
    dates: z
      .array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
      .min(1)
      .describe(
        "取り直す**読取日**の配列 (YYYY-MM-DD)。**必須** — 既定値は無い。" +
          "get_reading_dates (rust-ichibanboshi の /api/kintai/reading-dates) の " +
          "by_reading_date のキーをそのまま渡す。**勤務日ではなく読取日**",
      ),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
  })
  .strict();

/**
 * 読取日を名指しでスクレイプし直す (Refs ohishi-exp/rust-ichibanboshi#205 の 42)。
 *
 * **配るロジックはここに無い。** relay の `POST /kintai-relay/scrape` を service
 * binding 越しに叩くだけ (`run_kintai_relay` と同じ形)。
 */
export const runDtakoScrapeTool = {
  name: "run_dtako_scrape",
  description:
    "**【書き込み】指定した読取日のデジタコデータを取り直す** " +
    "(Refs ohishi-exp/rust-ichibanboshi#205 の 42)。" +
    "イベント分類 (休憩⇄運転) を後から編集すると alc の R2 の CSV が古いままになり、" +
    "拘束・休憩の値がオンプレとずれる。該当の読取日を取り直せば直る。" +
    "**dates は必須で既定値は無い** — 取り込みは has_kudgivt を一旦 FALSE に戻すので、" +
    "要らない日を巻き込むと運行が読み取り側から消える。" +
    "**勤務日ではなく読取日**を渡すこと (長距離は運行終了の数日後に読取日が付く。実測 +11 日)。" +
    "1 回の上限は 10 日で、**超えたぶんは truncated_dates に返る** (黙って切らない)。" +
    "★**応答は「受理した」までで、結果はまだ出ていない。** スクレイプは非同期に走るので、" +
    "終わったかどうかは get_dtako_scrape_status で別に確認すること。",
  inputSchema: runDtakoScrapeArgs,
  // **write tool。** 本番の R2 / DB を書き換えうるので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runDtakoScrapeArgs>) => {
    return await callRelay(env, "/kintai-relay/scrape", { dates: args.dates, comp_id: args.comp_id });
  },
};

const getDtakoScrapeStatusArgs = z
  .object({
    limit: z.number().int().min(1).max(200).optional().describe("引く履歴の件数 (既定 50)"),
    date_from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe(
        "unsplit_total を数える期間の始まり (YYYY-MM-DD)。" +
          "**date_to と両方渡さないと unsplit_total は null (見ていない) になる**",
      ),
    date_to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("同・終わり (YYYY-MM-DD)。期間の上限は alc 側で 40 日"),
  })
  .strict();

export const getDtakoScrapeStatusTool = {
  name: "get_dtako_scrape_status",
  description:
    "run_dtako_scrape で起動した取り直しの**結果**を返す " +
    "(Refs ohishi-exp/rust-ichibanboshi#205 の 42)。読むだけ。" +
    "history は {target_date, comp_id, status, message} の配列で、" +
    "status が split_failed の行は CSV 分割が落ちた回。" +
    "★**split_failed が 0 でも has_kudgivt = FALSE が残ることがある** " +
    "(alc の update_has_kudgivt が当たらなくても Ok(0) を返すため) — " +
    "**必要条件であって十分条件ではない**。" +
    "**date_from / date_to を渡すと unsplit_total (未 split の運行数) を直接数える** — " +
    "これが 0 なら取り込みは完了している。" +
    "**unsplit_total が null なのは「残っていない」ではなく「見ていない」** " +
    "(date_from / date_to を渡していないか、alc から引けなかった。後者は unsplit_error に出る)。" +
    // ── 履歴に「載っていない」の読み方 (Refs #958) ──────────────────────────
    "★**history に載っていないことを「実行されていない」の根拠にしない。** " +
    "画面 (WS) 経由の手動スクレイプに加えて、#946 以降は日次 cron / run_dtako_scrape の" +
    "無人実行もここに載るようになったが、履歴の書き込みは best-effort で " +
    "(落ちても取り込み本体は成功のまま進む)、#946 より前の無人実行はそもそも載っていない。" +
    "**無人実行が走ったかどうかは get_dtako_scrape_progress (DO 自身の状態) で見ること。** " +
    "こちらには fold (取り込み後の畳み直し) の情報も一切載らない — " +
    "fold_* は get_dtako_scrape_progress 側だけが持つ。",
  inputSchema: getDtakoScrapeStatusArgs,
  execute: async (env: Env, args: z.infer<typeof getDtakoScrapeStatusArgs>) => {
    const p = new URLSearchParams();
    if (args.limit !== undefined) p.set("limit", String(args.limit));
    if (args.date_from !== undefined) p.set("date_from", args.date_from);
    if (args.date_to !== undefined) p.set("date_to", args.date_to);
    const q = p.size === 0 ? "" : `?${p.toString()}`;
    return await callRelay(env, `/kintai-relay/scrape-history${q}`, undefined, { method: "GET" });
  },
};

const getDtakoScrapeProgressArgs = z
  .object({
    comp_id: z
      .string()
      .optional()
      .describe(
        "会社を絞る (省略すると dtako_accounts に載っている全社ぶんを comps 配列で返す)",
      ),
  })
  .strict();

export const getDtakoScrapeProgressTool = {
  name: "get_dtako_scrape_progress",
  description:
    "**run_dtako_scrape で起動した `/cron/dtako` job が「まだ走っている / 終わった / " +
    "落ちた」かを DO の scrapeQueue から直接見る** (Refs ohishi-exp/rust-ichibanboshi#205 の 43)。" +
    "読むだけ。**get_dtako_scrape_status とは別物** — あちらは alc 側の履歴で、" +
    "画面 (WS) 経由の手動スクレイプはあちらにしか載らない (こちらには 1 件も載らない)。" +
    "**逆に、無人実行が「あちらに載らない」のは #946 より前の話** — " +
    "#946 以降は日次 cron / run_dtako_scrape の結果も alc 履歴に書くようになった。" +
    "ただしその書き込みは best-effort (落ちても取り込み本体は成功のまま進む) なので、" +
    "**あちらに無いことを「実行されていない」の根拠にしない**。" +
    "こちらは DO 自身が持つ状態なので、無人実行でも見える。" +
    "**DO は comp_id ごとの instance。** comp_id を省略すると dtako_accounts の" +
    "全社ぶんを `comps` 配列で返す (会社ごとに comp_id 付き) — 1 社しか見えていないのに" +
    "全部見たと錯覚しないよう、常にどの社のものかが分かる形になっている。" +
    "各 job の state は pending/running/done/failed の 4 つ。" +
    "**failed には error が付く。黙って消えない。** " +
    "done でも split_failed が null でない数を持つことがある — " +
    "0 より大きければ取り込みは成功したが CSV 分割が落ちた回 " +
    "(get_dtako_scrape_status の split_failed と同じ注意: 必要条件であって十分条件ではない)。" +
    "**進捗は上限 200 件で古い方から捨てる** (応答の max_records で分かる)。" +
    // ── fold_* の意味 (Refs #958) ──────────────────────────────────────────
    "各 job には、取り込みの後に走る勤怠の畳み直し (fold) の記録が fold_* として載る。" +
    "**fold_* は state を一切動かさない** — fold_state: failed でも state は取り込みが" +
    "決めた値のままで、逆に state: done を見て fold まで成功したと読んではいけない " +
    "(fold の内訳は応答の fold_counts を見る。pending/running/done/failed の 4 件数は" +
    "取り込みのもので、fold の成否を 1 件も含まない)。" +
    "**fold_state の 9 値**: running (走行中。**これだけが非終端**) / done (畳み切った) / " +
    "capped (ページ上限で打ち切った。**失敗ではないが完了でもない** — 畳み残しがあり、" +
    "続きは次回の fold に委ねている。打ち切った回は月ゲートを封じない) / " +
    "stale (running のまま閾値を超えたので終端に倒した。**fold が失敗したと確認できたわけではない** — " +
    "DO の再起動 (deploy / evict) 等で終端の記録が書かれず取り残されただけのことがある。" +
    "倒した理由と経過時間は fold_error に書いてある) / failed (fold 自体が落ちた。理由は fold_error) / " +
    "skipped_no_upload・skipped_split_failed・skipped_out_of_scope " +
    "(**意図して回さなかった。失敗ではない**) / " +
    "not_configured (**設定の穴**。skipped_* と混ぜない — あちらは意図して回さなかった状態で、" +
    "こちらは設定を直せば回る)。" +
    "**なぜ回さなかったかは fold_skip_reason が名指しする** (skipped_* / not_configured のとき)。" +
    "fold_months は畳んだ対象月、fold_started_at は fold_state: running を書いた時刻、" +
    "fold_pages / fold_drivers_written は **fold の終端 1 か所でしか書かない全月の合計**。" +
    "fold_running_for_ms / fold_stale は running のレコードにだけ応答で添える算出値で" +
    "保存値ではない (fold_stale: true は「疑え」であって「失敗した」ではない)。" +
    "★**fold_* には別の試行の値が残り得る。** 進捗レコードは部分 spread で重ねるので、" +
    "patch に含まれないフィールドは前回の試行の値のまま残る。" +
    "fold_pages / fold_drivers_written は fold の終端でしか書かないので、" +
    "**running の間に見えている数字は今回の途中経過ではなく前回の試行の終端値** " +
    "(#945 がこれを今回の途中経過と読んで誤診した)。fold_error も同じで、" +
    "前回 failed → 今回 running にすると古いエラーが残る。" +
    "**#944 以降は running の入口で前回の残骸を捨てるようになったが、" +
    "それ以前に書かれた記録には残ったままなので、古い記録を読むときは必ず疑うこと。** " +
    // ── done + pre_upload + error が混ざる (Refs #959) ─────────────────────
    "★**state: \"done\" なのに phase: \"pre_upload\" と error を抱えた記録が混ざる。** " +
    "phase は破壊的操作 (取り込み) の前か後かを表す pre_upload / post_upload で、" +
    "state: running の間だけ意味を持つ。取り込み経路はアップロードを発火する直前に " +
    "post_upload へ倒してからでないと done を書かないので、" +
    "**done + pre_upload の組は取り込み経路では作れない**。" +
    "これは **#942 以前に書かれた記録**で、当時は画面 (WS) 経路の fold が既存レコードに " +
    "state: \"done\" を重ねており、前の試行の phase / error を残したまま done に化けた。" +
    "**#942 は新規発生を止めただけで、既に書かれた記録はそのまま残っている** " +
    "(2026-08-26 時点で複数の読取日に現存)。" +
    "⇒ **state と error が矛盾しているので、どちらが真かは記録からは決まらない** — " +
    "error と phase: pre_upload からは「アップロード前に落ちた」と読めるが、state: done と食い違う。" +
    "**この形を見たら記録だけで取り込みの成否を判定せず、alc 側 " +
    "(get_dtako_scrape_status の unsplit_total 等) で確かめること。**" +
    // ── ETC カード追加登録の確認段 (Refs #1287) ─────────────────────────
    "**etc_confirm_* は取り込みの後に走る ETC カード追加登録の「走行日の確認」の結果** " +
    "(state は動かさない)。etc_confirm_state は confirmed (確認まで通った。行が 0 件でも) / " +
    "failed (確認段が落ちた。理由は etc_confirm_detail) / no_kudgsir (zip に料金所 CSV が無い) / " +
    "skipped (staging・preview など機能を止めている環境。理由は etc_confirm_detail)。" +
    "confirmed のときだけ etc_confirm_counts (found = 走行日を書いた / kept = 既に新しい走行日 / " +
    "none = 走行なし / multiple = 車両が複数一致で失敗にした) と etc_confirm_non_etc_rows " +
    "(ETC利用 が 1 でなく数えなかった料金所の行) が載る。" +
    "**etc_confirm_* が無い記録は、確認段がまだ記録を書かなかった版で取り込んだ回か、取り込みが失敗した回** " +
    "(「確認が落ちた」ではない)。failed をやり直すのは run_etc_run_confirm。",
  inputSchema: getDtakoScrapeProgressArgs,
  execute: async (env: Env, args: z.infer<typeof getDtakoScrapeProgressArgs>) => {
    const q = args.comp_id ? `?comp_id=${encodeURIComponent(args.comp_id)}` : "";
    return await callRelay(env, `/kintai-relay/scrape-progress${q}`, undefined, { method: "GET" });
  },
};

// ── get_operation_zip ────────────────────────────────────────────────────────

const getOperationZipItemArgs = z
  .object({
    ope_no_22: z
      .string()
      .regex(OPE_NO_RE)
      .describe(
        "運行No。**theearth 側の 22 桁**。オンプレの unko_no は 23 桁 — " +
          "呼び出し元が末尾 1 桁を落として渡すこと。",
      ),
    start_ope: z
      .string()
      .regex(START_OPE_RE)
      .describe('出庫日時。"YYYY/MM/DD H:mm:ss" (時は0埋めしない、例 "2026/07/07 7:53:30")'),
    recalculate: z
      .boolean()
      .optional()
      .describe(
        "true にすると relay が読む前に theearth の作業時間を再集計する (書き込み)。既定 false。",
      ),
  })
  .strict();

const getOperationZipArgs = z
  .object({
    ope_no_22: z
      .string()
      .regex(OPE_NO_RE)
      .optional()
      .describe(
        "運行No。**theearth 側の 22 桁**。オンプレの unko_no は 23 桁 — " +
          "呼び出し元が末尾 1 桁を落として渡すこと (この tool は 22 桁しか受け付けない)。" +
          "rust-ichibanboshi の day-events (#273) が返す zip_request.ope_no がそのまま渡せる。" +
          "**`items` を渡す場合は省略する** (単体形式専用のフィールド)。",
      ),
    start_ope: z
      .string()
      .regex(START_OPE_RE)
      .optional()
      .describe(
        '出庫日時。"YYYY/MM/DD H:mm:ss" (時は0埋めしない、例 "2026/07/07 7:53:30")。' +
          "**`items` を渡す場合は省略する**。",
      ),
    recalculate: z
      .boolean()
      .optional()
      .describe(
        "**既定 false — 読むだけで theearth 側は一切書き換えない。** " +
          "true にすると relay が読む前に theearth の作業時間を再集計する (書き込み操作)。" +
          "**単体形式のときだけ有効** — `items` を渡す場合は items[].recalculate を使う。",
      ),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
    items: z
      .array(getOperationZipItemArgs)
      .min(1)
      .max(CRON_BATCH_MAX_ITEMS)
      .optional()
      .describe(
        `複数運行をまとめて 1 回の呼び出しで処理する場合の配列 (**上限 ${CRON_BATCH_MAX_ITEMS} 件、` +
          "超過は relay が 400 で拒否する — 切り詰めない)。指定すると単体形式の " +
          "ope_no_22/start_ope/recalculate は無視され、items の各要素がそれぞれ処理される。" +
          "**★ items 形式の応答には zip_base64 が含まれない** (`bytes`/`entries`/`omitted` の" +
          "メタ情報のみ) — 20件分の base64 で応答が膨れるのを避けるため。中身のバイト列が" +
          "要る運行は、その運行だけ単体形式 (items を使わない呼び出し) で個別に取り直すこと。" +
          "応答には results[]/success_count/failure_count/truncated/remaining/theearth_logins " +
          "が載る。theearth セッション切れ (truncated: true) の場合、remaining 件は未着手なので " +
          "残りを別の呼び出しで処理すること。",
      ),
  })
  .strict()
  .refine((v) => (v.items && v.items.length > 0) || (v.ope_no_22 && v.start_ope), {
    message: "ope_no_22 と start_ope の組、または items のどちらかが必要です",
  });

/**
 * 運行 1 件ぶん (または `items` で複数件まとめて) の csvdata.zip を取る (Refs
 * ohishi-exp/rust-ichibanboshi#274, #205 の 59、複数件対応は Refs #633)。
 *
 * **read-only。** relay の `POST /kintai-relay/operation-zip` を叩くだけ —
 * relay 側が `DTAKO_ACCOUNTS` で自前ログインして theearth から zip を取る
 * (ブラウザセッションに依存しない)。取り込み (`autoload` への POST) はしない、
 * 1 段目だけの tool。
 *
 * **単体形式 (`ope_no_22`/`start_ope`) は `items` 追加前と body/挙動を変えていない**
 * — `items` が無ければ従来どおりの1件形式のまま relay へ送る (Refs #633-24)。
 */
export const getOperationZipTool = {
  name: "get_operation_zip",
  description:
    "運行 1 件ぶんの csvdata.zip を取る (Refs ohishi-exp/rust-ichibanboshi#274, #205 の 59)。" +
    "**読むだけ — 取り込み (nginx への autoload POST) はしない。** " +
    "relay が `DTAKO_ACCOUNTS` で自前ログインして theearth から取得する " +
    "(ブラウザのセッションには依存しない、無人で呼べる)。" +
    "**zip_base64 は上限 (既定 1MB、応答の limit_bytes) を超えると null** になり、" +
    "代わりに `omitted: true` が立つ (壊れた zip を黙って返さない)。" +
    "単一運行の実測は 8.7KB — 超えるなら ope_no_22/start_ope の指定間違いを疑うこと。" +
    "`entries` に zip 内の CSV 名 (KUDGFUL/KUDGIVT/KUDGURI/SokudoData 等) が入るので、" +
    "取り込み側が探すファイルが揃っているかを事前に確認できる。" +
    "**既定は読むだけ (theearth 側は書き換えない)。** `recalculate: true` を渡すと、読む前に " +
    "relay が theearth の作業時間を再集計する (書き込み操作、既定 false のまま変えない)。" +
    `**複数運行をまとめる場合は \`items\` (最大 ${CRON_BATCH_MAX_ITEMS} 件、超過は relay が400) を使う。` +
    "★ items 形式では zip_base64 は返らない (bytes/entries/omitted のみ) — 中身が要る運行は" +
    "単体形式で個別に取り直すこと。応答に results[]/success_count/failure_count/truncated/" +
    "remaining/theearth_logins が載る。",
  inputSchema: getOperationZipArgs,
  execute: async (env: Env, args: z.infer<typeof getOperationZipArgs>) => {
    const body = args.items
      ? {
          comp_id: args.comp_id,
          items: args.items.map((item) => ({
            ope_no: item.ope_no_22,
            start_ope: item.start_ope,
            recalculate: item.recalculate === true,
          })),
        }
      : { ope_no: args.ope_no_22, start_ope: args.start_ope, recalculate: args.recalculate, comp_id: args.comp_id };
    return await callRelay(env, "/kintai-relay/operation-zip", body);
  },
};

// ── list_scrape_errors / get_scrape_error ────────────────────────────────────

/** `scrapeJobKey` (読取日) の形。単日か期間 (`YYYY-MM-DD..YYYY-MM-DD`)。 */
const SCRAPE_JOB_KEY_RE = /^\d{4}-\d{2}-\d{2}(?:\.\.\d{4}-\d{2}-\d{2})?$/;

/**
 * `list_scrape_errors` の `comp_id` の説明。
 *
 * **★ 省略が本物の罠なので、強い言い方で書く (親判断 2026-08-29)。** 本番の
 * `KINTAI_COMP_ID` は 1 社だけを指すので、**調べたい会社と違っても「別の会社の件数」が
 * それらしい答えとして返る** — 実測では省略時 9 件 / 明示時 14 件と、どちらも
 * 「原本がちゃんとある」ようにしか見えなかった (#1052)。**「一致するとは限らない」だけだと
 * 読み手は「違ったら分かるだろう」と思ってしまう**ので、**気づけない**ことまで書く。
 */
const COMP_ID_LIST_DESCRIPTION =
  "会社。省略すると relay の既定 (`KINTAI_COMP_ID`。本番では 1 社だけ) を読む。" +
  "**調べたい会社と一致するとは限らず、しかも別の会社の件数が「それらしい答え」として" +
  "返るので、取り違えても気づけない。原則として明示すること。** " +
  "応答の `prefix` にどの会社を読んだかが出る。";

/**
 * `get_scrape_error` の `comp_id` の説明。
 *
 * **★ list 側と同じ警告を貼らない。** こちらの `comp_id` は **DO instance を選ぶだけ**で、
 * 何を読むかは `key` が決める (`handleCronDtakoScrapeErrorObject` は bucket も prefix も
 * env から取り、`bucket.get(key)` しかしない)。**取り違えの危険が無いところに危険だと
 * 書くと、注記の側が嘘になる。**
 */
const COMP_ID_GET_DESCRIPTION =
  "会社。省略すると relay の既定 (`KINTAI_COMP_ID`)。" +
  "**この tool では何を読むかは `key` が決めるので、`comp_id` を変えても結果は変わらない** " +
  "(DO instance の routing にしか使わない)。会社の取り違えを心配するのは " +
  "`list_scrape_errors` の側。";

const listScrapeErrorsArgs = z
  .object({
    comp_id: z.string().optional().describe(COMP_ID_LIST_DESCRIPTION),
    job_key: z
      .string()
      .regex(SCRAPE_JOB_KEY_RE)
      .optional()
      .describe(
        "読取日で絞る。`YYYY-MM-DD` か期間 `YYYY-MM-DD..YYYY-MM-DD` " +
          "(スクレイプの job キーと同じ形)。省略するとその会社の全読取日。",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(SCRAPE_ERROR_LIST_MAX_LIMIT)
      .optional()
      .describe(
        `返す件数の上限 (新しい順)。既定 ${SCRAPE_ERROR_LIST_DEFAULT_LIMIT}、最大 ` +
          `${SCRAPE_ERROR_LIST_MAX_LIMIT}。切っても total / truncated / counts_by_job_key は` +
          "全件から出るので、件数と分布は上限に関係なく読める。",
      ),
  })
  .strict();

/**
 * スクレイプ失敗の原本 (`{DTAKO_SCRAPE_R2_PREFIX}-errors/`) の一覧 (Refs #1052)。
 *
 * **read-only。** relay の `POST /kintai-relay/scrape-errors` を叩くだけで、保存側
 * (`scrape-error-artifact.ts`) には触らない。`get_operation_zip` と同じ位置づけ。
 */
export const listScrapeErrorsTool = {
  name: "list_scrape_errors",
  description:
    "dtako スクレイプが「ZIP でない応答 / 想定と違うページ」で落ちた時に R2 へ残した" +
    "**原本の一覧**を返す (Refs #1052)。**読むだけ — put / delete はしない。**" +
    "スクレイプの失敗理由 (`取得したデータが ZIP ではありません (10546 bytes)` 等) は" +
    "バイト数しか教えてくれないので、**そのページが何だったかを確定するにはこの一覧から" +
    "原本を選んで `get_scrape_error` で開く。**" +
    "各行は key / size / comp_id / job_key (読取日) / saved_at / ext (bin=生バイト、" +
    "json=ページ違いの証拠) を持つ。**新しい順**で、既定 " +
    `${SCRAPE_ERROR_LIST_DEFAULT_LIMIT} 件で切る。` +
    "`total` / `truncated` / `counts_by_job_key` (読取日ごとの件数) は**切る前の全件**から" +
    "出るので、「どの読取日が繰り返し落ちているか」は上限に関係なく読める。" +
    "**空 ZIP は保存されない** (未来日プローブのノイズ避け、#633-22) ので、失敗の件数と" +
    "原本の件数は一致しない。" +
    "**★ `comp_id` は原則として明示すること。** 省略すると relay の既定 (`KINTAI_COMP_ID`、" +
    "本番では 1 社だけ) を読み、**調べたい会社と違っても別の会社の件数が「それらしい答え」" +
    "として返るので、取り違えても気づけない** (実測: 省略 9 件 / 明示 14 件、どちらも" +
    "「原本がある」ようにしか見えない)。応答の `prefix` に実際に読んだ会社が出る。",
  inputSchema: listScrapeErrorsArgs,
  execute: async (env: Env, args: z.infer<typeof listScrapeErrorsArgs>) =>
    callRelay(env, "/kintai-relay/scrape-errors", {
      comp_id: args.comp_id,
      job_key: args.job_key,
      limit: args.limit,
    }),
};

const getScrapeErrorArgs = z
  .object({
    key: z
      .string()
      .min(1)
      .describe(
        "`list_scrape_errors` が返した key をそのまま渡す。**`{prefix}-errors/` 配下だけ** — " +
          "同じ bucket に居る ETC 明細 CSV / 拘束サマリ / 賃金マスタ等の key は relay が 400 で拒否する。",
      ),
    full: z
      .boolean()
      .optional()
      .describe(
        `**既定 false — 本文は先頭 ${EVIDENCE_BODY_PREFIX_MAX} 文字までしか返らない。** ` +
          "原本は theearth の HTML で、セッション ID やサーバ内のパスが埋まっていることが" +
          "実際にある (#1052 で実測)。true にすると全文が返る。" +
          "**まず false で <title> と body_prefix を読み、それで足りなければ true にすること。** " +
          "**全文を取ったら、その本文を issue / PR / commit に貼らないこと** " +
          "(この repo は public)。",
      ),
    comp_id: z.string().optional().describe(COMP_ID_GET_DESCRIPTION),
  })
  .strict();

/**
 * スクレイプ失敗の原本 1 件を返す (Refs #1052)。
 *
 * **read-only。** 既定では本文を切り、`<title>` だけ別に返す (親指示 2026-08-29)。
 */
export const getScrapeErrorTool = {
  name: "get_scrape_error",
  description:
    "スクレイプ失敗の原本を 1 件読む (Refs #1052)。key は `list_scrape_errors` の戻り値から取る。" +
    "**読むだけ — put / delete はしない。**" +
    `**既定では本文を先頭 ${EVIDENCE_BODY_PREFIX_MAX} 文字で切る** — 原本は theearth の HTML で、` +
    "セッション ID 等が埋まっている可能性があるため。切った事は `body_truncated` / " +
    "`body_chars` に出る (黙って切らない)。" +
    "**`full: true` (全文) は必要なときだけ使い、返ってきた本文を issue / PR / commit に貼らないこと** — " +
    "原本には theearth のセッション ID やサーバ内のパスが埋まっていることが実際にある " +
    "(#1052 で実測)。**まず既定 (false) で `title` と `body_prefix` を読み、それで足りない時だけ。** " +
    "この repo は public なので、貼った時点で戻せない。" +
    "**`title` は本文全体から探した `<title>`** なので、" +
    `先頭 ${EVIDENCE_BODY_PREFIX_MAX} 文字より後ろに在っても拾える — ` +
    "「theearth が何のページを返したか」はまずここを見る。" +
    "`.json` の原本 (ページ違いの証拠) では `json_meta` に kind / message / evidence が" +
    "構造化されて載る (**生ページは json_meta には入らない** — 生本文は body_prefix 側の" +
    "切り詰めと full の規則に従う)。" +
    "`charset` / `charset_fallback` は本文をどの文字コードで読んだか (theearth は Shift_JIS の" +
    "ことがある。`charset_fallback: true` は宣言された文字コードが使えず utf-8 で読んだ = " +
    "日本語が化けている可能性がある、という意味)。" +
    "**`comp_id` はこの tool では結果を変えない** — 何を読むかは `key` が決める " +
    "(会社の取り違えを心配するのは `list_scrape_errors` の側)。",
  inputSchema: getScrapeErrorArgs,
  execute: async (env: Env, args: z.infer<typeof getScrapeErrorArgs>) =>
    callRelay(env, "/kintai-relay/scrape-error-object", {
      key: args.key,
      full: args.full,
      comp_id: args.comp_id,
    }),
};

// ── run_dtako_reimport ───────────────────────────────────────────────────────

/** オンプレ側 `unko_no` は23桁 (kintai-ops skill §4.6 — theearth/GCP 側の
 * `ope_no_22` とは桁数が違う。混同すると存在しない運行を指す)。 */
const UNKO_NO_23_RE = /^\d{23}$/;

/** relay (`dtako-reimport.ts` の `isUnkoNoAcceptable`) は `reset_timecard: false`
 * (明示時) のとき 22 桁 (対象CD抜き、GCP/alc 由来) も受け付ける — 取り込み対象は
 * zip (ope_no_22+start_ope) が決めるため。ここで一律23桁固定にすると relay なら
 * 通るはずの22桁を MCP 側で弾いてしまう (Refs #633-24-3)。**MCP tool 側の
 * reset_timecard 既定は true (#633-24-2) だが、この regex 自体は false/true どちらの
 * 値でも構文として通す — 桁数と既定値の強制は runDtakoReimportItemArgs/
 * runDtakoReimportArgs の `.refine()` が担う。** */
const UNKO_NO_22_OR_23_RE = /^\d{22,23}$/;

/** `unko_no` の説明文 (単体・items 共通)。reset_timecard の値で意味が変わる
 * (dtako-reimport.ts の `isUnkoNoAcceptable`/module doc 参照)。**「間違えると
 * 別の運行に取り込む」という説明は reset_timecard=true (既定、#633-24-2) のときだけ
 * 正しい** — reset_timecard=false を明示したときだけ取り込み対象を zip
 * (ope_no_22+start_ope) が決め、unko_no は「1件に紐付ける歯止めと監査ラベル」でしか
 * ない (Refs #633-24、旧説明のせいで作業が止まった)。 */
const UNKO_NO_DESCRIPTION =
  "オンプレ側の運行NO。**23桁**、ope_no_22 とは桁が違う (末尾1桁 = 対象CD を含む値)。" +
  "**reset_timecard=false を明示したときは「1件に紐付ける歯止めと監査ラベル」でしかない** — " +
  "取り込み対象は zip (ope_no_22 + start_ope) が決めるため、unko_no を間違えても別の運行に" +
  "取り込まれることはない。**reset_timecard=true (既定) のときだけ意味が変わる**: 23桁目 " +
  "(対象CD) が「2マンの何人目か」を区別する実物の値として使われるため、ここを間違えると" +
  "別の乗務員の勤務時間を書き換えてしまう。**2マンの運行でも、22桁 (対象CD抜き) 1本の投入で" +
  "主・助手の両方が取り込まれる** (`operations_count: 2` で実証済み) — `…1`/`…2` の2桁を" +
  "2回に分けて呼ぶ必要は無い。**22桁 (対象CD抜き) を受け付けるのは reset_timecard=false を" +
  "明示したときだけ** — 23桁が必須になるのは reset_timecard=true (既定) のときだけ。";

const runDtakoReimportItemArgs = z
  .object({
    ope_no_22: z.string().regex(OPE_NO_RE).describe("運行No。theearth 側の22桁。"),
    start_ope: z
      .string()
      .regex(START_OPE_RE)
      .describe('出庫日時。"YYYY/MM/DD H:mm:ss" (時は0埋めしない、例 "2026/07/07 7:53:30")'),
    unko_no: z.string().regex(UNKO_NO_22_OR_23_RE).describe(UNKO_NO_DESCRIPTION),
    reset_timecard: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "true (既定) で②(取り込み)に続けて③(勤務時間再登録)まで実行する。" +
          "false にすると②だけで止める。",
      ),
  })
  .strict()
  .refine((v) => v.reset_timecard !== true || UNKO_NO_23_RE.test(v.unko_no), {
    message: "reset_timecard: true のときは unko_no は23桁である必要があります",
    path: ["unko_no"],
  });

const runDtakoReimportArgs = z
  .object({
    ope_no_22: z
      .string()
      .regex(OPE_NO_RE)
      .optional()
      .describe(
        "運行No。theearth 側の22桁 (get_operation_zip の ope_no_22 と同じ)。" +
          "**`items` を渡す場合は省略する** (単体形式専用のフィールド)。",
      ),
    start_ope: z
      .string()
      .regex(START_OPE_RE)
      .optional()
      .describe(
        '出庫日時。"YYYY/MM/DD H:mm:ss" (時は0埋めしない、例 "2026/07/07 7:53:30")。' +
          "**`items` を渡す場合は省略する**。",
      ),
    unko_no: z
      .string()
      .regex(UNKO_NO_22_OR_23_RE)
      .optional()
      .describe(`${UNKO_NO_DESCRIPTION} **\`items\` を渡す場合は省略する** (items[].unko_no を使う)。`),
    reset_timecard: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "true (既定) で②(取り込み)に続けて③(勤務時間再登録、resetby-unko-no)まで実行する。" +
          "false にすると②だけで止める (GCP側 time_card_dtako には届かない)。" +
          "**単体形式のときだけ有効** — `items` を渡す場合は items[].reset_timecard を使う。",
      ),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
    items: z
      .array(runDtakoReimportItemArgs)
      .min(1)
      .max(CRON_BATCH_MAX_ITEMS)
      .optional()
      .describe(
        `複数運行をまとめて 1 回の呼び出しで取り込む場合の配列 (**上限 ${CRON_BATCH_MAX_ITEMS} 件、` +
          "超過は relay が 400 で拒否する — 切り詰めない)。**`unko_no` は items の各要素にも必須**" +
          " (alc-upload と違い reimport は常に unko_no が要る)。指定すると単体形式の " +
          "ope_no_22/start_ope/unko_no/reset_timecard は無視される。応答には " +
          "results[]/success_count/failure_count/truncated/remaining/theearth_logins が載る — " +
          "theearth セッション切れ (truncated: true) の場合、remaining 件は未着手。" +
          "**results[i] に uncertain: true が含まれる項目は、同じ引数で再実行しないこと** " +
          "(push 後に応答不明=二重取り込みの可能性)。",
      ),
  })
  .strict()
  .refine((v) => (v.items && v.items.length > 0) || (v.ope_no_22 && v.start_ope && v.unko_no), {
    message: "ope_no_22/start_ope/unko_no の組、または items のどちらかが必要です",
  })
  .refine(
    (v) => {
      // items 指定時は単体の reset_timecard/unko_no は無視される仕様なので、
      // items が無いときだけこのチェックを効かせる (relay の isUnkoNoAcceptable と同じ条件)。
      if (v.items && v.items.length > 0) return true;
      if (v.reset_timecard !== true) return true;
      return !!v.unko_no && UNKO_NO_23_RE.test(v.unko_no);
    },
    {
      message: "reset_timecard: true のときは unko_no は23桁である必要があります",
      path: ["unko_no"],
    },
  );

/**
 * 運行 1 件の csvdata.zip を取得〜オンプレ取り込みまで 1 tool で完結させる
 * (Refs ohishi-exp/rust-ichibanboshi#280、#205 の 67)。
 *
 * **目的: モデルが base64 を書き写さない。** 以前は `get_operation_zip` の
 * `zip_base64` をモデルが書き写してオンプレへ POST しており、書き写した時点で
 * 壊れる事故が 2 回起きていた (`base64: invalid input`)。しかも壊れた zip を
 * 投げても社内 nginx (CakePHP) は黙って無視するため、原因が分からなかった。
 *
 * この tool は relay の `POST /kintai-relay/dtako-reimport` を叩くだけ — ①zip
 * 取得 (自前ログイン) と②オンプレ push (`rust-ichibanboshi` の
 * `POST /api/dtako/autoload`、変更しない) は relay 内で完結し、zip のバイト列は
 * このプロセス (kyuyo-mcp) にも、ましてやモデルにも渡らない。
 *
 * **write tool。** dtako_events / (reset_timecard=true なら) time_card_dtako を
 * 書き換えうる破壊的操作なので、`get_operation_zip` と違い `mcp.write` を要求する。
 */
export const runDtakoReimportTool = {
  name: "run_dtako_reimport",
  description:
    "運行 1 件の csvdata.zip を theearth から取得し、そのままオンプレの取り込み口 " +
    "(`POST /api/dtako/autoload`) へ push する 1 tool 完結版 " +
    "(Refs ohishi-exp/rust-ichibanboshi#280、#205 の 67)。" +
    "**base64 をモデルが書き写す必要が無い** — get_operation_zip の zip_base64 を" +
    "手で運んでいた旧経路は書き写した時点で壊れる事故が起きていた。relay が " +
    "①zip取得(自前ログイン)〜②オンプレpush まで内部で完結させる。" +
    "**書き込み tool。** dtako_events を書き換える破壊的操作。preview は無い — " +
    "内容を先に確認したいなら get_operation_zip を先に呼ぶこと。" +
    "**★★ http_status / reset_http_status は成功の証明にならない。** autoload は " +
    "api フラグ無しだと307を返すことがあるが、取り込み自体は redirect 判定より前に" +
    "実行済み。reset_timecard(③)の応答は空200で、成否はPHP側のFlash(session)にしか" +
    "出ない。判断材料は response_excerpt / dtako_events_count / reset_note であって" +
    "http_status の2xx/3xx分類ではない (rust-ichibanboshi dtako_autoload.rs の" +
    "module doc 参照)。" +
    "**reset_timecard の既定は true (2026-08-04 変更)。** ②(取り込み)に続けて" +
    "③(勤務時間再登録)まで実行し、GCP側 (time_card_dtako 由来の fold 入力) にも" +
    "反映する。**②だけ (false) にすると GCP 側には永久に届かない** — これで半日" +
    "溶かした実害があったため既定を反転した。③は材料 (dtako_events の 休息/運行開始/" +
    "運行終了) が0件ならfail-closedでスキップされ (rust-ichibanboshi#283/#290)、" +
    "誤って time_card_dtako を消すことはない。②だけで止めたい場合は " +
    "reset_timecard: false を明示すること。" +
    "応答には entries (zip内のファイル名) と、オンプレ側の応答をそのまま含む " +
    "autoload (http_status/http_ok/location/response_excerpt/reset_*) が入る。" +
    "**★★ エラーに `uncertain: true` が含まれていたら、この tool を同じ引数で" +
    "再実行しないこと。** push (②) を送った後に応答を確定できなかった場合の印で、" +
    "取り込みは応答より前に走るため既に取り込み済みの可能性がある。盲目的な" +
    "再実行は二重取り込みになりうる — 再実行の前に対象の dtako_events / " +
    "time_card_dtako が既に更新されていないかを別経路で確認すること。" +
    `**unko_no: ${UNKO_NO_DESCRIPTION}** ` +
    `**複数運行をまとめる場合は \`items\` (最大 ${CRON_BATCH_MAX_ITEMS} 件、超過は relay が400) を使う。` +
    "items の各要素にも unko_no が必須。応答に results[]/success_count/failure_count/" +
    "truncated/remaining/theearth_logins が載る。",
  inputSchema: runDtakoReimportArgs,
  // **write tool。** read-only 一覧 (test/mcp/tools.test.ts の READ_ONLY) には
  // 入れない — 取り込みという破壊的操作を伴うため (受け入れ条件7)
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runDtakoReimportArgs>) => {
    const body = args.items
      ? {
          comp_id: args.comp_id,
          items: args.items.map((item) => ({
            ope_no: item.ope_no_22,
            start_ope: item.start_ope,
            unko_no: item.unko_no,
            reset_timecard: item.reset_timecard === true,
          })),
        }
      : {
          ope_no: args.ope_no_22,
          start_ope: args.start_ope,
          unko_no: args.unko_no,
          reset_timecard: args.reset_timecard === true,
          comp_id: args.comp_id,
        };
    return await callRelay(env, "/kintai-relay/dtako-reimport", body);
  },
};

// ── run_dtako_alc_upload ─────────────────────────────────────────────────────

const runDtakoAlcUploadItemArgs = z
  .object({
    ope_no_22: z.string().regex(OPE_NO_RE).describe("運行No。theearth 側の22桁。"),
    start_ope: z
      .string()
      .regex(START_OPE_RE)
      .describe('出庫日時。"YYYY/MM/DD H:mm:ss" (時は0埋めしない、例 "2026/07/07 7:53:30")'),
  })
  .strict();

const runDtakoAlcUploadArgs = z
  .object({
    ope_no_22: z
      .string()
      .regex(OPE_NO_RE)
      .optional()
      .describe(
        "運行No。theearth 側の22桁 (get_operation_zip の ope_no_22 と同じ)。" +
          "オンプレの unko_no (23桁) を持っている場合は末尾1桁を落として渡すこと。" +
          "**`items` を渡す場合は省略する** (単体形式専用のフィールド)。",
      ),
    start_ope: z
      .string()
      .regex(START_OPE_RE)
      .optional()
      .describe(
        '出庫日時。"YYYY/MM/DD H:mm:ss" (時は0埋めしない、例 "2026/07/07 7:53:30")。' +
          "**`items` を渡す場合は省略する**。",
      ),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
    items: z
      .array(runDtakoAlcUploadItemArgs)
      .min(1)
      .max(CRON_BATCH_MAX_ITEMS)
      .optional()
      .describe(
        `複数運行をまとめて 1 回の呼び出しで alc へ上げ直す場合の配列 (**上限 ` +
          `${CRON_BATCH_MAX_ITEMS} 件、超過は relay が 400 で拒否する — 切り詰めない)。` +
          "unko_no は無い (alc-upload に unko_no は不要なので items にも無い)。" +
          "relay 側が直列に処理するので、**items を使えば「同一 comp_id を並列に叩かない」" +
          "を自分で気をつける必要が無くなる**。応答には results[]/success_count/" +
          "failure_count/truncated/remaining/theearth_logins が載る。",
      ),
  })
  .strict()
  .refine((v) => (v.items && v.items.length > 0) || (v.ope_no_22 && v.start_ope), {
    message: "ope_no_22 と start_ope の組、または items のどちらかが必要です",
  });

/**
 * 運行 1 件の csvdata.zip を theearth から取得し、そのまま alc へ上げ直す
 * (Refs #633-9、relay 側は #633-7 / PR #638 で完成済み)。
 *
 * **`run_dtako_reimport` との違いは宛先と body だけ。** あちらはオンプレの
 * `POST /api/dtako/autoload` (23桁の unko_no が要る、dtako_events を書く) を叩くが、
 * こちらは alc の `/api/upload` (`POST /kintai-relay/dtako-alc-upload`、relay の
 * `dtako-alc-upload.ts` 参照) を叩く。alc 側は zip 内 KUDGURI.csv の行から
 * `ope_no`/`start_ope` を読むため **`unko_no` は渡さない**。オンプレを触らないので
 * `reset_timecard` (③ 勤務時間再登録) に相当するものも無い。
 */
export const runDtakoAlcUploadTool = {
  name: "run_dtako_alc_upload",
  description:
    "運行 1 件の csvdata.zip を theearth から取得し、alc へ上げ直す " +
    "(Refs #633-9。relay の POST /kintai-relay/dtako-alc-upload を叩くだけ)。" +
    "**run_dtako_reimport との違い: unko_no は渡さない・reset_timecard も無い。** " +
    "alc の /api/upload は zip 内 KUDGURI.csv から ope_no/start_ope を読むため " +
    "オンプレの23桁 unko_no は不要。オンプレ (dtako_events / time_card_dtako) は" +
    "一切触らないので③(勤務時間再登録)に相当する引数も無い。" +
    "**書き込み tool。preview は無い** — 中身を先に確認したいなら同じ引数で " +
    "get_operation_zip (read-only) を先に呼ぶこと。" +
    "**応答の split_confirmed は常に false。** split_failed: 0 を『分割済み』と" +
    "読まないこと — try_split_csv はアップロード直後に non-blocking で走るため、" +
    "この応答の時点では確定しない。確定させたいなら時間を置いて upload_id で改めて" +
    "確認すること。" +
    "**has_kudgivt は DEFAULT FALSE に戻る。** split が成功するまで、この運行は" +
    "読み取り側 (/api/dtako/events・/etags・Y時間) から一時的に消える。" +
    "**同一 comp_id を並列に叩かないこと。** theearth のセッションは1社1本しか" +
    "持てず、並列で呼ぶと hang や 500 になりうる — 1件ずつ呼ぶこと " +
    `(または \`items\` で最大 ${CRON_BATCH_MAX_ITEMS} 件をまとめて渡すと relay が直列に処理する)。` +
    "**複数運行をまとめる場合は `items` を使う。unko_no は無い。★ items 形式でも zip_base64 は" +
    "元々含まれない (このtoolの応答にzip_base64は無い)。** 応答に results[]/success_count/" +
    "failure_count/truncated/remaining/theearth_logins が載る。",
  inputSchema: runDtakoAlcUploadArgs,
  // **write tool。** read-only 一覧 (test/mcp/tools.test.ts の READ_ONLY) には
  // 入れない — alc への書き込み (upsert) を伴うため
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runDtakoAlcUploadArgs>) => {
    const body = args.items
      ? {
          comp_id: args.comp_id,
          items: args.items.map((item) => ({ ope_no: item.ope_no_22, start_ope: item.start_ope })),
        }
      : { ope_no: args.ope_no_22, start_ope: args.start_ope, comp_id: args.comp_id };
    return await callRelay(env, "/kintai-relay/dtako-alc-upload", body);
  },
};

// ── run_dtako_alc_upload_driver ──────────────────────────────────────────────

const runDtakoAlcUploadDriverArgs = z
  .object({
    driver_cd: z
      .string()
      .regex(/^\d{1,8}$/)
      .describe("乗務員CD (数字、theearth の欄が 8 桁まで)。**この 1 名の運行だけ**が対象"),
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("開始日 (YYYY-MM-DD)。**読取日**で解釈される (運行日ではない)"),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("終了日 (YYYY-MM-DD、両端含む)。**期間は最大 31 日**、超過は relay が 400 で拒否する"),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
  })
  .strict();

/**
 * 乗務員 1 名 × 期間を 1 回の zip 取得で alc へ取り込み直す
 * (relay の `POST /kintai-relay/dtako-alc-upload-driver`)。
 *
 * **`run_dtako_scrape` (読取日ベース) との違いは巻き込む範囲。** あちらは
 * その読取日の**全乗務員**の `has_kudgivt` を一旦 FALSE に落とすが、こちらは
 * theearth 側の乗務員絞込を効かせるので**その乗務員の運行だけ**に閉じる。
 * **`run_dtako_alc_upload` (運行 1 件) との違いは、運行を列挙しなくてよいこと。**
 */
export const runDtakoAlcUploadDriverTool = {
  name: "run_dtako_alc_upload_driver",
  description:
    "**乗務員 1 名 × 期間**の csvdata.zip を theearth から 1 回で取得し、alc へ上げ直す " +
    "(relay の POST /kintai-relay/dtako-alc-upload-driver)。" +
    "**運行を列挙しなくてよい** — theearth の CSV 出力画面が持つ「日付範囲 × 乗務員CD」の" +
    "絞込をそのまま使う。**run_dtako_scrape (読取日ベース) との違いは巻き込む範囲**: " +
    "あちらはその日の全乗務員の has_kudgivt を FALSE に戻すが、こちらは**その乗務員の" +
    "運行だけ**なので、他の乗務員が読み取り側 (events/etags/Y時間) から消えない。" +
    "**from/to は読取日**で解釈される (運行日ではない — 長距離は運行終了の数日後に読取日が付く)。" +
    "**期間は最大 31 日**、超えたら relay が 400 で拒否する (切り詰めない) ので月単位で呼ぶこと。" +
    "**書き込み tool。** 応答の split_confirmed は常に false (split は非同期)。" +
    "**畳み直し (fold) はしない** — 取り込み後に run_kintai_recalc を月単位で回すこと。" +
    "対象期間にその乗務員の運行が 1 件も無いと空 ZIP になり、投入せずに 502 で返る " +
    "(「取り込めなかった」ではなく「その期間に運行が無い」)。",
  inputSchema: runDtakoAlcUploadDriverArgs,
  // **write tool。** alc への書き込みを伴うので read-only 一覧には入れない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runDtakoAlcUploadDriverArgs>) => {
    return await callRelay(env, "/kintai-relay/dtako-alc-upload-driver", {
      driver_cd: args.driver_cd,
      from: args.from,
      to: args.to,
      comp_id: args.comp_id,
    });
  },
};

// ── run_kintai_recalc ────────────────────────────────────────────────────────

/**
 * 勤怠 (GCP) を読む・畳む会社 (`run_kintai_recalc`・`get_kintai_day_summaries`)。relay は
 * `KINTAI_COMP_ID` / `KINTAI_COMP_IDS` の集合に入っている会社だけを受け、外なら 400 で返す
 * (会社のテナントは relay が引く)。
 */
const kintaiCompIdArg = z
  .string()
  .regex(/^\d{8}$/)
  .optional()
  .describe(
    "会社 (comp_id、8 桁)。省略すると既定の会社 (relay の KINTAI_COMP_ID)。" +
      "指定できるのは relay の勤怠の対象会社 (KINTAI_COMP_ID / KINTAI_COMP_IDS) だけで、外なら 400。" +
      "北海大運など打刻を持たない会社は、fold の入力が alc (デジタコ) だけになる",
  );

const runKintaiRecalcArgs = z.object({
  month: z
    .string()
    .optional()
    .describe("対象月 (YYYY-MM)。省略すると JST の当月"),
  after_driver_cd: z
    .number()
    .int()
    .optional()
    .describe("続きから回す位置。前回の応答の next_after_driver_cd をそのまま渡す"),
  max_drivers: z
    .number()
    .int()
    .optional()
    .describe(
      "1 ページで畳む乗務員数。既定 100、上限 150。" +
        "**月ゲートに指紋を書かせたい (= 次回以降のゼロ読みを成立させたい) 場合は、" +
        "母集団を 1 ページに収める値**を指定すること — gate を書く条件に" +
        "「1 ページで回りきる」が含まれるため。" +
        "逆に **logic_version 変更直後の全量 apply は 50 程度に落とす**こと " +
        "(etags 約 25 秒 + 全量読み + 全員ぶんの書き込みが Cloudflare の 100 秒上限を" +
        "超えて 524 になる実測がある)。",
    ),
  stale_only: z
    .boolean()
    .optional()
    .describe("現行の logic_version を 1 つも持たない乗務員だけに絞る (既定 false)"),
  apply: z
    .boolean()
    .optional()
    .describe("**true で初めて GCP に書く**。省略時は変わる件数を数えるだけ (preview)"),
  comp_id: kintaiCompIdArg,
});

/**
 * 全量再計算を GCP 側で 1 ページぶん進める (Refs ohishi-exp/rust-ichibanboshi#205 の 10)。
 *
 * `run_kintai_relay` が拾うのは**窓で打刻が変わった乗務員だけ**。`kosoku.rs` の
 * deploy や TOML の閾値・丸め方を変えると全乗務員が一斉に stale になり、そちらでは
 * 拾えない — この tool が受け持つ。**続きがある** — `next_after_driver_cd` を
 * `after_driver_cd` に渡して呼び直すとページングできる。
 *
 * **ロジックはここに無い。** relay の `POST /kintai-relay/recalc` を service
 * binding 越しに叩くだけで、`apply` の有無で受け側 (rust-ichibanboshi) への
 * `GET`/`POST` を relay が選ぶ。ここは MCP の認証付き入口を出すだけ。
 */
export const runKintaiRecalcTool = {
  name: "run_kintai_recalc",
  description:
    "全量再計算を 1 ページぶん進める (Refs ohishi-exp/rust-ichibanboshi#205 の 10)。" +
    "`run_kintai_relay` が拾わない stale (kosoku.rs の deploy / TOML 変更由来) を畳み直す。" +
    "**apply を付けない限り 1 行も書かない** — 変わる件数だけ返る (既定)。" +
    "1 ページで終わらなければ応答の next_after_driver_cd が入る。" +
    "**続きがあるので、それを after_driver_cd に渡して回りきるまで呼び直す** " +
    "(`null` なら回りきっている)。応答の fold / stale は受け側の形をそのまま返す。" +
    "comp_id を省略すると既定の会社。北海大運など打刻を持たない会社は fold の入力が alc だけになる。",
  inputSchema: runKintaiRecalcArgs,
  // **write tool。** apply: true で本番 Supabase に書きうるので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runKintaiRecalcArgs>) => {
    if (args.month !== undefined && !parseYm(args.month)) {
      throw new Error("month は YYYY-MM で指定してください");
    }
    return await callRelay(env, "/kintai-relay/recalc", {
      month: args.month,
      after_driver_cd: args.after_driver_cd,
      max_drivers: args.max_drivers,
      stale_only: args.stale_only,
      apply: args.apply === true,
      comp_id: args.comp_id,
    });
  },
};

// ── run_kintai_restraint_sync ───────────────────────────────────────────────

const runKintaiRestraintSyncArgs = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("同期する年月 (YYYY-MM)。省略値は無い"),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
  })
  .strict();

/**
 * 拘束サマリの写し (R2 `kintai/` prefix) を無人で押し直す
 * (Refs #606-6)。画面の「取り込み」ボタン (`POST /restraint-api/kintai/fetch`)
 * だけがこの写しを更新でき、無人経路が無かったため化石化していた
 * (実測 2026-08-03: 全月 2026-07-27 の push のまま)。
 *
 * **運ぶロジックはここに無い。** relay の `POST /kintai-relay/restraint-sync`
 * (Refs #606-6) を叩くだけ — `run_kintai_relay` / `run_dtako_reimport` と同じ
 * `X-Alc-Proxy-Secret` 方式。**`/restraint-api/*` は叩かない** — あちらは
 * auth-worker JWT (viewer 経路) 前提の名前空間で、機械呼び出し用の共有シークレット
 * バイパスを持たせない設計判断のため (Refs #606-6 親子間の合意)。
 */
export const runKintaiRestraintSyncTool = {
  name: "run_kintai_restraint_sync",
  description:
    "拘束サマリの写し (R2 `kintai/` prefix、拘束×賃金画面が読む) を指定した年月ぶん押し直す " +
    "(Refs #606-6)。画面の「取り込み」ボタンと同じ処理を無人で叩けるようにしたもの — " +
    "この口が無いと写しは二度と更新されず化石化する (実例: 2026-08-03 時点で全月" +
    "2026-07-27 の push のまま止まっていた)。" +
    "**month は必須、省略値は無い** — 呼び出し側 (cron 等) が前月・当月をそれぞれ明示して呼ぶ想定。" +
    "**`/restraint-api/*` ではなく `/kintai-relay/*` (機械用の名前空間、既存の " +
    "run_kintai_relay と同じ X-Alc-Proxy-Secret 方式) を叩く。**",
  inputSchema: runKintaiRestraintSyncArgs,
  // **write tool。** 拘束サマリの R2 アーカイブを書き換えうるので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runKintaiRestraintSyncArgs>) => {
    return await callRelay(
      env,
      "/kintai-relay/restraint-sync",
      { month: args.month, comp_id: args.comp_id },
    );
  },
};

// ── run_kintai_restraint_resummarize ────────────────────────────────────────

const runKintaiRestraintResummarizeArgs = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("作り直す年月 (YYYY-MM)。省略値は無い"),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
  })
  .strict();

/**
 * theearth の拘束サマリを、R2 に保存済みの生 CSV から指定した年月ぶん作り直す
 * (Refs ohishi-exp/rust-ichibanboshi#322)。画面の再計算 (`POST /restraint-api/archive/resummarize`)
 * と同じ本体を無人で叩けるようにしたもの — あちらは viewer 認証前提で機械から叩けない。
 *
 * **運ぶロジックはここに無い。** relay の `POST /kintai-relay/restraint-resummarize` を
 * 叩くだけ (`run_kintai_restraint_sync` と同じ `X-Alc-Proxy-Secret` 方式)。
 */
export const runKintaiRestraintResummarizeTool = {
  name: "run_kintai_restraint_resummarize",
  description:
    "theearth の拘束サマリを指定した年月ぶん作り直す (Refs ohishi-exp/rust-ichibanboshi#322)。" +
    "**R2 に保存済みの生 CSV から再計算し、theearth には触らない** (ログインもしない)。" +
    "**書き先は R2 の summary と、拘束サマリの写しの push 先 — 勤怠 Worker の D1。**" +
    "応答の `restraint_push.kintai` に push の結果が載る (旧版の relay は `onprem` キーも返すが、読まなくてよい)。" +
    "**機械経路は relay の `scraper-comp-{comp}` の DO で走るので、viewer 側の DO が持つ上流キャッシュ " +
    "(invalidateKintaiUpstreamCache) は消さない** (画面の再計算ボタンとの違い)。" +
    "**month は必須、省略値は無い。** timecard の月は run_kintai_restraint_sync を使う。" +
    "`/restraint-api/*` ではなく `/kintai-relay/*` (機械用の名前空間、X-Alc-Proxy-Secret 方式) を叩く。",
  inputSchema: runKintaiRestraintResummarizeArgs,
  // **write tool。** R2 の summary・勤怠 Worker の D1 を書き換える。応答は relay のものをそのまま返す
  // (`restraint_push` のキーを決め打ちしない — relay と別に deploy されるので `onprem` の有無どちらでも通す)
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runKintaiRestraintResummarizeArgs>) => {
    return await callRelay(
      env,
      "/kintai-relay/restraint-resummarize",
      { month: args.month, comp_id: args.comp_id },
    );
  },
};

// ── run_theearth_restraint_fetch ────────────────────────────────────────────

const runTheearthRestraintFetchArgs = z
  .object({
    comp_id: z.string().regex(/^\d{8}$/).describe("会社 (dtako の comp_id、8 桁)。DTAKO_ACCOUNTS に載っている会社だけ"),
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("取り込む年月 (YYYY-MM)。1 回 1 か月"),
  })
  .strict();

/**
 * theearth の拘束時間管理表 (F-ERS2010) を DTAKO_ACCOUNTS の資格情報で 1 か月ぶん取り込む。
 * 画面「拘束CSV取得」の無人版で、人の theearth ログインが要らない。
 *
 * **運ぶロジックはここに無い。** relay の `POST /kintai-relay/theearth-restraint-run` を叩くだけ
 * (`run_kintai_restraint_resummarize` と同じ `X-Alc-Proxy-Secret` 方式)。
 */
export const runTheearthRestraintFetchTool = {
  name: "run_theearth_restraint_fetch",
  description:
    "theearth の拘束時間管理表 (F-ERS2010) を、relay が DTAKO_ACCOUNTS の資格情報で自前ログインして " +
    "**全乗務員一括で 1 か月ぶん取り込む** (画面「拘束CSV取得」の無人版。人の theearth ログインは要らない)。" +
    "**書き先は R2 の拘束サマリ (版管理。中身が同じなら新しい版は作らない)・D1・拘束サマリの写しの push 先 (勤怠 Worker)。**" +
    "拘束×賃金 (wage-report の既定ソース) はこの R2 を読むので、取り込んだ月はすぐ画面に出る。" +
    "応答は `{comp_id, month, no_data, drivers, theearth_logins, theearth_kicked}`。" +
    "**`no_data: true` は失敗ではない** (未集計の月・在籍者なし。「確認した結果データなし」として記録する)。" +
    "**無人ログインは同じ theearth アカウントを使っている人のセッションを蹴りうる** — `theearth_kicked: true` が続くなら人が使っている。" +
    "theearth は同一アカウントの並行アクセスで固まるので、**並列に呼ばない** (relay 側でも直列化する)。" +
    "comp_id・month とも必須で、1 回 1 社 1 か月。`/kintai-relay/*` (機械用の名前空間、X-Alc-Proxy-Secret 方式) を叩く。",
  inputSchema: runTheearthRestraintFetchArgs,
  // **write tool。** R2・D1・勤怠 Worker の D1 を書き、theearth へログインする
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runTheearthRestraintFetchArgs>) => {
    return await callRelay(env, "/kintai-relay/theearth-restraint-run", { month: args.month, comp_id: args.comp_id });
  },
};

// ── run_kintai_rest_start_sync ──────────────────────────────────────────────

const runKintaiRestStartSyncArgs = z
  .object({
    comp_id: z.string().regex(/^\d{8}$/).describe("会社 (dtako の comp_id、8 桁)。勤怠の対象会社 (KINTAI_COMP_ID / KINTAI_COMP_IDS) だけ"),
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("対象の年月 (YYYY-MM)。1 回 1 か月"),
    apply: z.boolean().optional().describe("true で補正を勤怠 Worker に書き、その月を畳み直す。省略・false は候補と補正を返すだけ (書かない)"),
  })
  .strict();

/**
 * 休息の開始の補正 (Refs ohishi-exp/rust-ichibanboshi#322)。relay の `POST /kintai-relay/rest-start-sync` を叩くだけ
 * (運ぶロジックはここに無い)。
 */
export const runKintaiRestStartSyncTool = {
  name: "run_kintai_rest_start_sync",
  description:
    "theearth の拘束時間管理表は、休息の直前の運転を休息ボタンではなく**速度データで最後に車が動いた時刻**で終える。" +
    "最後の動きとボタンが同じ分に収まらないと、勤怠 Worker の拘束・実働が管理表より 1 分長くなる。" +
    "この tool は 1 か月ぶん、管理表 (R2 に取り込み済みの CSV。無ければ先に run_theearth_restraint_fetch) と勤怠 Worker の日別サマリを、" +
    "乗務員 + 始業で突き合わせ、**拘束も実働もちょうど +1 分の勤務だけ**、休息の運行の NET780 (3要素解析データ) の .spd から" +
    "直前の最後の動きを、勤務の中の休息ごと (分割休息を含む) に出して補正 (休息の開始 → 最後の動き) にする。NET780 はアーカイブ済みなら R2 から読み、無ければ relay が " +
    "DTAKO_ACCOUNTS で theearth にログインして取ってアーカイブする (**人のセッションを蹴りうる** — `theearth_kicked`)。" +
    "**既定は書かない** (`apply` 省略 / false で候補・補正・各勤務の結果 `results[].status` を返すだけ。status は " +
    "`override` / `same_minute` (同じ分で直す必要なし) / `no_rest` (勤務の中に休息が無い) / `not_found` / `error`)。" +
    "`apply: true` で補正を勤怠 Worker (`PUT /api/kintai/rest-start-overrides`) に書き、その月を畳み直す (応答の `written`・`fold`)。" +
    "comp_id・month とも必須で、1 回 1 社 1 か月。**並列に呼ばない**。`/kintai-relay/*` (X-Alc-Proxy-Secret 方式) を叩く。",
  inputSchema: runKintaiRestStartSyncArgs,
  // **write tool。** NET780 のアーカイブ (R2・D1) と、apply なら勤怠 Worker (Supabase) を書き、theearth へログインしうる
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runKintaiRestStartSyncArgs>) => {
    return await callRelay(env, "/kintai-relay/rest-start-sync", {
      month: args.month,
      comp_id: args.comp_id,
      apply: args.apply === true,
    });
  },
};

// ── run_theearth_restraint_calc ─────────────────────────────────────────────

/**
 * theearth の拘束時間集計 (F-ERS2012) を全事業所・全乗務員で走らせてから、
 * `run_theearth_restraint_fetch` と同じ取り込みをする。relay の
 * `POST /kintai-relay/theearth-restraint-calc` を叩くだけ (運ぶロジックはここに無い)。
 */
export const runTheearthRestraintCalcTool = {
  name: "run_theearth_restraint_calc",
  description:
    "theearth の**拘束時間集計** (F-ERS2012、画面「拘束時間管理表」→「集計」→「全乗務員を選択」→「集計開始」の無人版) を " +
    "**全事業所・全乗務員**について 1 か月ぶん走らせ、続けて run_theearth_restraint_fetch と同じ取り込みをする。" +
    "**拘束時間管理表の CSV は theearth が最後に集計した結果しか返さない** — 就業時間管理マスター (F-MMS0810) を変えた月は、" +
    "これで集計し直さないと古い設定の値のまま取れる。**theearth の拘束時間管理表を書き換える** (集計し直すだけで、運行の作業時間は変えない)。" +
    "応答は run_theearth_restraint_fetch の応答に `calculated` (事業所ごとの `{branch, drivers, uncalculated_before}`。" +
    "uncalculated_before は集計前に「未」だった乗務員CD) を足したもの。集計は 13 名で 15 秒ほどかかる (実測)。" +
    "無人ログインは同じ theearth アカウントを使っている人のセッションを蹴りうる (`theearth_kicked`)。**並列に呼ばない**。" +
    "comp_id・month とも必須で、1 回 1 社 1 か月。`/kintai-relay/*` (X-Alc-Proxy-Secret 方式) を叩く。",
  inputSchema: runTheearthRestraintFetchArgs,
  // **write tool。** theearth の集計結果と、R2・D1・勤怠 Worker の D1 を書く
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runTheearthRestraintFetchArgs>) => {
    return await callRelay(env, "/kintai-relay/theearth-restraint-calc", { month: args.month, comp_id: args.comp_id });
  },
};

// ── run_driver_master_sync ───────────────────────────────────────────────────

/** 乗務員マスタ同期の失敗本文をエラーに載せるときの上限。relay が返すのは
 * comp ごとの結果を畳んだ小さな JSON なので、これは「暴走した本文で応答を
 * 膨らませない」ための上限であって、短く保つためのものではない。 */
const RELAY_ERROR_MAX_CHARS = 2000;

const runDriverMasterSyncArgs = z
  .object({
    comp_id: z
      .string()
      .regex(/^\d{8}$/)
      .describe(
        "会社 (8桁の数字)。**省略値は無い** — kyuyo-mcp は DTAKO_ACCOUNTS の binding を " +
          "持たないので全社ループができない。get_dtako_scrape_progress の comps[].comp_id で調べる",
      ),
  })
  .strict();

/**
 * theearth の乗務員マスタ (F-MMS0320) を取得して alc の employees へ一括 upsert する、
 * cron (JST 7/12/15/17/19 時) を待たない手動トリガー (Refs ippoan/alc-app-s3#125)。
 *
 * relay の `POST /kintai-relay/driver-master-run` (Refs 同 issue、`index.ts` の
 * `handleDriverMasterRun`) を X-Alc-Proxy-Secret で叩くだけ — 運ぶロジックはここに無い
 * (`run_kintai_restraint_sync` と同じ流儀)。**`comp_id` は必須** — relay 側も
 * `comp_id` か `tenant_id` の**どちらか一方を必須**にしており、**省略すると 400**
 * (他の `/kintai-relay/*` と違い `KINTAI_COMP_ID` へのフォールバックは無い)。
 *
 * relay の `tenant_id` 指定 (1 テナントの全 comp を逐次同期) は **kyuyo-mcp からは
 * 出さない** — この worker は `DTAKO_ACCOUNTS` の binding を持たず逆引きできないので、
 * 対象会社は呼び出し側が明示する前提のまま (全社ループを作らない)。
 */
export const runDriverMasterSyncTool = {
  name: "run_driver_master_sync",
  description:
    "theearth の乗務員マスタ (F-MMS0320) を取得して alc の employees へ一括 upsert する " +
    "(Refs ippoan/alc-app-s3#125)。cron (JST 7/12/15/17/19 時) を待たずに 1 回走らせる手動口。" +
    "**同一 comp_id の並行実行は不可** (relay 側で直列化)。応答の skipped[].reason は " +
    "nfc_id_conflict (nfc_id が既に別の乗務員に付いている) / unique_violation " +
    "(一意制約違反) のいずれか。**comp_id は必須、省略値は無い**。",
  inputSchema: runDriverMasterSyncArgs,
  // **write tool。** alc の employees へ書き込みうるので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runDriverMasterSyncArgs>) => {
    // ★ 失敗本文は 200 文字 (callRelay の既定) だと**理由が切れる**。relay は comp ごとの
    // 結果を `{results:[{...,error}]}` で返し、その error に一覧の構造要約まで載る
    // (2026-09-03 に comp 75700192 の失敗理由が読めず切り分けに詰まった)。
    // 返るのは小さな JSON なので、上限は「暴走を止める」ためのもの。
    // **既定へ黙って戻すと同じ実害が再発して誰も気づかない** ので maxChars を明示する。
    return await callRelay(
      env,
      "/kintai-relay/driver-master-run",
      { comp_id: args.comp_id },
      { maxChars: RELAY_ERROR_MAX_CHARS },
    );
  },
};

// ── get_driver_master_status ─────────────────────────────────────────────────

const getDriverMasterStatusArgs = z
  .object({
    comp_id: z
      .string()
      .regex(/^\d{8}$/)
      .optional()
      .describe("会社 (8桁の数字)。**省略すると DTAKO_ACCOUNTS の全社ぶん**を返す"),
  })
  .strict();

/**
 * 乗務員マスタ同期の**直近 1 回の結末**を読む (Refs ippoan/alc-app-s3#125)。
 *
 * **cron (JST 7/12/15/17/19 時) が走ったか・成功したかを後から確かめる唯一の口。**
 * Cloudflare の cron 実行履歴は外から読めず、結果は Workers Logs にしか残っていな
 * かった。relay の DO が comp ごとに 1 件だけ持つ結末をそのまま返す。
 *
 * **読むだけ — 同期は起動しない** (走らせるのは `run_driver_master_sync`)。
 */
export const getDriverMasterStatusTool = {
  name: "get_driver_master_status",
  description:
    "乗務員マスタ同期 (theearth → alc) の**直近 1 回の結末**を comp ごとに読む " +
    "(Refs ippoan/alc-app-s3#125)。**読むだけ — 同期は起動しない** (走らせるのは " +
    "run_driver_master_sync)。**cron (JST 7/12/15/17/19 時) が走ったか・成功したかを " +
    "後から確かめる口** — Cloudflare の cron 実行履歴は外から読めないため、relay の DO が " +
    "1 件だけ持つ結末をここから読む。各 comp の `last` は `{trigger, started_at, " +
    "finished_at, ok, rows, items, retired, chunks, created, updated, skipped, error}`。" +
    "**`trigger` が `cron` なら無人実行、`manual` なら画面か run_driver_master_sync**。" +
    "**`last` が null は「1 度も走っていない」ではなく「この DO に記録が無い」** — " +
    "記録を残すようになる前の実行と、DO が作り直された後は null になる。comp_id を " +
    "省略すると DTAKO_ACCOUNTS の全社ぶんを返す。",
  inputSchema: getDriverMasterStatusArgs,
  execute: async (env: Env, args: z.infer<typeof getDriverMasterStatusArgs>) => {
    return await callRelay(
      env,
      "/kintai-relay/driver-master-status",
      args.comp_id ? { comp_id: args.comp_id } : {},
    );
  },
};

// ── run_vehicle_state_sync ───────────────────────────────────────────────────

const runVehicleStateSyncArgs = z
  .object({
    comp_id: z
      .string()
      .regex(/^\d{8}$/)
      .optional()
      .describe(
        "会社 (8桁の数字)。**省略すると relay の VEHICLE_STATE_TARGETS が名指しした会社**を " +
          "走らせる (未設定なら 404)。kyuyo-mcp は DTAKO_ACCOUNTS の binding を持たないので、" +
          "設定外の会社を走らせたいときだけ明示する",
      ),
  })
  .strict();

/**
 * 車輌動態 (`dtako_logs`) の取得を、cron (10 分おき) を待たずに 1 回走らせる
 * (Refs ohishi-exp/nuxt-dtako-admin#1098)。
 *
 * relay の `POST /kintai-relay/vehicle-state-run` を X-Alc-Proxy-Secret で叩くだけ —
 * 運ぶロジックはここに無い (`run_driver_master_sync` と同じ流儀)。
 *
 * ## ★ 1 呼び出しで theearth にログインする
 *
 * relay の DO が theearth へ**自前ログイン**して `VehicleStateTableForBranchEx` を叩く。
 * theearth は同一アカウントの同時ログインを許さない (Refs 同 repo #233) ので、
 * **連打すると DVR 取り込み (10 分おき) や dtako 日次のセッションを蹴る。**
 * DO の `scrapeQueue` が直列化するので壊れはしないが、待たされるうえ相手を蹴る。
 * **説明文は実装 (`handleVehicleStateRun` → `/cron/vehicle-state` →
 * `runVehicleStateCron` の `withTheearthLoginSession`) を読んで書いている。**
 */
export const runVehicleStateSyncTool = {
  name: "run_vehicle_state_sync",
  description:
    "車輌動態 (theearth の車輌現在地 → alc の dtako_logs) の取得を、cron (10 分おき) を " +
    "待たずに 1 回走らせる (Refs ohishi-exp/nuxt-dtako-admin#1098)。" +
    "**1 呼び出しで theearth へ実際にログインする。** theearth は同一アカウントの同時 " +
    "ログインを許さないので、**連打すると DVR 取り込みや dtako 日次のセッションを蹴る** " +
    "(relay 側で直列化されるため壊れはしないが待たされる)。**まず get_vehicle_state_status " +
    "で直近の結末を読み、本当に走らせる必要があるか確かめること。** comp_id を省略すると " +
    "relay の VEHICLE_STATE_TARGETS が名指しした会社を走らせ、**未設定なら 404**。" +
    "応答は `{results:[{kind,target,ok,detail}]}` で cron のログと同じ形、" +
    "detail は `HTTP {status}: {DO の応答}`。**全社失敗のときだけ 502**。",
  inputSchema: runVehicleStateSyncArgs,
  // **write tool。** alc の dtako_logs へ書き込むので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runVehicleStateSyncArgs>) => {
    // 失敗本文は 200 文字 (callRelay の既定) だと理由が切れる
    // (`run_driver_master_sync` と同じ判断。既定へ黙って戻さないこと)。
    return await callRelay(
      env,
      "/kintai-relay/vehicle-state-run",
      args.comp_id ? { comp_id: args.comp_id } : {},
      { maxChars: RELAY_ERROR_MAX_CHARS },
    );
  },
};

// ── run_vehicle_health_report ────────────────────────────────────────────────

const runVehicleHealthReportArgs = z
  .object({
    comp_id: z
      .string()
      .regex(/^\d{8}$/)
      .optional()
      .describe(
        "会社 (8桁の数字)。**省略すると relay の VEHICLE_STATE_TARGETS が名指しした会社** " +
          "(未設定なら 404)",
      ),
    send: z
      .boolean()
      .optional()
      .describe(
        "true で**今すぐメールも送る** (宛先は取り込み失敗メールと同じ KV scrape_alert_email)。" +
          "省略 / false は一覧を返すだけで送らない",
      ),
  })
  .strict();

/** relay の `detail` (`HTTP {status}: {DO の JSON}`) から一覧を取り出す。読めなければ undefined。 */
function parseVehicleHealthDetail(detail: unknown): unknown {
  if (typeof detail !== "string") return undefined;
  const m = /^HTTP \d+: ([\s\S]*)$/.exec(detail);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]!) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * 週 1 の車両点検メール (デジタコの通信が 2 か月以上途絶え、かつ車検が切れている車両の一覧。
 * 毎週月曜 7:00 JST の cron) と同じ一覧を今すぐ組む。`send: true` で今すぐ送る。
 *
 * relay の `POST /kintai-relay/vehicle-health-report` を X-Alc-Proxy-Secret で叩くだけ —
 * 組み立ては relay の `vehicle-health-report.ts`。**theearth にはログインしない**
 * (alc の `dtako-logs/current` と `car-inspections/current` を読むだけ)。
 */
export const runVehicleHealthReportTool = {
  name: "run_vehicle_health_report",
  description:
    "デジタコの通信が 2 か月以上なく (alc の車両ごとの最終データ時刻)、**かつ**車検が切れている " +
    "(carins.ippoan.org の車検証の有効期限) 車両の一覧を今すぐ組む。毎週月曜 7:00 JST に " +
    "取り込み失敗メールと同じ宛先へ送っているメールと同じ中身。**既定は一覧を返すだけで送らない。" +
    "send: true で今すぐメールも送る。** theearth にはログインしない (連打しても誰も蹴らない)。" +
    "応答は `{results:[{kind,target,ok,detail,report}]}`。report は `{as_of, stale_before, " +
    "vehicles, inspections, stale, rows:[{vehicle_cd,vehicle_name,last_data_at,expires_on}], " +
    "unjudged:[{…, reason: no_inspection | expiry_unknown}], mail_attempted}`。" +
    "unjudged は通信 2 か月以上なしだが車検証と照合できない / 期限が読めない車両。" +
    "**mail_attempted は送信を試みたかであって届いたかではない** (宛先未設定なら relay のログに出るだけ)。",
  inputSchema: runVehicleHealthReportArgs,
  // **write tool。** send: true でメールを外へ送るので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runVehicleHealthReportArgs>) => {
    const out = (await callRelay(
      env,
      "/kintai-relay/vehicle-health-report",
      { ...(args.comp_id ? { comp_id: args.comp_id } : {}), send: args.send === true },
      { maxChars: RELAY_ERROR_MAX_CHARS },
    )) as { results?: Array<Record<string, unknown>> };
    if (!Array.isArray(out?.results)) return out;
    return {
      results: out.results.map((r) => {
        const report = parseVehicleHealthDetail(r.detail);
        return report === undefined ? r : { ...r, detail: undefined, report };
      }),
    };
  },
};

// ── run_license_expiry_mail ──────────────────────────────────────────────────

const runLicenseExpiryMailArgs = z
  .object({
    comp_id: z
      .string()
      .regex(/^\d{8}$/)
      .describe(
        "会社 (8桁の数字)。**省略値は無い** (run_driver_master_sync と同じ — kyuyo-mcp は " +
          "DTAKO_ACCOUNTS を持たないので全社ループができない)",
      ),
    send: z
      .boolean()
      .optional()
      .describe(
        "true で乗務員マスタ同期を 1 回走らせ、**今すぐメールも送る** (宛先は取り込み失敗メールと同じ " +
          "KV scrape_alert_email)。省略 / false は直近の同期が残した一覧を返すだけで送らない",
      ),
    refresh: z
      .boolean()
      .optional()
      .describe(
        "true で乗務員マスタ同期を 1 回走らせて一覧を読み直す (**メールは送らない**)。theearth にログインする・" +
          "数十秒かかる。send: true と一緒なら send が優先 (読み直して送る)",
      ),
    until: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe(
        "一覧に載せる期限の上限 (YYYY-MM-DD)。**省略すると今日から 1 か月** (毎朝のメールと同じ)。" +
          "send: true と一緒に渡すと、送る 1 通もこの期限の一覧になる",
      ),
  })
  .strict();

/**
 * 免許証の有効期限 (期限切れ・期限まで 1 か月以内の在籍乗務員) の一覧。毎朝 7:00 JST に
 * 取り込み失敗メールと同じ宛先へ送っているメールと同じ中身。`send: true` で今すぐ送る。
 *
 * relay の `POST /kintai-relay/license-expiry` を X-Alc-Proxy-Secret で叩くだけ — 判定は relay の
 * `license-expiry-mail.ts`、一覧の元は乗務員マスタ同期が theearth から読んだもの。
 */
export const runLicenseExpiryMailTool = {
  name: "run_license_expiry_mail",
  description:
    "免許証の有効期限が切れている / 1 か月以内に切れる在籍乗務員の一覧 (毎朝 7:00 JST に取り込み失敗メールと " +
    "同じ宛先へ送っているメールと同じ中身。該当者 0 名でも毎日送っている)。" +
    "**既定は直近の乗務員マスタ同期 (JST 7/12/15/17/19 時) が残した一覧を返すだけで送らない** " +
    "(theearth にはログインしない)。**send: true で同期を 1 回走らせて今すぐメールも送る** (theearth に " +
    "ログインする・数十秒かかる)。**refresh: true は同期だけ走らせて一覧を読み直す (メールは送らない)**。応答は `{ok, comp_id, mail_attempted, license_expiry: {as_of, today, limit, " +
    "expired:[{code,name,expiry,daysLeft}], soon:[…], unregistered} | null, error?}`。license_expiry が null は " +
    "まだ一度も同期が一覧を残していない。**until (YYYY-MM-DD) で任意の期限まで**を一覧にできる (既定は今日から " +
    "1 か月。soon が「今日〜until」、expired が「切れている人」)。" +
    "**mail_attempted は送信を試みたかであって届いたかではない**。",
  inputSchema: runLicenseExpiryMailArgs,
  // **write tool。** send: true でメールを外へ送り、alc の employees へも書くので read tool と同じ扱いにしない
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runLicenseExpiryMailArgs>) => {
    return await callRelay(
      env,
      "/kintai-relay/license-expiry",
      {
        comp_id: args.comp_id,
        send: args.send === true,
        ...(args.refresh === true ? { refresh: true } : {}),
        ...(args.until ? { until: args.until } : {}),
      },
      { maxChars: RELAY_ERROR_MAX_CHARS },
    );
  },
};

// ── run_etc_scrape ───────────────────────────────────────────────────────────

/** ETC アカウントの user_id を末尾 4 桁だけにする (relay の `maskUserId` と同じ形)。 */
function maskEtcUserId(id: string): string {
  return id.length >= 4 ? `*${id.slice(-4)}` : "(不明)";
}

/**
 * ETC 明細 CSV の取得を、cron (JST 6,7,8,9 時) を待たずに 1 回走らせる
 * (Refs ohishi-exp/nuxt-dtako-admin#1287)。
 *
 * relay の `POST /kintai-relay/etc-run` を叩くだけ — cron と同じ関数 (`dispatchEtcAccounts`) で
 * 同じ DO route (`/cron/etc`) へ転送する口 (relay `index.ts` の `handleEtcRun` の doc)。
 * DO は 202 で受けてキューで回すので、**応答の時点ではログインはまだ終わっていない**。
 *
 * ## ★ user_id の全桁を返さない
 *
 * relay の応答は `target` と `detail` (DO の本文) に user_id の全桁を持つ。ここでは
 * `target` を末尾 4 桁に伏せ、`detail` は捨てる。失敗 (全滅の 502 等) も本文を捨てて status だけ返す。
 */
export const runEtcScrapeTool = {
  name: "run_etc_scrape",
  description:
    "ETC 明細 CSV の取得を cron (JST 6,7,8,9 時) を待たずに 1 回走らせる。etc-meisai.jp へ " +
    "ETC_ACCOUNTS の各アカウントで 1 回ずつログインし、法人/個人の種別とログイン後のパスを " +
    "relay に記録する (ETC カード追加登録の担当判定に使われる)。" +
    "relay は 202 で受けて裏で回すので、**応答の ok は受け付けただけ。ログインと種別の記録は数十秒〜1 分後**" +
    "(**結果は get_etc_accounts で見る** — 各アカウントの last_scrape.at が変われば記録が更新された)。" +
    "応答は `{total, ok, results:[{target, ok}]}` (target は user_id の末尾 4 桁)。" +
    "全アカウントで受け付けに失敗したときだけ relay が 502 を返す。",
  inputSchema: noArgs,
  // **write tool。** etc-meisai.jp へログインし、R2 と DO の storage に書く
  requiresScope: "mcp.write",
  execute: async (env: Env) => {
    let res: unknown;
    try {
      res = await callRelay(env, "/kintai-relay/etc-run", {});
    } catch (err) {
      // 失敗本文は user_id の全桁を含みうるので捨てる (status までを残す)
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg.replace(/^(relay: status \d+):[\s\S]*$/, "$1").replace(/^(relay: parse failed):[\s\S]*$/, "$1"));
    }
    const results = ((res as { results?: unknown } | null)?.results ?? []) as Array<{ target?: unknown; ok?: unknown }>;
    const masked = results.map((r) => ({
      target: typeof r.target === "string" ? maskEtcUserId(r.target) : "(不明)",
      ok: r.ok === true,
    }));
    return { total: masked.length, ok: masked.filter((r) => r.ok).length, results: masked };
  },
};

// ── run_etc_run_confirm ──────────────────────────────────────────────────────

const runEtcRunConfirmArgs = z
  .object({
    reading_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("やり直す**読取日** (YYYY-MM-DD)。日次 cron の取り込みと同じ読取日を渡す"),
    comp_id: z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)"),
  })
  .strict();

/**
 * ETC カード追加登録の確認段 (zip 登録時の走行日の確認) を、その読取日についてやり直す
 * (Refs ohishi-exp/nuxt-dtako-admin#1287)。relay の `POST /kintai-relay/etc-confirm` を叩くだけ —
 * relay が読取日の zip を theearth から取り直し (自前ログイン)、確認段だけを流す。
 * **alc への取り込みはしない。** 結果は応答と、進捗 (`get_dtako_scrape_progress`) の
 * `etc_confirm_*` とメールに出る。
 */
export const runEtcRunConfirmTool = {
  name: "run_etc_run_confirm",
  description:
    "ETC カード追加登録の「zip 登録時の走行日の確認」を、指定した読取日についてやり直す " +
    "(Refs ohishi-exp/nuxt-dtako-admin#1287)。日次 cron の取り込みは通ったが確認だけが落ちた回 " +
    "(例: 料金所 CSV (KUDGSIR) に ETC利用 の列が無かった) を、theearth 側の設定を直したあとに流し直す口。" +
    "relay が読取日の csvdata.zip を theearth から取り直し (自前ログイン、theearth の同時ログイン制約で " +
    "人のセッションを蹴りうる)、走行待ちの ETC カードの走行日 (D1 の run_date) を確かめて書く。" +
    "**alc への取り込みはしない**。**書き込み tool** (D1 を書き、メールを 1 通送る)。" +
    "同期で返り、応答は `{ok, comp_id, reading_date, etc_confirm_state, etc_confirm_detail?, " +
    "etc_confirm_counts?, etc_confirm_non_etc_rows?, theearth_logins, theearth_kicked}`。" +
    "etc_confirm_state は confirmed (確認まで通った。行が 0 件でも) / failed (確認段が落ちた。理由は " +
    "etc_confirm_detail) / no_kudgsir (zip に料金所 CSV が無い) / skipped (staging・preview など機能を止めている環境)。" +
    "etc_confirm_counts は走行待ちのカードの結果の件数 (found = 走行日を書いた / kept = 既に新しい走行日 / " +
    "none = 走行なし / multiple = 車両が複数一致で失敗にした)。" +
    "その読取日の日次 cron の記録があれば、get_dtako_scrape_progress の同じ読取日の etc_confirm_* も置き換わる。" +
    "zip が取れなければ relay が 502 (確認段は流さない)。",
  inputSchema: runEtcRunConfirmArgs,
  // **write tool。** D1 の run_date を書き、theearth へログインする
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof runEtcRunConfirmArgs>) =>
    await callRelay(env, "/kintai-relay/etc-confirm", {
      reading_date: args.reading_date,
      ...(args.comp_id ? { comp_id: args.comp_id } : {}),
    }),
};

// ── get_etc_accounts ─────────────────────────────────────────────────────────

/**
 * ETC アカウントの記録と、カード追加登録の担当を読む (Refs ohishi-exp/nuxt-dtako-admin#1287)。
 * relay の `GET /etc-card/accounts` をそのまま返す (user_id は relay 側で末尾 4 文字に伏せ済み)。
 * **読むだけ — ログインしない** (走らせるのは `run_etc_scrape`)。
 */
export const getEtcAccountsTool = {
  name: "get_etc_accounts",
  description:
    "ETC_ACCOUNTS の各アカウントについて、relay が ETC cron / run_etc_scrape のログインで記録した " +
    "種別 (corporate/personal)・ログイン後のパス・メニューの機能コード一覧・最後の取得 " +
    "(`last_scrape: {at, status}`) を読み、ETC カード追加登録の担当 (`pick`) と一緒に返す " +
    "(Refs ohishi-exp/nuxt-dtako-admin#1287)。**読むだけ — etc-meisai.jp へログインしない** " +
    "(取り直すのは run_etc_scrape)。応答は `{accounts:[{idx, user_tail, account_type, login_path, " +
    "menu_funccodes, last_scrape, error?}], pick:{kind, user_tail}}`。user_tail は user_id の末尾 4 文字。" +
    "記録が無い欄は null、DO の読み取りに失敗した行は error: true。" +
    "pick.kind は found (この user_tail が担当) / unconfirmed (この user_tail の種別が未記録で決められない) / " +
    "none (全アカウントが個人)。",
  inputSchema: noArgs,
  execute: async (env: Env) => {
    return await callRelay(env, "/etc-card/accounts", undefined, { method: "GET" });
  },
};

// ── get_vehicle_state_status ─────────────────────────────────────────────────

const getVehicleStateStatusArgs = z
  .object({
    comp_id: z
      .string()
      .regex(/^\d{8}$/)
      .optional()
      .describe(
        "会社 (8桁の数字)。**省略すると relay の VEHICLE_STATE_TARGETS が名指しした会社ぶん**" +
          "を返す (DTAKO_ACCOUNTS 全社ではない)",
      ),
  })
  .strict();

/**
 * 車輌動態取り込みの**直近 1 回の結末**を読む (Refs ohishi-exp/nuxt-dtako-admin#1098)。
 *
 * **この tool が要る理由は、無いことで実害が出たから。** 取得が止まったのに誰も
 * 気づけず、画面 (`dtako-logs`) の最終更新時刻から逆算するしかなかった。
 * 「取得が止まっている」のか「取得はできているが表示が古い」のかが、この 1 回の
 * 呼び出しで割れる。
 *
 * **読むだけ — 取得は起動しない** (走らせるのは `run_vehicle_state_sync`)。
 * theearth にもログインしないので**連打してよい**。
 */
export const getVehicleStateStatusTool = {
  name: "get_vehicle_state_status",
  description:
    "車輌動態 (theearth → alc の dtako_logs) 取り込みの**直近 1 回の結末**を comp ごとに " +
    "読む (Refs ohishi-exp/nuxt-dtako-admin#1098)。**読むだけ — 取得は起動せず theearth に " +
    "ログインもしない** (走らせるのは run_vehicle_state_sync)。**cron (10 分おき) が " +
    "走ったか・成功したかを後から確かめる口** — Cloudflare の cron 実行履歴は外から " +
    "読めないため、relay の DO が 1 件だけ持つ結末をここから読む。各 comp の `last` は " +
    "`{comp_id, started_at, finished_at, ok, last_success_at, vehicles, records_added, " +
    "total_records, error}`。**`vehicles` が取得できた台数、`records_added` が alc に " +
    "入った件数** で、両方が同じなら正常。**`ok:false` の回は `last_success_at` を " +
    "進めない**ので、「最後に成功したのはいつか」で無音故障を判定できる。" +
    "**`last` が null は「この DO に記録が無い」** (1 度も走っていない / DO が作り直された)。" +
    "comp_id を省略すると VEHICLE_STATE_TARGETS が名指しした会社ぶんを返す。",
  inputSchema: getVehicleStateStatusArgs,
  execute: async (env: Env, args: z.infer<typeof getVehicleStateStatusArgs>) => {
    return await callRelay(
      env,
      "/kintai-relay/vehicle-state-status",
      args.comp_id ? { comp_id: args.comp_id } : {},
    );
  },
};

// ── get_kintai_day_summaries ─────────────────────────────────────────────────

const getKintaiDaySummariesArgs = z.object({
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .describe("対象年月 (YYYY-MM)"),
  driver: z
    .string()
    .regex(/^\d{1,10}$/)
    .optional()
    .describe("乗務員CD (数字)。省略すると全乗務員"),
  comp_id: kintaiCompIdArg,
});

/**
 * GCP 側で畳んだ日別サマリ (`kintai.day_summaries`) を読む
 * (Refs ohishi-exp/rust-ichibanboshi#205 の 23)。
 *
 * **読むだけの tool。** 受け側 (`src/routes/kintai_day_summaries.rs`) に `POST` が
 * 無く、`run_kintai_recalc` の `apply` に当たる引数もここには無い — 引数は
 * `month`・`driver`・`comp_id` の 3 つだけで、この tool からは 1 行も書けない。
 *
 * `requiresScope` を持たないのは既存の read tool (`get_kosoku_events` /
 * `get_restraint_summary` 等) と揃えたため — この repo の read tool は
 * `requiresScope` を持たず、`mcp.write` は書ける tool
 * (`run_kintai_relay` / `run_kintai_recalc`) だけが要求する
 * (`src/mcp/scope.ts`: `requiresScope` 無しは常に許可)。書けないこの tool に
 * `mcp.write` と同じ強さを求めない。
 *
 * 応答は**そのまま返す**。用途はオンプレ基準 JSON (`get_timecard_diff` が使う側) との
 * **行単位**の突合で、受け側がキー (`乗務員CD|暦日|開始時刻`) も列名も基準ファイルに
 * 合わせてある。ここで件数の要約や整形を挟むと、突合スクリプトがそのまま比較できない。
 */
export const getKintaiDaySummariesTool = {
  name: "get_kintai_day_summaries",
  description:
    "GCP 側で畳んだ日別サマリ (kintai.day_summaries) を月ぶん返す " +
    "(Refs ohishi-exp/rust-ichibanboshi#205 の 23)。" +
    "**読むだけ — 1 行も書かない。** " +
    "キーは `乗務員CD|暦日|開始時刻`、値は shift_source と拘束/実働/休憩/深夜などの**分数**。" +
    "オンプレ基準 (get_kosoku_events / 拘束時間管理表) との突合を総数ではなく" +
    "**行・分単位**でやるための口で、応答は受け側の形をそのまま返す (整形も要約もしない)。" +
    "データが 0 件の月は 404 ではなく rows: 0 と空の summaries が返る。" +
    "comp_id を省略すると既定の会社。北海大運など打刻を持たない会社は fold の入力が alc だけなので、" +
    "オンプレ基準との突合 (get_kintai_diff 等) は既定の会社でしかできない。",
  inputSchema: getKintaiDaySummariesArgs,
  execute: async (env: Env, args: z.infer<typeof getKintaiDaySummariesArgs>) => {
    if (!parseYm(args.month)) throw new Error("month は YYYY-MM で指定してください");

    const q = new URLSearchParams({ month: args.month });
    if (args.driver) q.set("driver", args.driver);
    if (args.comp_id) q.set("comp_id", args.comp_id);
    return await callRelay(env, `/kintai-relay/day-summaries?${q}`, undefined, { method: "GET" });
  },
};

// ── get_kintai_alc_events ───────────────────────────────────────────────────

const getKintaiAlcEventsArgs = z.object({
  driver: z
    .string()
    .regex(/^\d{1,10}$/)
    .describe("乗務員CD (数字)"),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe("期間の初日 (JST の YYYY-MM-DD)"),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe("期間の最終日 (JST の YYYY-MM-DD、この日を含む)。初日から 62 日まで"),
  comp_id: kintaiCompIdArg,
});

/**
 * 勤怠 Worker が fold で読む **1 人ぶんの alc の行**と、そこから fold と同じ組み方で作った勤務を読む
 * (relay `GET /kintai-relay/alc-events` → 勤怠 Worker `GET /api/kintai/alc-events`、ohishi-exp/rust-ichibanboshi#400)。
 *
 * **読むだけの tool** (scope を要求しない。`get_kintai_day_summaries` と同じ)。`get_kosoku_events` は社内 MariaDB しか
 * 読まないので、打刻の無い会社 (北海大運) の勤務の組み方は、これまで theearth の画面 (ブラウザのログイン) でしか
 * 確かめられなかった。応答はそのまま返す。
 */
export const getKintaiAlcEventsTool = {
  name: "get_kintai_alc_events",
  description:
    "勤怠 Worker が fold で読む 1 人ぶんの alc (デジタコ) の行と、そこから fold と同じ組み方で作った勤務を返す " +
    "(ohishi-exp/rust-ichibanboshi#400)。**読むだけ — 1 行も書かない。theearth にもログインしない。** " +
    "応答: alc_only (打刻も社内 MariaDB の運行も持たず alc だけで勤務を組む乗務員か)・shifts[] (start/end/minutes)・" +
    "operations[] (運行NO ごとの車輌・最初と最後の時刻・行数・イベント名ごとの行数)・events[] (alc の行、運行NO つき)・" +
    "borrowed[] (写しから借りた打刻・運行の確定イベント)・warnings[]。" +
    "shifts は渡した期間の行だけで組むので、端の勤務は fold (月の読み窓) の勤務と違いうる。" +
    "get_kosoku_events は社内 MariaDB しか読まないので、北海大運など打刻の無い会社はこちらを使う。",
  inputSchema: getKintaiAlcEventsArgs,
  execute: async (env: Env, args: z.infer<typeof getKintaiAlcEventsArgs>) => {
    const q = new URLSearchParams({ driver: args.driver, from: args.from, to: args.to });
    if (args.comp_id) q.set("comp_id", args.comp_id);
    return await callRelay(env, `/kintai-relay/alc-events?${q}`, undefined, { method: "GET" });
  },
};

// ── get_kintai_diff ─────────────────────────────────────────────────────────

/**
 * オンプレ (`kosoku-daily`) と GCP (`day_summaries`) の共通 11 分数列。
 *
 * 列名はもともと両受け口で一致している (`kintai_day_summaries.rs` のモジュール docs)。
 * オンプレ側だけ `source`、GCP 側だけ `shift_source` と呼ぶので、そこだけ読み替える。
 */
const KINTAI_DIFF_MINUTE_FIELDS = [
  "restraint_minutes",
  "working_minutes",
  "break_minutes",
  "rest_minus_minutes",
  "statutory_minutes",
  "within_statutory_overtime_minutes",
  "overtime_minutes",
  "legal_holiday_minutes",
  "night_minutes",
  "overtime_night_minutes",
  "legal_holiday_night_minutes",
] as const;

type KintaiDiffMinuteField = (typeof KINTAI_DIFF_MINUTE_FIELDS)[number];

/** 突合 1 行の値 (両側とも同じ形に揃えて持つ)。 */
type KintaiDiffValue = { shift_source: unknown } & Record<KintaiDiffMinuteField, number>;

function toNumberOr0(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** GCP `day_summaries` の `{summaries: {key: {...}}}` を突合用の Map にする。 */
function gcpSummariesToMap(body: unknown): Map<string, KintaiDiffValue> {
  const out = new Map<string, KintaiDiffValue>();
  const summaries = (body as { summaries?: unknown }).summaries;
  if (!summaries || typeof summaries !== "object") return out;
  for (const [key, raw] of Object.entries(summaries as Record<string, unknown>)) {
    const r = raw as Record<string, unknown>;
    const value = { shift_source: r.shift_source } as KintaiDiffValue;
    for (const f of KINTAI_DIFF_MINUTE_FIELDS) value[f] = toNumberOr0(r[f]);
    out.set(key, value);
  }
  return out;
}

/** `onpremKosokuDailyToMap` の結果。読めたかどうかを Map の中身から切り離して持つ
 *  (空 Map だけでは「本当に 0 行」と「形が読めなかった」の区別が付かないため)。 */
interface OnpremParseResult {
  map: Map<string, KintaiDiffValue>;
  /** `drivers` 配列 (省略形) にも `days` 配列 (driver 指定形) にも当てはまらなかった。 */
  unreadable: boolean;
}

/** `days` 配列 1 人ぶんを `driver` 引きのキーで Map に足す (両形式で共有)。
 *
 * **`punches` / `parts` はここで捨てる** — 全乗務員月ぶんで punches/parts まで持ち回すと
 * Worker の CPU/メモリを無駄に食う。突合に要るのは 11 分数 + `source` + キー 3 つだけ。 */
function addOnpremDriverDays(out: Map<string, KintaiDiffValue>, driver: unknown, days: unknown[]): void {
  for (const day of days) {
    const r = day as Record<string, unknown>;
    const date = r.date;
    const start = r.start;
    if (typeof date !== "string" || typeof start !== "string") continue;
    const key = `${driver}|${date}|${start}`;
    const value = { shift_source: r.source } as KintaiDiffValue;
    for (const f of KINTAI_DIFF_MINUTE_FIELDS) value[f] = toNumberOr0(r[f]);
    out.set(key, value);
  }
}

/**
 * オンプレ `kosoku-daily` を突合用の Map にする。**応答の形が `driver` クエリの
 * 有無で変わる** (Refs ohishi-exp/nuxt-dtako-admin#599):
 *
 * - `driver` 省略 = `{drivers: [{driver, days: [...]}]}` (全乗務員)
 * - `driver` 指定 = `{driver, days: [...]}` (`drivers` が無い。単一乗務員をトップレベルに展開)
 *
 * 単一乗務員形の乗務員CD は**応答の `driver` を優先し、無ければ呼び出しに渡した
 * `requestedDriver` (MCP tool の引数) へ落とす** — 上流はほぼ必ず `driver` を
 * エコーするが、必須の保証が無いため。
 *
 * **どちらの形にも当てはまらなければ空 Map ではなく `unreadable: true` を返す。**
 * 空 Map のまま返すと「オンプレにその乗務員の行が無い」と「応答の形を読み間違えた」が
 * 呼び出し側から区別できず、両側に在る行まで `only_gcp` に化ける (#599)。
 */
function onpremKosokuDailyToMap(body: unknown, requestedDriver: string | undefined): OnpremParseResult {
  const out = new Map<string, KintaiDiffValue>();
  const b = body as { drivers?: unknown; driver?: unknown; days?: unknown };
  if (Array.isArray(b.drivers)) {
    for (const d of b.drivers) {
      const driver = (d as { driver?: unknown }).driver;
      const days = (d as { days?: unknown }).days;
      if (!Array.isArray(days)) continue;
      addOnpremDriverDays(out, driver, days);
    }
    return { map: out, unreadable: false };
  }
  if (Array.isArray(b.days)) {
    const driver = b.driver ?? requestedDriver;
    addOnpremDriverDays(out, driver, b.days);
    return { map: out, unreadable: false };
  }
  return { map: out, unreadable: true };
}

/** `driver|date|start` キーから乗務員CD (先頭要素) を取り出す。 */
function driverOfKey(key: string): string {
  return key.slice(0, key.indexOf("|"));
}

/** キーは常に `gcpSummariesToMap` / `onpremKosokuDailyToMap` が組んだ 3 要素なので、
 *  分解結果が欠けることはない。 */
function keyToRow(key: string): { driver_cd: string; date: string; start: string } {
  const [driver_cd, date, ...rest] = key.split("|");
  return { driver_cd: driver_cd as string, date: date as string, start: rest.join("|") };
}

/** カテゴリごとの上限。500 は `get_rest_diff` と同じ既定に揃えた。 */
const KINTAI_DIFF_MAX_ITEMS = 500;

/** 1 カテゴリぶんを `max_items` で切り、`total`/`capped` を添えて返す。黙って切らない。 */
function capCategory<T>(items: T[]): { total: number; capped: boolean; items: T[] } {
  return {
    total: items.length,
    capped: items.length > KINTAI_DIFF_MAX_ITEMS,
    items: items.slice(0, KINTAI_DIFF_MAX_ITEMS),
  };
}

const getKintaiDiffArgs = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("対象年月 (YYYY-MM)"),
    driver: z
      .string()
      .regex(/^\d{1,10}$/)
      .optional()
      .describe("乗務員CD (数字)。省略すると全乗務員"),
  })
  .strict();

export const getKintaiDiffTool = {
  name: "get_kintai_diff",
  description:
    "オンプレ基準の kosoku-daily (勤怠 Worker の `/api/kintai/kosoku-daily`) と GCP " +
    "(`kintai.day_summaries`、`get_kintai_day_summaries` と同じ値) の日別サマリを " +
    "`乗務員CD|暦日|開始時刻` キーで突き合わせ、**ずれている行だけを名指しで返す**。" +
    "**GET 2 本を叩いて突き合わせるだけ** — 1 バイトも書かない。" +
    "ずれは 4 つに分ける: only_gcp (GCPにしか無い) / " +
    "only_onprem_driver0 (オンプレにしか無く乗務員CD=0。GCPが意図的に除外しているので" +
    "「欠け」ではない) / only_onprem_other (オンプレにしか無く乗務員CD≠0。こちらが本当の欠け) / " +
    "value_diff_restraint_match (値が違うが restraint_minutes は一致) / " +
    "value_diff_restraint_mismatch (restraint_minutes も違う)。" +
    "各カテゴリ items は " +
    String(KINTAI_DIFF_MAX_ITEMS) +
    " 件で切るが、total は切る前の総数 (capped で切れたかが分かる)。" +
    "**どちら側が古いかは判定しない** — 休憩/休息の伸び縮みは双方向に起きるため、" +
    "件数や長さだけで古い側を決めると外れる (実例あり)。古い側の特定は取り直しの結果で判断すること。" +
    "**GCP が畳み直し待ち (stale) のときは、ここに出る差が入力のずれではなく単なる未反映のこともある** — " +
    "stale かどうかは `run_kintai_recalc` を `apply` 省略で叩いて別途確認すること " +
    "(この tool 自身は version の一致/不一致を主張しない)。" +
    "**オンプレ応答は driver 指定の有無で形が変わる** (省略時 `{drivers:[...]}` / 指定時 " +
    "`{driver, days:[...]}` で `drivers` が無い) — 両方読む。`onprem_unreadable` が true なら " +
    "どちらの形にも当てはまらず読めなかったということで、onprem_rows: 0 は " +
    "「本当に 0 行」ではないので only_gcp を「GCP にしか無い」と解釈しないこと。",
  inputSchema: getKintaiDiffArgs,
  execute: async (env: Env, args: z.infer<typeof getKintaiDiffArgs>) => {
    if (!parseYm(args.month)) throw new Error("month は YYYY-MM で指定してください");

    const relay = env.SCRAPER_RELAY;
    if (!relay) throw new Error("SCRAPER_RELAY binding が未設定です");
    const secret = await resolveSecretBinding(env.INTERNAL_SHARED_SECRET);
    if (!secret) throw new Error("INTERNAL_SHARED_SECRET が未設定です");

    const gcpQuery = new URLSearchParams({ month: args.month });
    if (args.driver) gcpQuery.set("driver", args.driver);
    const onpremQuery =
      `/api/kintai/kosoku-daily?month=${encodeURIComponent(args.month)}` +
      (args.driver ? `&driver=${encodeURIComponent(args.driver)}` : "");

    // ★ callRelay へは寄せない — オンプレ側と Promise.all で並べるため、
    // JSON ではなく**生の `Response`** が要る (callRelay は JSON.parse 済みを返す)。
    const [gcpRes, onpremBody] = await Promise.all([
      relay.fetch(`https://relay.internal/kintai-relay/day-summaries?${gcpQuery}`, {
        headers: { "X-Alc-Proxy-Secret": secret },
      }),
      fetchIchibanJson(env, onpremQuery),
    ]);
    const gcpText = await gcpRes.text();
    if (!gcpRes.ok) throw new Error(`relay: status ${gcpRes.status}: ${gcpText.slice(0, 200)}`);
    let gcpBody: unknown;
    try {
      gcpBody = JSON.parse(gcpText);
    } catch {
      throw new Error(`relay: parse failed: ${gcpText.slice(0, 200)}`);
    }

    const gcp = gcpSummariesToMap(gcpBody);
    const onpremParsed = onpremKosokuDailyToMap(onpremBody, args.driver);
    const onprem = onpremParsed.map;

    const onlyGcp: Array<{ driver_cd: string; date: string; start: string; gcp: KintaiDiffValue }> = [];
    const onlyOnpremDriver0: Array<{
      driver_cd: string;
      date: string;
      start: string;
      onprem: KintaiDiffValue;
    }> = [];
    const onlyOnpremOther: Array<{
      driver_cd: string;
      date: string;
      start: string;
      onprem: KintaiDiffValue;
    }> = [];
    const restraintMatch: Array<{
      driver_cd: string;
      date: string;
      start: string;
      diff_fields: KintaiDiffMinuteField[];
      gcp: KintaiDiffValue;
      onprem: KintaiDiffValue;
    }> = [];
    const restraintMismatch: typeof restraintMatch = [];

    for (const [key, g] of gcp) {
      const o = onprem.get(key);
      const row = keyToRow(key);
      if (!o) {
        onlyGcp.push({ ...row, gcp: g });
        continue;
      }
      const diffFields = KINTAI_DIFF_MINUTE_FIELDS.filter((f) => g[f] !== o[f]);
      if (diffFields.length === 0) continue;
      const bucket = g.restraint_minutes === o.restraint_minutes ? restraintMatch : restraintMismatch;
      bucket.push({ ...row, diff_fields: diffFields, gcp: g, onprem: o });
    }
    for (const [key, o] of onprem) {
      if (gcp.has(key)) continue;
      const row = keyToRow(key);
      (driverOfKey(key) === "0" ? onlyOnpremDriver0 : onlyOnpremOther).push({ ...row, onprem: o });
    }

    return {
      month: args.month,
      driver: args.driver ?? null,
      gcp_rows: gcp.size,
      onprem_rows: onprem.size,
      onprem_unreadable: onpremParsed.unreadable,
      only_gcp: capCategory(onlyGcp),
      only_onprem_driver0: capCategory(onlyOnpremDriver0),
      only_onprem_other: capCategory(onlyOnpremOther),
      value_diff_restraint_match: capCategory(restraintMatch),
      value_diff_restraint_mismatch: capCategory(restraintMismatch),
      note:
        "どちら側が古いかはこの tool では判定しない。GCP が stale (畳み直し待ち) の場合、" +
        "ここに出る差が未反映なだけのことがある — run_kintai_recalc を apply 省略で叩いて確認すること。" +
        (onpremParsed.unreadable
          ? " **onprem_unreadable: true — オンプレ応答の形が読めなかった** " +
            "(drivers 配列も driver 指定形の days 配列も無かった)。onprem_rows: 0 は " +
            "「本当に 0 行」ではなく「読めなかった」なので、この結果の only_gcp を " +
            "「GCP にしか無い」と解釈しないこと。"
          : ""),
    };
  },
} satisfies ToolEntry<typeof getKintaiDiffArgs>;

// ===== get_ichiban_costs / get_ichiban_sales =================================
//
// 一番星 (rust-ichibanboshi) の **経費明細 / 売上明細** を読む 2 本 (Refs #760)。
// 粗利タブ (`app/utils/margin.ts`) が画面で組み立てている材料を、集計される前の
// **生の行**として出すのが目的 — 「この車輌の直課経費が多いのは何の区分か」を
// 画面のフィルタに縛られずに数えるため。
//
// **行は pass-through で返す。** ここでフィールドを選ぶと、上流が足した列
// (`remarks` / `vendor_name` / `entered_date` 等) が静かに落ちる。tool が足すのは
// 集計 (`summary`) だけで、行そのものは上流の形を変えない。

/** 日付 (YYYY-MM-DD)。暦としての妥当性は上流に任せる (既存 tool と同じ扱い)。 */
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 車輌C / 乗務員CD (数字)。車番は実務上 4 桁だが桁を決め打ちしない
 *  (`COMP_ID_PATTERN` と同じ判断 — 上流は完全一致で引くだけ)。 */
const ICHIBAN_CODE_RE = /^\d{1,10}$/;

/** 上流が `limit` 未指定のときに返す最大件数 (rust-ichibanboshi の default 500)。
 *  ここに達したら**黙って切られている**ので `summary.truncated` で表に出す。 */
const ICHIBAN_DEFAULT_LIMIT = 500;

/** `row[key]` を安全に読む (上流の行は pass-through なので型を仮定しない)。 */
function fieldOf(row: unknown, key: string): unknown {
  return typeof row === "object" && row !== null
    ? (row as Record<string, unknown>)[key]
    : undefined;
}
/** 数値フィールド。欠け・型違いは 0 に倒す (集計が NaN で全滅するのを避ける)。 */
function numField(row: unknown, key: string): number {
  const v = fieldOf(row, key);
  return typeof v === "number" ? v : 0;
}
/** 文字列フィールド。欠け・型違いは空文字 (集計キーとして使うため null を混ぜない)。 */
function strField(row: unknown, key: string): string {
  const v = fieldOf(row, key);
  return typeof v === "string" ? v : "";
}
/** 上流応答 `{ source_table, data: Row[] }` の `data`。形が違えば空配列。 */
function ichibanRows(parsed: unknown): unknown[] {
  const data = fieldOf(parsed, "data");
  return Array.isArray(data) ? data : [];
}
/** 上流の default limit に達している = 切られている疑い。 */
function truncatedAt(rows: unknown[]): boolean {
  return rows.length >= ICHIBAN_DEFAULT_LIMIT;
}
/** Map の値をキー昇順で配列にする (応答を決定的にするため)。 */
function sortedByKey<T>(map: Map<string, T>): T[] {
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
}
/** `from`/`to` に、値のある絞り込みだけを足したクエリ文字列を組む。 */
function ichibanRangeQuery(
  path: string,
  from: string,
  to: string,
  filters: Record<string, string | undefined>,
): string {
  const qs = new URLSearchParams({ from, to });
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined) qs.set(key, value);
  }
  return `${path}?${qs.toString()}`;
}
/** 期間だけの全社スキャンを拒む (上流にとって重く、読む側も使い道が無い)。 */
function requireVehicleOrDriver(args: { vehicle?: string; driver?: string }): void {
  if (!args.vehicle && !args.driver) {
    throw new Error(
      "vehicle (車輌C) か driver (乗務員CD) のどちらかは必須です " +
        "— 期間だけの全社ぶんは重いので受け付けません",
    );
  }
}

const getIchibanCostsArgs = z
  .object({
    from: z.string().regex(YMD_RE).describe("運行年月日の下限 (YYYY-MM-DD、**含む**)"),
    to: z
      .string()
      .regex(YMD_RE)
      .describe("運行年月日の上限 (YYYY-MM-DD、**含まない** — 半開区間。月なら翌月1日)"),
    vehicle: z
      .string()
      .regex(ICHIBAN_CODE_RE)
      .optional()
      .describe("車輌C (車番。実務上 4 桁)。driver とどちらか必須"),
    driver: z
      .string()
      .regex(ICHIBAN_CODE_RE)
      .optional()
      .describe("乗務員CD。vehicle とどちらか必須"),
    kind: z
      .string()
      .regex(/^\d{2}$/)
      .optional()
      .describe("経費種別C (2桁。燃料 01 / 通行料 04 等)。省略すると全区分"),
  })
  .strict();

export const getIchibanCostsTool = {
  name: "get_ichiban_costs",
  description:
    "一番星 (販売管理) の**経費明細**を、期間 × 車輌 or 乗務員で**行のまま**返す (Refs #760)。" +
    "粗利タブ (/margin) が経費として引いているのと同じ口 (`GET /api/costs/vehicle-daily`) なので、" +
    "「直課経費が多いのはどの区分・どの日か」を画面のフィルタ抜きで数えられる。" +
    "**行 (`rows`) は上流の pass-through** — 列が増えたらそのまま増える。tool が足すのは `summary` だけ。" +
    "**`amount` は税抜金額**、**`diesel_tax` (軽油引取税) は `amount` に含まれない別立て**で、" +
    "実額は `amount + diesel_tax` (粗利タブの `costYen` と同じ。燃料以外はふつう 0)。" +
    "`summary` は `amount` と `diesel_tax` を**別々に**合計するので、突合するときは足してから比べること。" +
    "**`is_fixed` は `固定経費K == \"1\"`** (保険料・リース等の月極め) — 運行に紐づかないため、" +
    "粗利タブはこれを走行距離の比で按分している (運行単位に素直に足すと 1 運行だけが赤くなる)。" +
    "**粗利タブは `01 燃料ｵｲﾙ代` / `08 給与(人件費)` / `11 賞与・調整金` / `15 アドブルー` を粗利の経費から除いている** " +
    "(燃料系は走行距離から出し、人件費は運行手当と二重になるため)。画面の粗利と突き合わせるなら " +
    "`summary.by_kind` からこの 4 区分を引くこと。" +
    "`vehicle` / `driver` は**どちらか必須** (期間だけの全社スキャンは拒否)。`to` は**含まない**半開区間。" +
    "上流は limit 未指定で **500 件**で切るので、`summary.truncated` が true なら期間を割って引き直すこと。",
  inputSchema: getIchibanCostsArgs,
  execute: async (env: Env, args) => {
    requireVehicleOrDriver(args);
    const parsed = await fetchIchibanWorkerJson(
      env.ICHIBAN_DB,
      ICHIBAN_WORKER,
      ichibanRangeQuery("/api/costs/vehicle-daily", args.from, args.to, {
        vehicle: args.vehicle,
        driver: args.driver,
        kind: args.kind,
      }),
    );
    const rows = ichibanRows(parsed);

    interface KindAgg {
      cost_kind: string;
      cost_kind_name: string;
      amount: number;
      diesel_tax: number;
      rows: number;
    }
    interface DateAgg {
      date: string;
      amount: number;
      diesel_tax: number;
      rows: number;
    }
    const byKind = new Map<string, KindAgg>();
    const byDate = new Map<string, DateAgg>();
    let totalAmount = 0;
    let totalDieselTax = 0;
    let fixedAmount = 0;

    for (const row of rows) {
      const amount = numField(row, "amount");
      const dieselTax = numField(row, "diesel_tax");
      totalAmount += amount;
      totalDieselTax += dieselTax;
      // `is_fixed` は上流が bool 化済み。真偽が読めない行は変動費側に倒す。
      if (fieldOf(row, "is_fixed") === true) fixedAmount += amount;

      const kind = strField(row, "cost_kind");
      const kindAgg = byKind.get(kind) ?? {
        cost_kind: kind,
        cost_kind_name: strField(row, "cost_kind_name"),
        amount: 0,
        diesel_tax: 0,
        rows: 0,
      };
      kindAgg.amount += amount;
      kindAgg.diesel_tax += dieselTax;
      kindAgg.rows += 1;
      byKind.set(kind, kindAgg);

      const date = strField(row, "operation_date");
      const dateAgg = byDate.get(date) ?? { date, amount: 0, diesel_tax: 0, rows: 0 };
      dateAgg.amount += amount;
      dateAgg.diesel_tax += dieselTax;
      dateAgg.rows += 1;
      byDate.set(date, dateAgg);
    }

    return {
      source_table: fieldOf(parsed, "source_table") ?? null,
      from: args.from,
      to: args.to,
      vehicle: args.vehicle ?? null,
      driver: args.driver ?? null,
      kind: args.kind ?? null,
      rows,
      summary: {
        rows: rows.length,
        total_amount: totalAmount,
        total_diesel_tax: totalDieselTax,
        fixed_amount: fixedAmount,
        by_kind: sortedByKey(byKind),
        by_date: sortedByKey(byDate),
        truncated: truncatedAt(rows),
      },
    };
  },
} satisfies ToolEntry<typeof getIchibanCostsArgs>;

const getIchibanSalesArgs = z
  .object({
    from: z.string().regex(YMD_RE).describe("売上年月日の下限 (YYYY-MM-DD、**含む**)"),
    to: z
      .string()
      .regex(YMD_RE)
      .describe("売上年月日の上限 (YYYY-MM-DD、**含まない** — 半開区間)"),
    vehicle: z
      .string()
      .regex(ICHIBAN_CODE_RE)
      .optional()
      .describe("車輌C (車番)。driver とどちらか必須"),
    driver: z
      .string()
      .regex(ICHIBAN_CODE_RE)
      .optional()
      .describe("乗務員CD。vehicle とどちらか必須"),
  })
  .strict();

export const getIchibanSalesTool = {
  name: "get_ichiban_sales",
  description:
    "一番星 (販売管理) の**売上明細**を、期間 × 車輌 or 乗務員で**行のまま**返す (Refs #760)。" +
    "粗利タブ (/margin) が売上として引いているのと同じ口 (`GET /api/sales/vehicle-daily`)。" +
    "**行 (`rows`) は上流の pass-through**、tool が足すのは `summary` だけ。" +
    "**`driver` (乗務員CD) で引くと、その乗務員が別の車番で走った日の売上も入る。" +
    "`vehicle` (車番) で引くと、その日の明細がまるごと落ちる**" +
    " — デジタコを積んでいない車輌等に売上が載ることがあるため (粗利タブと同じ注意、Refs #741)。" +
    "`amount` は税抜で、自車/傭車のどちらを使うかは上流が `is_subcontracted` で選択済み。" +
    "**`request_kind` (請求K)** は `\"0\"` 通常運送 / `\"1\"` 請求のみ (運送を伴わない請求行) / " +
    "`\"2\"` 非請求 (車輌収支用の按分行)。**`\"1\"` と `\"2\"` は同じ荷の表裏になりうるので、" +
    "車輌ごとの収支に両方足すと二重計上になる** (走っていないのは `\"1\"` の方)。" +
    "`vehicle` / `driver` は**どちらか必須**。`to` は**含まない**半開区間。" +
    "上流は limit 未指定で **500 件**で切るので、`summary.truncated` が true なら期間を割って引き直すこと。",
  inputSchema: getIchibanSalesArgs,
  execute: async (env: Env, args) => {
    requireVehicleOrDriver(args);
    const parsed = await fetchIchibanWorkerJson(
      env.ICHIBAN_DB,
      ICHIBAN_WORKER,
      ichibanRangeQuery("/api/sales/vehicle-daily", args.from, args.to, {
        vehicle: args.vehicle,
        driver: args.driver,
      }),
    );
    const rows = ichibanRows(parsed);

    const byDate = new Map<string, { date: string; amount: number; rows: number }>();
    const byRequestKind = new Map<string, { request_kind: string; amount: number; rows: number }>();
    let totalAmount = 0;

    for (const row of rows) {
      const amount = numField(row, "amount");
      totalAmount += amount;

      const date = strField(row, "sale_date");
      const dateAgg = byDate.get(date) ?? { date, amount: 0, rows: 0 };
      dateAgg.amount += amount;
      dateAgg.rows += 1;
      byDate.set(date, dateAgg);

      // 上流が `request_kind` を持たない (列が消えた/古い) ときは by_request_kind ごと出さない
      // — 空の区分に全額が寄って「全部が通常運送」に見えるのを避ける。
      const requestKind = strField(row, "request_kind");
      if (requestKind !== "") {
        const kindAgg = byRequestKind.get(requestKind) ?? {
          request_kind: requestKind,
          amount: 0,
          rows: 0,
        };
        kindAgg.amount += amount;
        kindAgg.rows += 1;
        byRequestKind.set(requestKind, kindAgg);
      }
    }

    return {
      source_table: fieldOf(parsed, "source_table") ?? null,
      from: args.from,
      to: args.to,
      vehicle: args.vehicle ?? null,
      driver: args.driver ?? null,
      rows,
      summary: {
        rows: rows.length,
        total_amount: totalAmount,
        by_date: sortedByKey(byDate),
        ...(byRequestKind.size > 0 ? { by_request_kind: sortedByKey(byRequestKind) } : {}),
        truncated: truncatedAt(rows),
      },
    };
  },
} satisfies ToolEntry<typeof getIchibanSalesArgs>;

// ===== get_ichiban_columns ===================================================

/** 列一覧を引く上流の表。上流 (`/api/schema/columns`) はこの 1 表しか許さない。 */
const ICHIBAN_COLUMNS_TABLE = "運転日報明細";

const getIchibanColumnsArgs = z.object({}).strict();

export const getIchibanColumnsTool = {
  name: "get_ichiban_columns",
  description:
    "一番星 (販売管理) の 運転日報明細 の列の一覧 (INFORMATION_SCHEMA.COLUMNS) を返す。" +
    "行のデータは返さない。上流はこの 1 表だけを許す。" +
    "列ごとの `column_name` / `data_type` / `is_nullable` / `max_length` は上流の pass-through。" +
    "read-only (`GET /api/schema/columns`)。",
  inputSchema: getIchibanColumnsArgs,
  execute: async (env: Env) => {
    const parsed = await fetchIchibanWorkerJson(
      env.ICHIBAN_DB,
      ICHIBAN_WORKER,
      `/api/schema/columns?table=${encodeURIComponent(ICHIBAN_COLUMNS_TABLE)}`,
    );
    // 上流は包まない素の配列を返す (`{ source_table, data }` ではない)。表名は上流に無いので定数。
    return {
      source_table: ICHIBAN_COLUMNS_TABLE,
      columns: Array.isArray(parsed) ? parsed : [],
    };
  },
} satisfies ToolEntry<typeof getIchibanColumnsArgs>;

// ===== get_ichiban_leave_days ================================================

const getIchibanLeaveDaysArgs = z
  .object({
    from: z.string().regex(YMD_RE).describe("下限 (YYYY-MM-DD、**含む**)"),
    to: z
      .string()
      .regex(YMD_RE)
      .describe("上限 (YYYY-MM-DD、**含む**)。from〜to は最大 92 日 (超えると上流が 400)"),
  })
  .strict();

export const getIchibanLeaveDaysTool = {
  name: "get_ichiban_leave_days",
  description:
    "一番星 (販売管理) の休暇入力の行 (運転日報明細の休暇の品名) を期間で返す。" +
    "休暇申請 (rust-leave-worker) が読むのと同じ口。" +
    "各行に行 ID (管理年月日-管理C) と最終更新 (last_updated、空は null)。" +
    "from〜to は両端を含み最大 92 日。read-only (`GET /api/leave/days`)。" +
    "行は上流の pass-through、tool が足すのは `summary` (last_updated が null の行数など) だけ。",
  inputSchema: getIchibanLeaveDaysArgs,
  execute: async (env: Env, args) => {
    const parsed = await fetchIchibanWorkerJson(
      env.ICHIBAN_DB,
      ICHIBAN_WORKER,
      ichibanRangeQuery("/api/leave/days", args.from, args.to, {}),
    );
    // 上流は素の配列 or `{ data: [...] }` のどちらでも読めるようにしておく。
    const rows = Array.isArray(parsed) ? parsed : ichibanRows(parsed);

    const byItem = new Map<
      string,
      { item_name: string; rows: number; null_last_updated: number }
    >();
    let nullLastUpdated = 0;
    for (const row of rows) {
      const isNull = fieldOf(row, "last_updated") == null;
      if (isNull) nullLastUpdated += 1;
      const itemName = strField(row, "item_name");
      const agg = byItem.get(itemName) ?? { item_name: itemName, rows: 0, null_last_updated: 0 };
      agg.rows += 1;
      if (isNull) agg.null_last_updated += 1;
      byItem.set(itemName, agg);
    }

    return {
      from: args.from,
      to: args.to,
      rows,
      summary: {
        rows: rows.length,
        null_last_updated: nullLastUpdated,
        by_item_name: sortedByKey(byItem),
      },
    };
  },
} satisfies ToolEntry<typeof getIchibanLeaveDaysArgs>;

// ===== get_kushiro_branch_estimate ===========================================

/**
 * 帯広の乗務員 5 名 (オーナー 2026-08-23 の比較基準)。**この試算そのものには使わず**、
 * 一番星の売上と突き合わせて「対象便がその乗務員たちの期間売上のどれくらいか」を
 * 出すためだけに使う。
 */
const OBIHIRO_DRIVER_CDS: readonly string[] = ["1412", "1587", "1656", "1732", "1742"];

/** 対象運行の上限。**超えたら期間を割って呼び直す** — 黙って切り詰めない。 */
const KUSHIRO_ESTIMATE_MAX_OPERATIONS = 500;

/** 一番星の経費区分 `08 給与(人件費)`。粗利タブが粗利の経費から外している区分
 *  (運行手当と二重になるため) で、**人件費の実績はここにある**。 */
const ICHIBAN_LABOR_COST_KIND = "08";

/**
 * 所属がマスタに無いときに最低賃金を引く都道府県の既定 = **北海道**。
 *
 * **釧路営業所は実在しない**ので、社員マスタ由来の `branchToPrefecture` には
 * 未来永劫載らない。最低賃金は**就業地の県**で決まるので、県が分かれば額は引ける —
 * 帯広も釧路もどちらも北海道なので、会社の所在都道府県をそのまま既定にする。
 * **額 (円) は定数にしない**方針はそのまま — ここで決めているのは県の名前だけで、
 * 額は R2 の min-wage マスタ (厚労省の一覧の取り込み結果) から引く。
 * 引数 `prefecture` で上書きできる。
 */
const DEFAULT_MIN_WAGE_PREFECTURE = "北海道";

const latLngArgs = z.object({ lat: z.number(), lng: z.number() }).strict();

const kushiroLegArgs = z
  .object({
    seq: z.number().int().describe("便の順番 (1 始まり)"),
    originCity: z.string().describe("積地。**住所そのまま可** (`北海道釧路市西港1-98-41`)"),
    destCity: z.string().describe("卸地。**住所そのまま可** (`北海道川上郡標茶町多和`)"),
    salesYen: z.number(),
    allowanceYen: z.number().describe("運行手当 (便あたり定額)"),
    haulKm: z.number().describe("売上走行km (積み → その便の最後の降し)"),
    deadheadKm: z.number().describe("**その便に割り付いた回送km** (その便へ向かう移動 + 最終便の帰庫)"),
    loadPoint: latLngArgs.nullish().describe("積地の実測 GPS。取れなければ null (**0 に倒さない**)"),
    unloadPoint: latLngArgs.nullish().describe("卸地の実測 GPS。取れなければ null"),
    haulSec: z.number().nullish().describe("売上走行の実測秒。読めなければ null"),
    deadheadSec: z.number().nullish().describe("回送の実測秒 (approachSec + tailSec)。読めなければ null"),
  })
  .strict();

const kushiroOperationArgs = z
  .object({
    unkoNo: z.string().optional().describe("運行NO (追跡用。計算には使わない)"),
    driverName: z.string().describe("乗務員名。`drivers[]` の行のキー"),
    legs: z.array(kushiroLegArgs).describe("その運行の便 (**釧路積み以外・道東卸し以外も入れてよい** — tool が絞る)"),
    // 以下 3 つは**この tool は読まない**。画面 (/profit/margin) の運行ペイロードや
    // 共有 fixture をそのまま貼れるように受け付けるだけ (組み直しは便に割り付いた
    // 回送km と便ごとの GPS しか見ない)。
    kmBreakdown: z
      .object({
        preLoadKm: z.number(),
        haulKm: z.number(),
        betweenKm: z.number(),
        postUnloadKm: z.number(),
        otherKm: z.number(),
      })
      .strict()
      .optional()
      .describe("運行単位の km 内訳。**この tool は読まない** (そのまま貼れるように受けるだけ)"),
    firstLoadPoint: latLngArgs.nullish().describe("最初の積地の GPS。**この tool は読まない**"),
    lastUnloadPoint: latLngArgs.nullish().describe("最後の卸地の GPS。**この tool は読まない**"),
  })
  .strict();

const getKushiroBranchEstimateArgs = z
  .object({
    company: z
      .string()
      .regex(COMP_ID_PATTERN)
      .describe("会社コード。**最低賃金マスタ (R2) を引くためだけ**に使う"),
    from: z.string().regex(YMD_RE).describe("対象期間の下限 (YYYY-MM-DD、**含む**)。最低賃金はこの月で引く"),
    to: z
      .string()
      .regex(YMD_RE)
      .describe("対象期間の上限 (YYYY-MM-DD、**含まない** — 半開区間。月なら翌月1日)"),
    operations: z
      .array(kushiroOperationArgs)
      .min(1)
      .max(KUSHIRO_ESTIMATE_MAX_OPERATIONS)
      .describe(
        "対象期間の運行。**必須** — この worker から運行一覧を引く口が無いため " +
          "(理由は tool の説明を参照)。`tests/fixtures/kushiro-loading/doto-operations-2026-07.json` と同じ形。",
      ),
    driver: z
      .array(z.string().regex(ICHIBAN_CODE_RE))
      .min(1)
      .max(20)
      .optional()
      .describe(`一番星の売上と突き合わせる乗務員CD。省略時は帯広 5 名 (${OBIHIRO_DRIVER_CDS.join(",")})`),
    depot: z
      .enum(DEPOT_KEYS as [string, ...string[]])
      .optional()
      .describe(
        "本命として読む営業所。既定 kushiro。**回送km・拘束時間・換算時給・最低賃金差・" +
          "感度分析・損益分岐はすべて両営業所ぶん返る**ので、この引数が実際に効くのは " +
          "`depot_lat` / `depot_lng` でどちらの座標を差し替えるかだけ。",
      ),
    depot_lat: z.number().optional().describe("`depot` の緯度を上書き (正式所在地が決まったとき用)。lng と対で指定"),
    depot_lng: z.number().optional().describe("`depot` の経度を上書き。lat と対で指定"),
    dest_area: z
      .enum(DEST_AREAS)
      .optional()
      .describe("卸地の絞り込み。既定 doto (道東卸しだけ) / all で釧路積みぜんぶ"),
    legs_per_day: z
      .number()
      .positive()
      .optional()
      .describe(
        "**1 日に何便まわすか** (組み直しは日帰りなので 1 運行 = 1 日)。" +
          "**省略時は実測の分布の平均** (定数で埋めない)。応答の `legs_per_day.source` で " +
          "`measured` / `given` のどちらだったか分かる。**これは固定の想定値ではなく変数** — " +
          "`sensitivity[]` で複数点を同時に見ること。",
      ),
    sensitivity_legs_per_day: z
      .array(z.number().positive())
      .min(1)
      .max(12)
      .optional()
      .describe(
        "感度分析で並べる 便/日 の候補。省略時は **1 / 実測平均 / 2 / 3** の 4 点。" +
          "昇順・重複除去して返す。",
      ),
    legs_per_driver_month: z
      .number()
      .positive()
      .optional()
      .describe(`乗務員 1 名あたりの月間**便数**の上限。省略時 ${DEFAULT_LEGS_PER_DRIVER_MONTH} (帯広実績 284 便 ÷ 5 名)`),
    runs_per_driver_month: z
      .number()
      .positive()
      .optional()
      .describe(
        "乗務員 1 名あたりの月間**運行数 (稼働日数)** の上限。省略時 18.2 (帯広実績 91 運行 ÷ 5 名)。" +
          "**便/日 が必要乗務員数に効くのはこちら** — 便だけで数えると便/日 を変えても人数が動かない。",
      ),
    monthly_labor_cost_yen: z
      .number()
      .optional()
      .describe(
        "乗務員 1 名あたりの月間人件費。**省略時は一番星の経費区分 `08 給与(人件費)` を " +
          "`from`〜`to` × `driver` で引いて 1 名あたりに均す** (実績から取る。定数で埋めない)。" +
          "`sales_cross_check: false` で上流を止めているときは引けないので、損益分岐は出さない。",
      ),
    branch: z
      .string()
      .optional()
      .describe("最低賃金を引く所属名。既定 `釧路営業所`。**実在しない営業所はマスタに無い**ので、その場合は `prefecture` で引く"),
    prefecture: z
      .string()
      .min(1)
      .optional()
      .describe(
        "`branch` が最低賃金マスタの branch→都道府県表に無いときに使う都道府県。" +
          `既定 ${DEFAULT_MIN_WAGE_PREFECTURE} (会社の所在都道府県)。**額ではなく県の名前だけ**を決める引数で、` +
          "額は R2 の min-wage マスタから引く。どの経路で県が決まったかは `min_wage.prefecture_source` に載る",
      ),
    assumed_monthly_wage_yen: z
      .number()
      .optional()
      .describe("換算時給の分子。**省略時は対象便の運行手当の合計** (= 手当のみの下限)"),
    km_per_liter: z.number().optional().describe("燃費。`yen_per_liter` と対で渡すと差km の燃料代を別立てで出す"),
    yen_per_liter: z.number().optional().describe("軽油単価。`km_per_liter` と対"),
    sales_cross_check: z
      .boolean()
      .optional()
      .describe("一番星の売上と突き合わせるか。既定 true。**false にすると上流を 1 回も叩かない** (完全オフライン)"),
  })
  .strict();

/** `RebuildTotals` を応答用の snake_case に落とす (行と summary で同じ形にする)。 */
function kushiroTotalsJson(totals: RebuildTotals, legsPerRun: number | null) {
  const n = legsPerRun;
  const rebuilt = (depot: DepotKey) => (n === null ? null : rebuiltDeadheadKm(totals, depot, n));
  return {
    legs: totals.legs,
    sales_yen: totals.salesYen,
    allowance_yen: totals.allowanceYen,
    haul_km: totals.haulKm,
    measured_deadhead_km: totals.deadheadKm,
    estimated_legs: totals.estimatedLegs,
    missing_legs: totals.missingLegs,
    /** `estimated_legs` のうち、卸地を運行終了の位置で代用した便 (Refs #760 の 38)。 */
    substituted_unload_legs: totals.substitutedUnloadLegs,
    comparable_measured_deadhead_km: totals.comparableDeadheadKm,
    rebuilt_deadhead_km: { obihiro: rebuilt("obihiro"), kushiro: rebuilt("kushiro") },
    rebuilt_minus_measured_km:
      n === null ? null : rebuiltDeadheadKm(totals, "kushiro", n)! - totals.comparableDeadheadKm,
    depot_diff_km: n === null ? null : rebuiltDepotDiffKm(totals, "obihiro", "kushiro", n),
  };
}

export const getKushiroBranchEstimateTool = {
  name: "get_kushiro_branch_estimate",
  description:
    "**釧路営業所 (実在しない・暫定) の試算**を検算するための tool (Refs #760 の 34)。" +
    "積地 = 釧路 かつ 卸地 = 道東 (標茶・別海 等) の便を切り出し、**釧路市役所を起終点とする " +
    "新しい運行として組み直したときの回送km・拘束時間・換算時給**を、帯広営業所で同じように " +
    "組み直した場合と並べて返す。**応答の `estimated` は常に true — これは実績ではない。**\n" +
    "**なぜ営業所の差し替えではなく『組み直し』か**: 本番 2026-07 の対象 38 便は 23 運行すべてが " +
    "道東卸しと十勝卸しの混在運行で、道東だけで閉じた運行が 1 本も無い。既存の運行の起終点を " +
    "差し替えるモデルでは 1 便も動かせない。\n" +
    "**`operations` は必須** — この worker から『その月の運行一覧』を引く口が無いため " +
    "(上流は R2 / dtako-scraper-relay / rust-ichibanboshi の 3 つだけで、運行一覧は " +
    "rust-alc-api 直 fetch = 画面側の経路)。便の積地・卸地・売上・手当・km・GPS を呼び出し側が渡す。" +
    "画面 (/profit/margin) が出したのと同じ入力を渡せば、**画面と同じ数字が出ることを確かめられる** " +
    "(`tests/fixtures/kushiro-loading/doto-operations-2026-07.json` がその形の実例)。\n" +
    "**回送km・拘束時間・換算時給・最低賃金との差・感度分析・損益分岐は、すべて " +
    "`{ obihiro, kushiro }` の両営業所ぶん返る** — オーナーの要件が「帯広の乗務員を基準に " +
    "比較」なので、1 回の呼び出しで両側が並ぶ。`depot` は本命のラベルと座標上書きの対象を " +
    "決めるだけで、片側しか返らない値は無い。**実測 (`measured_*`) は組み直し前の話なので " +
    "どちらの営業所でも同じ値**で、営業所で変わるのは `rebuilt_*` だけ。\n" +
    "**距離は直線 (haversine)**。道なりではないので実距離は必ずこれ以上。" +
    "**営業所どうしの差 (`depot_diff_km`) は両側とも推定**なので引き算してよいが、" +
    "**`rebuilt_minus_measured_km` は推定と実測の差**で、営業所の差ではなく測り方の差が混ざる — " +
    "橋渡しは `calibration_ratio` (推定 ÷ 実測) で見ること。\n" +
    "**拘束時間は 走行 + 回送 だけ**で積込・荷降ろしの待機を含まない (入力に無い) ので**下限**。" +
    "したがって換算時給は**上限**で、『この上限でも最低賃金を割っているなら確実に割っている』" +
    "という向きで読む (`restraint_is_lower_bound` が必ず立つ)。" +
    "最低賃金は R2 の min-wage マスタ (厚労省の一覧の取り込み結果) から引くので、額は定数ではない。\n" +
    "**燃料代を出す場合も実績の燃料代とは別立て** — 月の燃料総額は給油実績で固定されており、" +
    "回送km が減っても実績側は 1 円も動かない。\n" +
    "**「1 日に何便まわすか」は固定の想定値ではなく変数** (オーナー指示 2026-08-23)。" +
    "`legs_per_day` を渡さなければ実測の平均 (`legs_per_day.source: \"measured\"`) を使い、" +
    "**`sensitivity[]` に 1 / 実測平均 / 2 / 3 便/日 の 4 点**を必ず並べる (候補は " +
    "`sensitivity_legs_per_day` で差し替え可)。便数を変えると**動く**のは 組み直し後の回送km → " +
    "回送時間 → 拘束 → 換算時給 / 燃料代 / 稼働日数 → 必要乗務員数 → 人件費 で、**動かない**のは " +
    "売上・手当 (便あたり定額) と 売上走行km・走行時間。`break_even_legs_per_day` は " +
    "**営業利益 (売上 − 手当 − 燃料 − 人件費) が 0 以上になる最小の 便/日**で、人件費は " +
    "一番星の経費区分 08 (給与) の実績から取る (定数で埋めない)。\n" +
    "**現状の回送 (`measured_deadhead_km`) と組み直し後の推定をそのまま引き算しないこと** — " +
    "実データの道東卸しは運行の途中にあり、降ろした後は必ず十勝へ戻ってきている " +
    "(帰庫は 27km/運行しかない)。この試算は現状からの差分ではなく**新しい運行を 1 から組んだ姿**。" +
    "受け取った運行ペイロードは `input` にそのまま数え直して返すので、貼り間違いはそこで気付ける。\n" +
    "**最低賃金は「所属 → 都道府県 → 額」の順に引く。** 釧路営業所は実在しないので " +
    "branch→都道府県表には載らず、その場合は `prefecture` (既定 " +
    `${DEFAULT_MIN_WAGE_PREFECTURE}` + ") で引く。決まった経路は `min_wage.prefecture_source` " +
    "(`branch` / `argument` / `company-default`) に、額が引けなかったときの切り分け用に " +
    "その県の改定発効日が `min_wage.master_effective_froms` に載る。**額は必ず R2 の " +
    "min-wage マスタ (厚労省の一覧の取り込み結果) から引き、定数で埋めない。**",
  inputSchema: getKushiroBranchEstimateArgs,
  execute: async (env: Env, args: z.infer<typeof getKushiroBranchEstimateArgs>) => {
    const parsed = parseYm(args.from.slice(0, 7));
    if (!parsed) throw new Error("from は YYYY-MM-DD で指定してください");
    if (args.to <= args.from) throw new Error("to は from より後 (半開区間) にしてください");
    if ((args.depot_lat === undefined) !== (args.depot_lng === undefined)) {
      throw new Error("depot_lat と depot_lng は対で指定してください (片方だけでは座標になりません)");
    }

    const depot = (args.depot ?? "kushiro") as DepotKey;
    const area = args.dest_area ?? DEFAULT_DEST_AREA;
    const drivers = args.driver ?? OBIHIRO_DRIVER_CDS;
    const branch = args.branch ?? "釧路営業所";
    const legsPerDriverMonth = args.legs_per_driver_month ?? DEFAULT_LEGS_PER_DRIVER_MONTH;
    const runsPerDriverMonth = args.runs_per_driver_month ?? DEFAULT_RUNS_PER_DRIVER_MONTH;
    const capacity = { legsPerDriverMonth, runsPerDriverMonth };
    const warnings: string[] = [];

    // 営業所の座標。上書きは `depot` で選んだ側にだけ効く (もう片方は比較の基準なので動かさない)。
    const depots: DepotPoints = { ...DEPOTS };
    if (args.depot_lat !== undefined && args.depot_lng !== undefined) {
      const override = { lat: args.depot_lat, lng: args.depot_lng };
      if (!isValidLatLng(override)) throw new Error("depot_lat / depot_lng が座標の範囲外です");
      depots[depot] = override;
    }

    const operations: RebuildOperationInput[] = args.operations.map((op) => ({
      unkoNo: op.unkoNo ?? "",
      driverName: op.driverName,
      // 組み直しは運行単位の km 内訳を読まない (便に割り付いた回送km だけを見る)。
      kmBreakdown: { preLoadKm: 0, haulKm: 0, betweenKm: 0, postUnloadKm: 0, otherKm: 0 },
      legs: op.legs.map((leg) => ({
        ...leg,
        loadPoint: leg.loadPoint ?? null,
        unloadPoint: leg.unloadPoint ?? null,
        haulSec: leg.haulSec ?? null,
        deadheadSec: leg.deadheadSec ?? null,
      })),
    }));

    const summary = summarizeDotoRebuild(operations, {
      area,
      ...(args.legs_per_day === undefined ? {} : { legsPerRun: args.legs_per_day }),
      depots,
    });
    const n = summary.legsPerRun;
    if (n === null) {
      warnings.push(
        `対象 (積地=釧路 / 卸地=${area}) の便が 1 本もありません。組み直しの推定は出していません`,
      );
    }
    if (summary.totals.missingLegs > 0) {
      warnings.push(
        `座標が欠けた便が ${summary.totals.missingLegs} 本あります。**0km に倒さず推定から外している**ので、` +
          `推定の母集団は ${summary.totals.estimatedLegs} 便です`,
      );
    }
    if (summary.totals.substitutedUnloadLegs > 0) {
      warnings.push(
        `推定の母集団 ${summary.totals.estimatedLegs} 便のうち ${summary.totals.substitutedUnloadLegs} 本は、` +
          `**降しの記録が無い最終便**で卸地を**運行終了の位置で代用**しています (実測の卸地ではありません)。` +
          `運行終了が中継拠点なら荷を降ろした場所そのものですが、そうでない運行では実際の卸地より手前になります`,
      );
    }

    const needDrivers = requiredDrivers(summary.totals.legs, legsPerDriverMonth);
    const wageYen = args.assumed_monthly_wage_yen ?? summary.totals.allowanceYen;
    /**
     * **拘束時間と換算時給を両営業所ぶん出す** (Refs #760 の 34)。
     *
     * `depot` を「どちらを本命として読むか」だけの引数にしておきながら、拘束と時給が
     * 選んだ側しか返らないと、**画面が片側だけ見て「両方出ている」と誤解する**。
     * オーナーの要件も「帯広の乗務員を基準に比較」なので、1 回の呼び出しで両側が
     * 並ぶ形にする (`rebuilt_deadhead_km` が既にそうなっているのと同じ形)。
     */
    const perDepot = <T>(pick: (d: DepotKey) => T): Record<DepotKey, T> =>
      Object.fromEntries(DEPOT_KEYS.map((d) => [d, pick(d)])) as Record<DepotKey, T>;

    const hoursByDepot = perDepot((d) => (n === null ? null : restraintHours(summary.totals, d, n)));
    // 1 名あたりの月間拘束時間。**拘束が出ている時点で対象便が 1 本以上あり、
    // `legs_per_driver_month` は zod が正数を保証するので `needDrivers` は 1 以上**
    // (回送の実測秒が 1 秒も無ければ速度が出ず `rebuiltTotalHours` が null になる)。
    const restraintTotalByDepot = perDepot((d) => hoursByDepot[d]?.rebuiltTotalHours ?? null);
    const hoursPerDriverByDepot = perDepot((d) =>
      restraintTotalByDepot[d] === null ? null : restraintTotalByDepot[d]! / needDrivers!,
    );
    // 換算時給は「総賃金 ÷ 総拘束」= 「1 名あたりの賃金 ÷ 1 名あたりの拘束」で同じ値。
    const hourlyByDepot = perDepot((d) => hourlyWageYen(wageYen, restraintTotalByDepot[d]));

    // 最低賃金は R2 のマスタから引く (額を定数で埋めない)。
    const rawMinWage = await getJson<unknown>(
      env.DTAKO_R2,
      wageMasterR2Paths(r2Prefix(env), args.company, "min-wage").latest,
    );
    let minWageMaster: MinWageMaster = { prefectures: {}, branchToPrefecture: {} };
    if (rawMinWage === null) {
      warnings.push("最低賃金マスタ (min-wage/latest.json) が R2 にありません。最低賃金の比較は出していません");
    } else {
      minWageMaster = normalizeMinWageMaster(rawMinWage);
    }
    // まず所属で引く。**実在しない営業所 (釧路営業所) はマスタに載りようが無い**ので、
    // 引けなければ都道府県を直接指定して引き直す — `branchToPrefecture` にその所属の
    // 行を差し込んで**同じ関数をもう一度通す**ことで、額の選び方 (改定履歴から対象月に
    // 有効な行を採る) を書き写さずに済ませる。
    const byBranch = minWageForBranch(minWageMaster, branch, parsed.year, parsed.month);
    const prefectureArg = args.prefecture;
    const prefectureSource = byBranch.mapped
      ? "branch"
      : prefectureArg === undefined
        ? "company-default"
        : "argument";
    const prefecture = prefectureArg ?? DEFAULT_MIN_WAGE_PREFECTURE;
    const lookup = byBranch.mapped
      ? byBranch
      : minWageForBranch(
          {
            ...minWageMaster,
            branchToPrefecture: { ...minWageMaster.branchToPrefecture, [branch]: prefecture },
          },
          branch,
          parsed.year,
          parsed.month,
        );
    if (!byBranch.mapped) {
      warnings.push(
        `所属 "${branch}" は最低賃金マスタの branch→都道府県表にありません ` +
          `(実在しない営業所なので当然)。${prefecture} (${prefectureSource}) で引きました`,
      );
    }
    // `mapped` が true なら県は必ず決まっている (`minWageForBranch` は空文字の県を
    // `mapped: false` に落とす)。決まっていなければ上で差し込んだ `prefecture`。
    // ⇒ **この tool では県が null になる道が無い**ので、額が引けない = マスタ側の
    // 取り込み漏れ、と一意に読める。
    const resolvedPrefecture = byBranch.mapped ? byBranch.prefecture! : prefecture;
    const masterEffectiveFroms = (minWageMaster.prefectures[resolvedPrefecture] ?? [])
      .map((e) => e.effectiveFrom)
      .sort();
    if (lookup.rate === null) {
      warnings.push(
        `${resolvedPrefecture} の最低賃金マスタに ${args.from.slice(0, 7)} 時点で有効な行がありません ` +
          `(マスタが持つ発効日: ${masterEffectiveFroms.join(", ") || "1 件も無い"})。` +
          "min-wage の取り込みを確認してください",
      );
    }

    const fuelYen =
      args.km_per_liter === undefined || args.yen_per_liter === undefined || n === null
        ? null
        : deadheadFuelYen(rebuiltDepotDiffKm(summary.totals, "obihiro", "kushiro", n)!, {
            kmPerLiter: args.km_per_liter,
            yenPerLiter: args.yen_per_liter,
          });

    // 人件費は実績 (一番星の `08 給与(人件費)`) から取る。**引数があればそれが優先。**
    let laborCostYen: number | null = args.monthly_labor_cost_yen ?? null;
    let laborCostSource = args.monthly_labor_cost_yen === undefined ? "none" : "argument";

    // 一番星の売上との突合 (対象便がその乗務員たちの期間売上のどれくらいか)。
    let salesCrossCheck: unknown = null;
    if (args.sales_cross_check !== false) {
      const rows = await Promise.all(
        drivers.map(async (driverCd) => {
          const body = await fetchIchibanWorkerJson(
            env.ICHIBAN_DB,
            ICHIBAN_WORKER,
            ichibanRangeQuery("/api/sales/vehicle-daily", args.from, args.to, { driver: driverCd }),
          );
          const list = ichibanRows(body);
          return {
            driver: driverCd,
            rows: list.length,
            amount: list.reduce((acc: number, row) => acc + numField(row, "amount"), 0),
            truncated: truncatedAt(list),
          };
        }),
      );
      const total = rows.reduce((acc: number, r) => acc + r.amount, 0);
      if (rows.some((r) => r.truncated)) {
        warnings.push("一番星の売上が上流の 500 件で切られています。期間を割って引き直すこと");
      }
      salesCrossCheck = {
        drivers: rows,
        total_amount: total,
        // 対象便の売上が、その乗務員たちの期間売上に占める割合。0 除算はしない。
        target_share: total > 0 ? summary.totals.salesYen / total : null,
      };

      if (laborCostSource === "none") {
        // 経費区分 08 = 給与(人件費)。粗利タブが粗利の経費から外している区分で、
        // **運行手当とは別立ての実績**。1 名あたりに均して人件費の前提に使う。
        const costs = await Promise.all(
          drivers.map(async (driverCd) => {
            const body = await fetchIchibanWorkerJson(
              env.ICHIBAN_DB,
              ICHIBAN_WORKER,
              ichibanRangeQuery("/api/costs/vehicle-daily", args.from, args.to, {
                driver: driverCd,
                kind: ICHIBAN_LABOR_COST_KIND,
              }),
            );
            return ichibanRows(body).reduce((acc: number, row) => acc + numField(row, "amount"), 0);
          }),
        );
        const totalLabor = costs.reduce((acc: number, v) => acc + v, 0);
        if (totalLabor > 0) {
          laborCostYen = totalLabor / drivers.length;
          laborCostSource = "ichiban";
        } else {
          warnings.push(
            `一番星の経費区分 ${ICHIBAN_LABOR_COST_KIND} (給与) が ${args.from}〜${args.to} に 1 円もありません。` +
              "人件費の前提が無いので営業利益と損益分岐は出していません",
          );
        }
      }
    }
    if (laborCostSource === "none") {
      warnings.push(
        "人件費の前提がありません (`monthly_labor_cost_yen` を渡すか、`sales_cross_check` を有効にして " +
          "一番星から引かせてください)。**推測で埋めないので**営業利益と損益分岐は null です",
      );
    }

    // --- 便/日 の感度分析 (オーナー指示「1 日何便まわすかは変数にして」) ---
    const sensitivityInput: SensitivityInput = {
      capacity,
      monthlyWageYen: wageYen,
      minWageYen: lookup.rate,
      fuel: { kmPerLiter: args.km_per_liter ?? null, yenPerLiter: args.yen_per_liter ?? null },
      monthlyLaborCostYen: laborCostYen,
    };
    // 既定の候補は **1 / 実測平均 / 2 / 3**。実測平均が出せない (対象 0 便) ときは整数 3 点だけ。
    const candidates = args.sensitivity_legs_per_day
      ?? (summary.distribution.mean === null ? [1, 2, 3] : [1, summary.distribution.mean, 2, 3]);
    const sensitivityByDepot = perDepot((d) =>
      sensitivityGrid(summary.totals, d, candidates, sensitivityInput),
    );
    const breakEvenByDepot = perDepot((d) =>
      breakEvenLegsPerDay(summary.totals, d, candidates, sensitivityInput),
    );

    /** 感度分析 1 行を応答用に落とす。 */
    const sensitivityJson = (row: SensitivityRow) => ({
      legs_per_day: row.legsPerDay,
      runs: row.runs,
      required_drivers: {
        by_legs: row.requiredDrivers.byLegs,
        by_runs: row.requiredDrivers.byRuns,
        drivers: row.requiredDrivers.drivers,
      },
      rebuilt_deadhead_km: row.rebuiltDeadheadKm,
      restraint_hours: row.restraint.rebuiltTotalHours,
      restraint_hours_per_driver: row.restraintHoursPerDriver,
      hourly_yen: row.hourlyYen,
      min_wage_diff_yen: row.minWageDiffYen,
      below_min_wage: row.belowMinWage,
      fuel_yen: row.fuelYen,
      margin_yen: row.marginYen,
      labor_cost_yen: row.laborCostYen,
      operating_margin_yen: row.operatingMarginYen,
    });

    return {
      // **実在しない営業所の試算**であることを、応答だけ見て取り違えないための旗。
      estimated: true,
      estimate_note:
        "釧路営業所は実在しない。起終点は釧路市役所の暫定座標で、距離は直線 (道なりの下限)。" +
        "拘束時間は 走行 + 回送 のみで荷役・待機を含まない下限、換算時給はその上限。" +
        "**現状の回送 (measured_deadhead_km) は十勝への戻りを含む** — 実データの道東卸しは" +
        "運行の途中にあり、降ろした後は必ず十勝へ戻ってきている (帰庫は 27km/運行しかない)。" +
        "だからこれは現状からの差分ではなく**新しい運行を 1 から組んだ姿**で、" +
        "`measured_deadhead_km` と `rebuilt_deadhead_km` をそのまま引き算して削減量と読まないこと。" +
        "同じ方法どうしの引き算として成立するのは `depot_diff_km` (帯広発 vs 釧路発) だけ。",
      // 貼り間違いに気づけるよう、**受け取った運行ペイロードをそのまま数え直して返す**
      // (絞り込み前の全便。`summary` は積地=釧路 かつ 卸地=dest_area で絞った後の値)。
      input: {
        operations: args.operations.length,
        legs: args.operations.reduce((acc: number, op) => acc + op.legs.length, 0),
        sales_yen: args.operations.reduce(
          (acc: number, op) => acc + op.legs.reduce((a: number, l) => a + l.salesYen, 0), 0),
        allowance_yen: args.operations.reduce(
          (acc: number, op) => acc + op.legs.reduce((a: number, l) => a + l.allowanceYen, 0), 0),
      },
      company: args.company,
      from: args.from,
      to: args.to,
      depot,
      depot_points: depots,
      dest_area: area,
      // **1 日に何便まわすか。想定値を固定しない** (オーナー指示 2026-08-23)。
      legs_per_day: {
        value: n,
        source: args.legs_per_day === undefined ? "measured" : "given",
        measured_mean: summary.distribution.mean,
        operations: summary.distribution.operations,
        buckets: summary.distribution.buckets.map((b) => ({
          legs_in_operation: b.legsInOperation,
          operations: b.operations,
        })),
      },
      // 便/日 を振ったときの姿。**どの前提でも 1 つの表で比べられるようにするためのもの。**
      // **両営業所ぶん返す** — 片側だけだと「帯広を基準に比較」ができない。
      sensitivity: perDepot((d) => sensitivityByDepot[d].map(sensitivityJson)),
      // 営業利益が 0 以上になる最小の 便/日。候補の中に無ければ null (外挿しない)。
      break_even_legs_per_day: breakEvenByDepot,
      labor_cost: {
        monthly_per_driver_yen: laborCostYen,
        source: laborCostSource,
        note:
          "一番星の経費区分 08 (給与) を from〜to × driver で合計し、乗務員数で均した実績。" +
          "運行手当 (allowance_yen) とは別立て — 粗利タブも 08 を粗利の経費から外している。",
      },
      summary: {
        ...kushiroTotalsJson(summary.totals, n),
        operations: summary.distribution.operations,
        rebuilt_operations: n === null ? null : rebuiltRuns(summary.totals, n),
        calibration_ratio: {
          obihiro: n === null ? null : estimateCalibrationRatio(summary.totals, "obihiro", n),
          kushiro: n === null ? null : estimateCalibrationRatio(summary.totals, "kushiro", n),
        },
        measured_speed_kmh: {
          haul: haulSpeedKmh(summary.totals),
          deadhead: rebuildDeadheadSpeedKmh(summary.totals),
        },
        // **両営業所ぶん。** `measured_*` は実測なので営業所に依らず同じ値が入る
        // (組み直し前の話なので当然)。**営業所で変わるのは `rebuilt_*` だけ。**
        restraint_hours: perDepot((d) => {
          const h = hoursByDepot[d];
          return h === null
            ? null
            : {
                measured_haul: h.haulHours,
                measured_deadhead: h.measuredDeadheadHours,
                measured_total: h.measuredTotalHours,
                rebuilt_deadhead: h.rebuiltDeadheadHours,
                rebuilt_total: h.rebuiltTotalHours,
                restraint_is_lower_bound: h.restraintIsLowerBound,
              };
        }),
        // **便の量だけで数えた人数** (便/日 に依らない)。便/日 を効かせた人数は
        // `sensitivity[].required_drivers` を見ること。
        required_drivers: needDrivers,
        legs_per_driver_month: legsPerDriverMonth,
        runs_per_driver_month: runsPerDriverMonth,
        // この便/日 で組んだときの稼働日数 (= 運行数)。**座標が欠けた便も運ぶ。**
        runs_for_legs_per_day: n === null ? null : runsForLegsPerDay(summary.totals.legs, n),
        // 差km の金額化。**実績の燃料代とは足し引きしない別立ての紙。**
        deadhead_fuel_yen: fuelYen,
      },
      min_wage: {
        branch,
        prefecture: resolvedPrefecture,
        /** 県がどう決まったか。`branch` = マスタの branch→都道府県表に当たった /
         *  `argument` = 引数の `prefecture` / `company-default` = 会社の所在都道府県。 */
        prefecture_source: prefectureSource,
        /** **所属名**でマスタに当たったか。実在しない営業所では常に false。 */
        mapped: byBranch.mapped,
        /** その県について マスタが持つ改定の発効日。**`rate` が null のときの切り分け用** —
         *  空なら取り込み漏れ、未来の日付だけなら対象月にはまだ効いていない。 */
        master_effective_froms: masterEffectiveFroms,
        rate: lookup.rate,
        rate_effective_from: lookup.rateEffectiveFrom ?? null,
        assumed_monthly_wage_yen: wageYen,
        wage_basis: args.assumed_monthly_wage_yen === undefined ? "allowance-only" : "argument",
        // **ここから下は両営業所ぶん。** 「帯広の乗務員を基準に比較」が要件なので、
        // 1 回の呼び出しで両側の時給が並ぶようにする。
        restraint_hours_per_driver: hoursPerDriverByDepot,
        hourly_yen: hourlyByDepot,
        diff_yen: perDepot((d) =>
          hourlyByDepot[d] === null || lookup.rate === null ? null : hourlyByDepot[d]! - lookup.rate,
        ),
        below_min_wage: perDepot((d) =>
          hourlyByDepot[d] === null || lookup.rate === null ? null : hourlyByDepot[d]! < lookup.rate,
        ),
      },
      routes: summary.routes.map((row) => ({
        from: row.from,
        to: row.to,
        doto: row.doto,
        ...kushiroTotalsJson(row.totals, n),
      })),
      drivers: summary.drivers.map((row) => ({
        driver_name: row.driverName,
        ...kushiroTotalsJson(row.totals, n),
      })),
      sales_cross_check: salesCrossCheck,
      warnings,
    };
  },
} satisfies ToolEntry<typeof getKushiroBranchEstimateArgs>;

// ── get_min_wage_annual_report ──────────────────────────────────────────────

const getMinWageAnnualReportArgs = z
  .object({
    comp_id: z.string().regex(/^\d{8}$/).describe("会社 (comp_id、8 桁)。勤怠の既定の会社 (relay の KINTAI_COMP_ID) だけ受ける。他は 400"),
    driver_cd: z.string().regex(/^\d{1,10}$/).describe("乗務員CD (数字)"),
    from_year: z.number().int().min(2000).max(2100).describe("最初の年 (勤務月 1〜12 月の年)"),
    to_year: z.number().int().min(2000).max(2100).describe("最後の年 (この年を含む。from_year から 5 年まで)"),
  })
  .strict();

/** バイト列 → base64 (Workers の btoa は文字列しか受けないので 32KB ずつ文字列にする)。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/**
 * 最低賃金の不足と「就労調整金」による年の補填の年間レポート (PDF、1 年 1 ページ) を返す (#p414)。
 *
 * **組み立ては relay の 1 実装** (`GET /kintai-relay/min-wage-annual-report` → 画面の PDF と同じ
 * `respondAnnualReport`)。ここは呼び手の binding_jwt を relay へ転送して、返った PDF を MCP の
 * embedded resource (`application/pdf`、base64 の blob) にするだけ。保存も署名 URL も作らない。
 *
 * ## 認可は relay と給与大臣が binding_jwt で行う
 *
 * relay は共有 secret に加えて binding_jwt を auth-worker の `KyuyoAuthEntrypoint.authorizeMcp` で検証し
 * (無効 401・給与の許可リストの外 403)、給与大臣へも同じ token を `X-Kyuyo-Auth: mcp` 付きで渡す。
 * この worker に独自の allowlist は足さない (`src/index.ts` 冒頭の規約)。
 *
 * ## 氏名は relay が除く
 *
 * PDF は `redactDriverNames` を通らない (JSON でない)。relay の MCP 用の口が氏名を空にしてから
 * HTML を組む (#374 の合意)。乗務員CD と金額は載る。
 */
export const getMinWageAnnualReportTool = {
  name: "get_min_wage_annual_report",
  description:
    "最低賃金の不足と「就労調整金」(賞与 + 月例) による年の補填を、乗務員 1 名 × 年ごとにまとめた年間レポートを " +
    "PDF (A4 横、1 年 1 ページ) の embedded resource で返す。dtako 管理画面「拘束×賃金」の期間集計の年間レポートと同じ中身" +
    " (氏名は載せない)。読むだけ。年は勤務月 1〜12 月で、一度に 5 年まで。給与大臣の賞与を会社 × 年ぶん直列に読むので" +
    " 1 年で数十秒かかることがある。comp_id は勤怠の既定の会社だけ。給与の閲覧許可リストに無いアカウントは 403。",
  inputSchema: getMinWageAnnualReportArgs,
  execute: async (env: Env, args: z.infer<typeof getMinWageAnnualReportArgs>, caller: ToolCaller) => {
    if (args.from_year > args.to_year) throw new Error("from_year が to_year より後になっています");
    if (!caller.bindingJwt) throw new Error("呼び手の binding_jwt がありません (relay に転送できない)");
    const q = new URLSearchParams({
      comp_id: args.comp_id,
      driver: args.driver_cd,
      from_year: String(args.from_year),
      to_year: String(args.to_year),
    });
    const res = await fetchRelay(
      env,
      `/kintai-relay/min-wage-annual-report?${q}`,
      { method: "GET", headers: { Authorization: `Bearer ${caller.bindingJwt}` } },
      500,
    );
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.startsWith("application/pdf")) {
      throw new Error(`relay: PDF ではない応答 (content-type: ${contentType || "なし"})`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const years = args.from_year === args.to_year ? `${args.from_year}` : `${args.from_year}-${args.to_year}`;
    const filename = `min-wage-annual_${args.driver_cd}_${years}.pdf`;
    return new McpContentResult([
      { type: "text", text: `最低賃金 年間レポート (乗務員CD ${args.driver_cd}、${years} 年、${bytes.length} バイト): ${filename}` },
      {
        type: "resource",
        resource: {
          uri: `kyuyo-mcp://min-wage-annual-report/${filename}`,
          mimeType: "application/pdf",
          blob: bytesToBase64(bytes),
        },
      },
    ]);
  },
} satisfies ToolEntry<typeof getMinWageAnnualReportArgs>;

// ── 専用・高速ボタンの確認 (dtako の /way-buttons) ──────────────────────────────

const wayOperationNo = z.string().regex(/^\d{22}$/).describe("22 桁の運行NO (get_way_buttons の operation_no)");
const wayCompId = z.string().optional().describe("会社。省略すると relay の既定 (KINTAI_COMP_ID)");

const getWayButtonsArgs = z
  .object({
    month: z.string().regex(/^\d{4}-\d{2}$/).describe("出庫した月 (YYYY-MM)"),
    mark: z
      .enum(["open", ...NET780_REVIEW_STATUSES])
      .optional()
      .describe("区分で絞る。open = 未確認。省略すると全部"),
    comp_id: wayCompId,
  })
  .strict();

interface WayButtonsResponse {
  operations: Array<{
    operation_no: string;
    driver_cds: string[];
    ways: Array<{
      button: string;
      start: string;
      end: string;
      verdict: string;
      start_kmh: number | null;
      max_kmh: number;
      off_route_over_secs: number;
      lat: number | null;
      lon: number | null;
      judge?: "out" | "ok" | "unknown";
      data_judge?: "out" | "ok" | "unknown";
      unspecified_roads?: string[];
    }> | null;
  }>;
  reviews: Array<{ operation_no: string; button: string; start: string; status: string; note: string }>;
}

export const getWayButtonsTool = {
  name: "get_way_buttons",
  description:
    "「専用・高速ボタンの確認」(dtako の /way-buttons) の確認候補の一覧。候補 = 車載器の「専用」「高速」を押してから切るまで" +
    "一度も自動車専用道に乗らず、65km/h を超えて走った操作。" +
    "候補ごとに operation_no・driver_cds (乗務員CD)・button・start・end・start_kmh (押した時の速度)・max_kmh・" +
    "over_secs (65km/h 超の秒数)・lat/lon (押した場所)・mark・note を返す。" +
    "mark は open (未確認 = 近くに主な道が見つからず、人の判断が要る) / confirmed (確認済み = 検知は正しい) / " +
    "remember (要記憶 = 検知は正しい。同じ道は次から自動でアウト) / false_positive (誤検知 = 押してよい道。同じ道は次から数えない) / ignore (無視)。" +
    "roads_to_decide は、「誤検知」を付けた、制限速度の指定が無い道 (押してよい例外かを get_way_button_roads で検証する)。" +
    "**アウトの回数は confirmed + remember (outs)。** 人の印が無い候補は自動で決まる (画面と同じ。marked_by_human が false): " +
    "北海道と、乗務員CD が 0 (誰の運行か分からない) は ignore、制限 65km/h 以下の道か、制限速度の指定が無い一般道 (法定 60km/h とみなす) で超えたら confirmed、制限 70km/h 以上など押してよい道だけなら false_positive。" +
    "counts は絞り込む前の区分ごとの件数、pending_operations はまだ判定できていない運行の数。読むだけ。",
  inputSchema: getWayButtonsArgs,
  execute: async (env: Env, { mark, ...body }: z.infer<typeof getWayButtonsArgs>) => {
    const res = (await callRelay(env, "/kintai-relay/net780-ways", body)) as WayButtonsResponse;
    const key = (no: string, w: { button: string; start: string }) => `${no} ${w.button} ${w.start}`;
    const reviews = new Map(res.reviews.map((r) => [key(r.operation_no, r), r]));
    const all = res.operations.flatMap((op) =>
      (op.ways ?? [])
        .filter((w) => w.verdict === "candidate")
        .map(({ verdict: _, off_route_over_secs, judge, data_judge: _data, unspecified_roads, ...w }) => {
          const review = reviews.get(key(op.operation_no, w));
          return {
            operation_no: op.operation_no,
            driver_cds: op.driver_cds,
            ...w,
            over_secs: off_route_over_secs,
            mark: review?.status ?? (noDriver(op.driver_cds) || inHokkaido(w) ? "ignore" : judge === "out" ? "confirmed" : judge === "ok" ? "false_positive" : "open"),
            marked_by_human: !!review,
            note: review?.note ?? "",
            roads_to_decide: review?.status === "false_positive" ? unspecified_roads ?? [] : [],
          };
        }),
    );
    const counts: Record<string, number> = { open: 0 };
    for (const s of NET780_REVIEW_STATUSES) counts[s] = 0;
    for (const c of all) counts[c.mark]++;
    return {
      month: body.month,
      counts,
      outs: counts.confirmed + counts.remember,
      pending_operations: res.operations.filter((op) => !op.ways).length,
      candidates: mark ? all.filter((c) => c.mark === mark) : all,
    };
  },
};

const getWayButtonEditsArgs = z.object({ operation_no: wayOperationNo, comp_id: wayCompId }).strict();

export const getWayButtonEditsTool = {
  name: "get_way_button_edits",
  description:
    "運行 1 件について、車載器の元の記録と社内のデジタコの今のイベントの差 (後からの編集らしい所) を返す。" +
    "ボタンの時刻・種類の変更と、動いているのに休憩・休息になっている所が分かる。**消された休憩・休息は分からない。**" +
    "edits が空なら差は見つからなかった。社内の DB を読むので重い — 気になる運行だけ 1 件ずつ呼び、並べて呼ばない。読むだけ。",
  inputSchema: getWayButtonEditsArgs,
  execute: async (env: Env, args: z.infer<typeof getWayButtonEditsArgs>) =>
    await callRelay(env, "/kintai-relay/net780-ways/edits", args),
};

const setWayButtonMarkArgs = z
  .object({
    operation_no: wayOperationNo,
    button: z.enum(["専用", "高速"]),
    start: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
      .describe("押した時刻 (get_way_buttons の start をそのまま)"),
    status: z
      .enum(NET780_REVIEW_STATUSES)
      .nullable()
      .describe(
        "confirmed (確認済み = 検知は正しい) / false_positive (誤検知 = 押してよい道) / remember (要記憶 = 検知は正しく、この道を覚える) / ignore (無視)。" +
          "null = 印とメモを消して未確認に戻す",
      ),
    note: z
      .string()
      .max(REVIEW_NOTE_MAX)
      .describe("メモ。**今のメモを置き換える** — 残すときは get_way_buttons の note をそのまま渡す。無ければ空文字"),
    comp_id: wayCompId,
  })
  .strict();

export const setWayButtonMarkTool = {
  name: "set_way_button_mark",
  description:
    "「専用・高速ボタンの確認」の候補 1 件に、印とメモを付ける・直す・外す。画面 (/way-buttons) にすぐ出る。" +
    "**書き込み tool。人が付けた印も上書きする**ので、付ける前に get_way_buttons で今の mark と note を見ること。" +
    "印は自動で仕分けるための正解データにもなるので、ユーザーの判断を聞かずに付けない。付けた人は「MCP」と残る。",
  inputSchema: setWayButtonMarkArgs,
  // **write tool。** D1 の net780_way_reviews を書く
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof setWayButtonMarkArgs>) =>
    await callRelay(env, "/kintai-relay/net780-ways/review", args),
};

const getWayButtonRoadsArgs = z
  .object({ road: z.string().optional().describe("道の名前。渡すと、その道の形と、決めると取り込まれる区間も返す"), comp_id: wayCompId })
  .strict();

export const getWayButtonRoadsTool = {
  name: "get_way_button_roads",
  description:
    "制限速度の指定が無い道 (法定 60km/h とみなしてアウトにしている) のうち、「誤検知」の付いた道の一覧 (画面 https://dtako.ippoan.org/way-button-roads )。" +
    "**ユーザーと一緒に道を検証して decide_way_button_road で決める**ための材料。決めた道だけが週 1 回 (月曜 3:00) の Action で全国の道路データに取り込まれる。" +
    "roads = [{road, marks: [{status, points, over_at, decision, …}]}]。status が remember と false_positive に割れている道は特に確かめる。" +
    "points は [押してからの秒, 緯度, 経度, 前の点からの最高速度 km/h] で約 1 分に 1 点、over_at はこの道で超えた点の番号、" +
    "decision は決定済みならその中身 (null = 未決定)。road を渡すと shapes (kmh = 書いてある制限、0 は記載なし。decided = 決めると取り込まれる区間) も返す。" +
    "ユーザーに見せるときは https://dtako.ippoan.org/way-button-roads?road=<道の名前を URL エンコード> のリンクを渡す (Google マップで開く)。読むだけ。",
  inputSchema: getWayButtonRoadsArgs,
  execute: async (env: Env, args: z.infer<typeof getWayButtonRoadsArgs>) => await callRelay(env, "/kintai-relay/net780-ways/roads", args),
};

const decideWayButtonRoadArgs = z
  .object({
    road: z.string().min(1).describe("get_way_button_roads の road"),
    status: z.enum(["out", "ok"]).nullable().describe("out = アウトの道 / ok = 押してよい道 / null = 決定を取り消す"),
    marks: z
      .array(z.object({ operation_no: wayOperationNo, button: z.enum(["専用", "高速"]), start: z.string() }).strict())
      .min(1)
      .max(200)
      .describe("この決定で見た印。その道の marks を全部渡すのが普通 (取り込まれるのは、これらの操作が走った区間だけ)"),
    comp_id: wayCompId,
  })
  .strict();

export const decideWayButtonRoadTool = {
  name: "decide_way_button_road",
  description:
    "制限速度の指定が無い道を「押してよい」例外にする・「アウト」に決める・取り消す。次の週 1 回の Action で道路データに取り込まれ、同じ区間を走った全員の判定に効く。" +
    "**書き込み tool。ユーザーがその道について答えたものだけを渡す** — まとめて決めない。印の種類とは独立で、印そのものは変わらない。",
  inputSchema: decideWayButtonRoadArgs,
  // **write tool。** D1 の net780_road_decisions を書く
  requiresScope: "mcp.write",
  execute: async (env: Env, args: z.infer<typeof decideWayButtonRoadArgs>) => await callRelay(env, "/kintai-relay/net780-ways/decide", args),
};

export const ALL_TOOLS: ToolEntry<z.ZodTypeAny>[] = [
  getWayButtonRoadsTool as unknown as ToolEntry<z.ZodTypeAny>,
  decideWayButtonRoadTool as unknown as ToolEntry<z.ZodTypeAny>,
  getWayButtonsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getWayButtonEditsTool as unknown as ToolEntry<z.ZodTypeAny>,
  setWayButtonMarkTool as unknown as ToolEntry<z.ZodTypeAny>,
  listCompaniesTool as unknown as ToolEntry<z.ZodTypeAny>,
  listMonthsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getWageReportTool as unknown as ToolEntry<z.ZodTypeAny>,
  getRestraintSummaryTool as unknown as ToolEntry<z.ZodTypeAny>,
  getRestraintDaysTool as unknown as ToolEntry<z.ZodTypeAny>,
  getKosokuEventsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getRestDiffTool as unknown as ToolEntry<z.ZodTypeAny>,
  getTimecardDiffTool as unknown as ToolEntry<z.ZodTypeAny>,
  runKintaiRelayTool as unknown as ToolEntry<z.ZodTypeAny>,
  runKintaiRecalcTool as unknown as ToolEntry<z.ZodTypeAny>,
  runKintaiRestraintSyncTool as unknown as ToolEntry<z.ZodTypeAny>,
  runKintaiRestraintResummarizeTool as unknown as ToolEntry<z.ZodTypeAny>,
  runTheearthRestraintFetchTool as unknown as ToolEntry<z.ZodTypeAny>,
  runKintaiRestStartSyncTool as unknown as ToolEntry<z.ZodTypeAny>,
  runTheearthRestraintCalcTool as unknown as ToolEntry<z.ZodTypeAny>,
  runDriverMasterSyncTool as unknown as ToolEntry<z.ZodTypeAny>,
  getDriverMasterStatusTool as unknown as ToolEntry<z.ZodTypeAny>,
  runVehicleStateSyncTool as unknown as ToolEntry<z.ZodTypeAny>,
  runVehicleHealthReportTool as unknown as ToolEntry<z.ZodTypeAny>,
  runLicenseExpiryMailTool as unknown as ToolEntry<z.ZodTypeAny>,
  runEtcScrapeTool as unknown as ToolEntry<z.ZodTypeAny>,
  runEtcRunConfirmTool as unknown as ToolEntry<z.ZodTypeAny>,
  getEtcAccountsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getVehicleStateStatusTool as unknown as ToolEntry<z.ZodTypeAny>,
  runDtakoScrapeTool as unknown as ToolEntry<z.ZodTypeAny>,
  getDtakoScrapeStatusTool as unknown as ToolEntry<z.ZodTypeAny>,
  getDtakoScrapeProgressTool as unknown as ToolEntry<z.ZodTypeAny>,
  getKintaiDaySummariesTool as unknown as ToolEntry<z.ZodTypeAny>,
  getKintaiAlcEventsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getKintaiDiffTool as unknown as ToolEntry<z.ZodTypeAny>,
  getOperationZipTool as unknown as ToolEntry<z.ZodTypeAny>,
  listScrapeErrorsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getScrapeErrorTool as unknown as ToolEntry<z.ZodTypeAny>,
  runDtakoReimportTool as unknown as ToolEntry<z.ZodTypeAny>,
  runDtakoAlcUploadTool as unknown as ToolEntry<z.ZodTypeAny>,
  runDtakoAlcUploadDriverTool as unknown as ToolEntry<z.ZodTypeAny>,
  getIchibanCostsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getIchibanSalesTool as unknown as ToolEntry<z.ZodTypeAny>,
  getIchibanColumnsTool as unknown as ToolEntry<z.ZodTypeAny>,
  getIchibanLeaveDaysTool as unknown as ToolEntry<z.ZodTypeAny>,
  getKushiroBranchEstimateTool as unknown as ToolEntry<z.ZodTypeAny>,
  getMinWageAnnualReportTool as unknown as ToolEntry<z.ZodTypeAny>,
];
