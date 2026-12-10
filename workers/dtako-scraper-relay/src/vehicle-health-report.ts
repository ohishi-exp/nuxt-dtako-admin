/**
 * 週 1 の車両点検メール — **デジタコの通信が 2 か月以上途絶え、かつ車検が切れている車両**の一覧
 * (ユーザー決定: 条件は AND、宛先は取り込み失敗メールと同じ KV `scrape_alert_email`、
 * 毎週月曜 7:00 JST。即時送信と MCP の `run_vehicle_health_report` も同じ本体を通る)。
 *
 * 材料は 2 本とも alc から auth-worker の RPC (`forwardAlcTenantData`、GET だけ) で読む:
 *
 * | 材料 | path | 中身 |
 * |---|---|---|
 * | 通信 | `/api/dtako-logs/current` | 車両ごとの最終データ時刻 (relay の 10 分 tick が入れる `dtakologs` の MAX) |
 * | 車検 | `/api/car-inspections/current` | CarId ごとの最新の車検証 (carins.ippoan.org が登録するもの) |
 *
 * **theearth には触らない** — 同じ最終データ時刻を 10 分おきに alc へ入れているので、
 * 週 1 のためにもう 1 回ログインしない (同一アカウントの同時ログイン制約、Refs #233)。
 *
 * 結び方: デジタコの車両名 (`VehicleName`) と車検証の登録番号 (`EntryNoCarNo`) を
 * [`normalizePlate`] で正規化して丸ごと一致 (rust-tenko-book-worker `carins.rs` の
 * `normalize_plate` と同じ規則)。結べなかった / 期限が読めなかった通信途絶の車両は
 * **黙って落とさず**別欄に出す — 「該当なし」と「照合できなかった」を区別するため。
 *
 * cloudflare 非依存。DO (`handleCronVehicleHealth`) は account の解決とメールの送信だけを持つ。
 */
import { unwrapAlcTenantData, type AlcTenantDataForwarder } from "./alc-tenant-rpc";

/** 通信が途絶えたとみなす月数 (ユーザー指定「2 か月以上」)。 */
export const STALE_MONTHS = 2;

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** `/api/dtako-logs/current` の 1 行のうち使う列 (alc-dtako の `DtakologView`)。 */
export interface DtakologCurrentRow {
  VehicleCD: number;
  VehicleName: string;
  /** RFC3339 (`2026-09-03T07:20:00+09:00`)。 */
  DataDateTime: string;
}

/** 一覧の 1 行 (メールと MCP の応答にそのまま出す。車検証の全列は持ち出さない)。 */
export interface VehicleHealthRow {
  vehicle_cd: number;
  vehicle_name: string;
  /** 最終データ時刻 (JST "YYYY-MM-DD HH:mm")。 */
  last_data_at: string;
  /** 車検の有効期限 ("YYYY-MM-DD")。 */
  expires_on: string;
}

/** 通信途絶だが一覧に載せられなかった車両 (理由つき)。 */
export interface VehicleHealthUnjudged {
  vehicle_cd: number;
  vehicle_name: string;
  last_data_at: string;
  reason: "no_inspection" | "expiry_unknown";
}

export interface VehicleHealthReport {
  /** 基準日 (JST "YYYY-MM-DD")。 */
  as_of: string;
  /** この日時より前の最終データを「通信途絶」とみなした (JST "YYYY-MM-DD HH:mm")。 */
  stale_before: string;
  /** 見た車両数 / 車検証の件数。 */
  vehicles: number;
  inspections: number;
  /** 通信途絶の車両数 (一覧 + 判定できなかった分 + 車検が有効な分)。 */
  stale: number;
  /** 通信 2 か月以上なし かつ 車検切れ。最終データの古い順。 */
  rows: VehicleHealthRow[];
  unjudged: VehicleHealthUnjudged[];
}

/** 空白 (半角・全角) を除き、全角の数字・英字・ダッシュを半角にする (tenko-book の `normalize_plate` と同じ)。 */
export function normalizePlate(s: string): string {
  let out = "";
  for (const c of s) {
    if (/\s/u.test(c)) continue;
    const code = c.codePointAt(0)!;
    if ((code >= 0xff10 && code <= 0xff19) || (code >= 0xff21 && code <= 0xff3a) || (code >= 0xff41 && code <= 0xff5a)) {
      out += String.fromCodePoint(code - 0xfee0);
    } else if (c === "－" || c === "ー" || c === "‐" || c === "−") {
      out += "-";
    } else {
      out += c;
    }
  }
  return out;
}

const ERA_BASE: Record<string, number> = { 令和: 2018, 平成: 1988, 昭和: 1925 };

function toAsciiDigits(s: string): string {
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\s/g, "");
}

function ymd(y: number, m: number, d: number): string | null {
  const at = new Date(Date.UTC(y, m - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== m - 1 || at.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * 車検証 1 行の有効期限 ("YYYY-MM-DD")。2 次元コードの `YYMMDD` を先に見て、無ければ
 * 和暦 4 列 (`ValidPeriodExpirdateE/Y/M/D`。`令 和`・`元`・全角数字がありうる) から作る
 * (nuxt-trouble `useCarInspections.ts` の `extractExpiry` と同じ順)。読めなければ null。
 */
export function inspectionExpiry(raw: Record<string, unknown>): string | null {
  const str = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : "");
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(str("TwodimensionCodeInfoValidPeriodExpirdate").trim());
  if (m) return ymd(2000 + Number(m[1]), Number(m[2]), Number(m[3]));
  const base = ERA_BASE[str("ValidPeriodExpirdateE").replace(/\s/g, "")];
  const yRaw = toAsciiDigits(str("ValidPeriodExpirdateY"));
  const y = yRaw === "元" ? 1 : Number(yRaw);
  const mo = Number(toAsciiDigits(str("ValidPeriodExpirdateM")));
  const d = Number(toAsciiDigits(str("ValidPeriodExpirdateD")));
  if (base === undefined || !(y > 0) || !(mo > 0) || !(d > 0)) return null;
  return ymd(base + y, mo, d);
}

/** Date → JST の "YYYY-MM-DD HH:mm"。 */
function jstMinute(at: Date): string {
  return new Date(at.getTime() + JST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

/** JST の暦で `months` か月前の同じ時刻 (月末は繰り下げ: 4/30 の 2 か月前は 2/28 か 2/29)。 */
export function monthsBefore(now: Date, months: number): Date {
  const j = new Date(now.getTime() + JST_OFFSET_MS);
  const y = j.getUTCFullYear();
  const mo = j.getUTCMonth() - months;
  const lastDay = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const shifted = Date.UTC(y, mo, Math.min(j.getUTCDate(), lastDay), j.getUTCHours(), j.getUTCMinutes(), j.getUTCSeconds());
  return new Date(shifted - JST_OFFSET_MS);
}

/** 応答の配列を、使う列が揃った行だけに絞る (形の崩れた行は捨てる)。 */
export function parseDtakologsCurrent(body: unknown): DtakologCurrentRow[] {
  if (!Array.isArray(body)) throw new Error("dtako-logs/current の応答が配列ではありません");
  return body.filter(
    (r): r is DtakologCurrentRow =>
      typeof r === "object" &&
      r !== null &&
      typeof (r as DtakologCurrentRow).VehicleCD === "number" &&
      typeof (r as DtakologCurrentRow).VehicleName === "string" &&
      typeof (r as DtakologCurrentRow).DataDateTime === "string",
  );
}

/**
 * 車検証の応答を検査する。alc-carins は `{"carInspections": [...]}` (行は `to_jsonb` の列の名前のまま) で返す
 * (ippoan/alc-carins-worker `car_inspections.rs` の `ListResponse`。配列そのものではない)。
 */
export function parseCarInspectionsCurrent(body: unknown): Array<Record<string, unknown>> {
  const list = typeof body === "object" && body !== null ? (body as { carInspections?: unknown }).carInspections : undefined;
  if (!Array.isArray(list)) throw new Error("car-inspections/current の応答に carInspections の配列がありません");
  return list.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null);
}

/**
 * 一覧を組む。通信途絶 = 最終データ時刻が [`monthsBefore`]`(now, STALE_MONTHS)` より前、
 * 車検切れ = 有効期限 < 基準日 (JST。期限の当日はまだ有効)。
 * 同じ登録番号の車検証が複数あれば (CarId が別) 期限の新しい方で判定する。
 */
export function buildVehicleHealthReport(
  logs: readonly DtakologCurrentRow[],
  inspections: ReadonlyArray<Record<string, unknown>>,
  now: Date,
): VehicleHealthReport {
  const staleBefore = monthsBefore(now, STALE_MONTHS);
  const asOf = jstMinute(now).slice(0, 10);

  // 登録番号 → 期限 (読めない期限は null。読める期限があればそちらを優先、新しい方)
  const byPlate = new Map<string, string | null>();
  for (const ci of inspections) {
    const plate = typeof ci.EntryNoCarNo === "string" ? normalizePlate(ci.EntryNoCarNo) : "";
    if (!plate) continue;
    const exp = inspectionExpiry(ci);
    const prev = byPlate.get(plate);
    if (prev === undefined || (exp !== null && (prev === null || exp > prev))) byPlate.set(plate, exp);
  }

  const rows: VehicleHealthRow[] = [];
  const unjudged: VehicleHealthUnjudged[] = [];
  let stale = 0;
  const sorted = [...logs]
    .map((l) => ({ l, at: new Date(l.DataDateTime) }))
    .filter(({ at }) => !Number.isNaN(at.getTime()) && at < staleBefore)
    .sort((a, b) => a.at.getTime() - b.at.getTime() || a.l.VehicleCD - b.l.VehicleCD);
  for (const { l, at } of sorted) {
    stale += 1;
    const base = { vehicle_cd: l.VehicleCD, vehicle_name: l.VehicleName, last_data_at: jstMinute(at) };
    const exp = byPlate.get(normalizePlate(l.VehicleName));
    if (exp === undefined) unjudged.push({ ...base, reason: "no_inspection" });
    else if (exp === null) unjudged.push({ ...base, reason: "expiry_unknown" });
    else if (exp < asOf) rows.push({ ...base, expires_on: exp });
  }

  return {
    as_of: asOf,
    stale_before: jstMinute(staleBefore),
    vehicles: logs.length,
    inspections: inspections.length,
    stale,
    rows,
    unjudged,
  };
}

const UNJUDGED_TEXT: Record<VehicleHealthUnjudged["reason"], string> = {
  no_inspection: "車検証と照合できない",
  expiry_unknown: "車検の期限が読めない",
};

/** メールの件名と本文 (text/plain)。0 件でも「該当なし」を送る (届かないのと区別するため)。 */
export function buildVehicleHealthMail(r: VehicleHealthReport): { subject: string; body: string } {
  const subject = `【車両点検】通信${STALE_MONTHS}か月以上なし・車検切れ ${r.rows.length} 台 (${r.as_of})`;
  const lines = [
    `デジタコの通信が ${STALE_MONTHS} か月以上ない (最終データが ${r.stale_before} より前) かつ 車検が切れている車両`,
    "",
  ];
  if (r.rows.length === 0) lines.push("該当なし");
  for (const row of r.rows) {
    lines.push(`- ${row.vehicle_name} (車輌CD ${row.vehicle_cd})  最終データ ${row.last_data_at}  車検期限 ${row.expires_on}`);
  }
  if (r.unjudged.length > 0) {
    lines.push("", `通信 ${STALE_MONTHS} か月以上なしだが車検を判定できなかった車両 (${r.unjudged.length} 台)`);
    for (const u of r.unjudged) {
      lines.push(`- ${u.vehicle_name} (車輌CD ${u.vehicle_cd})  最終データ ${u.last_data_at}  ${UNJUDGED_TEXT[u.reason]}`);
    }
  }
  lines.push(
    "",
    `見た車両 ${r.vehicles} 台 / 車検証 ${r.inspections} 件 / 通信 ${STALE_MONTHS} か月以上なし ${r.stale} 台`,
    "車検証は carins.ippoan.org、通信はデジタコの車輌現在地 (10 分おきの取り込み) の最終データ時刻。",
  );
  return { subject, body: lines.join("\n") };
}

/**
 * alc から 2 本を読んで一覧を組む (読むだけ)。tenant は呼び手が `DTAKO_ACCOUNTS` から引いた値で、
 * 要求の body からは作らない。どちらかが 2xx でなければ status つきで throw する
 * (「0 件」と「読めなかった」を取り違えない)。
 */
export async function loadVehicleHealthReport(
  rpc: AlcTenantDataForwarder,
  tenantId: string,
  now: Date,
): Promise<VehicleHealthReport> {
  const [logs, inspections] = await Promise.all([
    rpc.forwardAlcTenantData({ tenantId, path: "/api/dtako-logs/current", method: "GET" }),
    rpc.forwardAlcTenantData({ tenantId, path: "/api/car-inspections/current", method: "GET" }),
  ]);
  return buildVehicleHealthReport(
    parseDtakologsCurrent(JSON.parse(unwrapAlcTenantData("alc dtako-logs/current", logs))),
    parseCarInspectionsCurrent(JSON.parse(unwrapAlcTenantData("alc car-inspections/current", inspections))),
    now,
  );
}
