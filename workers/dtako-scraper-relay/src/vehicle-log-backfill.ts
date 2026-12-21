/**
 * 1 台の 1 日分の動態を theearth の**動態履歴** (F-DOV0010) から取り直し、`dtako_logs` に
 * **無い時刻だけ**足す口の pure 部分 (Refs ippoan/alc-app#1214)。
 *
 * 点呼簿 (alc-app) は電話の位置を `dtako_logs` から乗務員コードで引く
 * (`driver_name` が `"(社員番号)"` で始まる行、前後 15 分)。`dtako_logs` は 10 分 tick
 * (`vehicle-state-ingest.ts`) が**現在地**だけを入れるので、始業・終業の時刻の位置が抜けることがある。
 * 点呼簿の車両の行の「この車のその日の動態を取り直す」ボタンがこの口を押す。theearth への通信と
 * 送信は DO (`runVehicleLogBackfillJob`) が持ち、ここは **どの車か・どの行を送るか・数え方** だけを決める。
 *
 * ## 既存の行は潰さない (`?on_conflict=skip`)
 *
 * 上流 (alc-dtako-worker) の bulk は `ON CONFLICT (tenant_id, data_date_time, vehicle_cd) DO UPDATE` で
 * **全列を上書き**する。動態履歴から取れる列は少ない (支店・方位・色などが無い) ので、そのまま送ると
 * 10 分 tick が入れた濃い行を薄い行で潰す。取り直しの送信にだけ `?on_conflict=skip` を付け、
 * 上流に `DO NOTHING` で足させる (印の無い 10 分 tick は今まで通り上書き)。
 *
 * ## 車の特定
 *
 * 画面が送るのは「車番」の数字 (`vehicle_no`)。①現在地一覧の `VehicleCD` (先頭 0 を除く) が
 * 完全一致する車 → ②無ければ `VehicleName` の末尾の数字 (NFKC・ハイフン除去・先頭 0 除去) が
 * 一致する車。一連番号が同じ車が別の地名で居る (例: 堺…3181 は CD 3181、佐賀…3181 は CD 13181 =
 * CD の頭に補助の 1) ので、CD で指せる車は ① で確定させ、② で 2 台以上なら候補の車名を全部返す。
 *
 * ## 時刻 (PK) は 10 分 tick と同じ文字列にする
 *
 * 履歴の日時は `"MM/DD HH:mm"` で年が無い。年を `read_date` から補って `"YY/MM/DD HH:mm"` にし、
 * **必ず** `toDtakoLogsDataDateTime` を通す (10 分 tick と同じ関数。違う文字列だと同じ瞬間が
 * 2 行に割れる)。`read_date` は JST の日付の文字列のまま扱い、`new Date(read_date)` は使わない。
 *
 * 取り込み履歴 (`recordCronScrapeHistory`)・通知は書かない (`alc-upload-recent.ts` と同じ理由)。
 */
import {
  unwrapAlcTenantData,
  type AlcTenantDataForwarder,
} from "./alc-tenant-rpc";
import type { VehicleLogPointRaw } from "./theearth-venus-client";
import {
  DTAKO_LOGS_BULK_PATH,
  parseDtakoLogsBulkResponse,
  toDtakoLogsDataDateTime,
} from "./vehicle-state-ingest";

/** 1 回の POST に載せる行数 (上流の `CHUNK_SIZE` と同じ)。 */
export const VEHICLE_LOG_BACKFILL_CHUNK = 500;

/** 既存の行を潰さない印 (上流 alc-dtako-worker の bulk が `DO NOTHING` に切り替える)。 */
export const VEHICLE_LOG_BACKFILL_SEARCH = "?on_conflict=skip";

/** NFKC にしてハイフンの類と空白を除く (全角の数字・ハイフンを半角の数字だけにする)。 */
function normalizeDigits(raw: string): string {
  return raw.normalize("NFKC").replace(/[\s\-‐‑‒–—―−ー]/g, "");
}

/** 先頭の 0 を除く (全部 0 なら "0")。 */
function stripLeadingZeros(digits: string): string {
  return digits.replace(/^0+(?=\d)/, "");
}

/** `vehicle_no` を検査する。NFKC・ハイフン除去のあと数字 1〜6 桁だけ。返すのは先頭 0 を除いた値。 */
export function parseVehicleNo(raw: unknown): { vehicleNo: string } | { error: string } {
  const value = typeof raw === "string" ? normalizeDigits(raw) : "";
  if (!/^\d{1,6}$/.test(value)) {
    return { error: `vehicle_no は車番の数字 (1〜6 桁) で指定してください: "${typeof raw === "string" ? raw : ""}"` };
  }
  return { vehicleNo: stripLeadingZeros(value) };
}

/** 現在地一覧 (`getVehicleStatesRaw`) の 1 台。 */
export type VehicleStateRow = Record<string, unknown>;

function cdOf(row: VehicleStateRow): string | null {
  const cd = row.VehicleCD;
  const s = typeof cd === "number" ? String(cd) : typeof cd === "string" ? cd.trim() : "";
  return /^\d+$/.test(s) ? stripLeadingZeros(s) : null;
}

function nameOf(row: VehicleStateRow): string {
  return typeof row.VehicleName === "string" ? row.VehicleName : "";
}

function nameTailOf(row: VehicleStateRow): string | null {
  const m = normalizeDigits(nameOf(row)).match(/(\d+)$/);
  return m ? stripLeadingZeros(m[1]) : null;
}

export type FindVehicleResult =
  | { row: VehicleStateRow; vehicleCd: string; vehicleName: string }
  | { error: string };

/** ① `VehicleCD` の完全一致 → ② 車名の末尾の数字。0 台は `vehicle_not_found`、② で 2 台以上は
 * `vehicle_ambiguous` (候補の車名を全部入れる。CD で指定し直せるように)。 */
export function findVehicle(rows: ReadonlyArray<VehicleStateRow>, vehicleNo: string): FindVehicleResult {
  const found = (row: VehicleStateRow) => ({ row, vehicleCd: cdOf(row) as string, vehicleName: nameOf(row) });
  const byCd = rows.find((row) => cdOf(row) === vehicleNo);
  if (byCd) return found(byCd);
  const byName = rows.filter((row) => cdOf(row) !== null && nameTailOf(row) === vehicleNo);
  if (byName.length === 1) return found(byName[0]);
  if (byName.length === 0) return { error: "vehicle_not_found" };
  return { error: `vehicle_ambiguous: 候補 ${byName.map((r) => `${nameOf(r)} (CD ${cdOf(r)})`).join(" / ")}` };
}

const LOG_DATETIME_RE = /^(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2})$/;

/**
 * 履歴の `"MM/DD HH:mm"` に `read_date` (`YYYY-MM-DD`) の年を補い `"YY/MM/DD HH:mm"` にする。
 * 点の月が `read_date` の月より後なら前の年 (read_date が 1/1 で点が 12/31)。形が読めなければ null。
 */
export function withYear(datetime: string | null, readDate: string): string | null {
  const m = datetime === null ? null : LOG_DATETIME_RE.exec(datetime);
  if (!m) return null;
  const readYear = Number(readDate.slice(0, 4));
  const readMonth = Number(readDate.slice(5, 7));
  const year = Number(m[1]) > readMonth ? readYear - 1 : readYear;
  const p2 = (s: string) => s.padStart(2, "0");
  return `${String(year % 100).padStart(2, "0")}/${p2(m[1])}/${p2(m[2])} ${p2(m[3])}:${p2(m[4])}`;
}

/** `"(1442)氏名"` の 1442。形が違えば null。 */
export function driverCdOf(driverName: string | null): number | null {
  const m = driverName === null ? null : /^\((\d+)\)/.exec(driverName);
  return m ? Number(m[1]) : null;
}

/** 現在地一覧の行から写す、車に固定の列 (無い時刻の行を少しでも濃くする)。 */
const VEHICLE_FIXED_KEYS = ["__type", "BranchCD", "BranchName"] as const;

/**
 * 履歴の 1 点 → `DtakologInput` (PascalCase)。日時が読めない点は null (送らない — 既定の時刻に
 * 落ちて別の点と同じ PK になるため)。値の無い列は**キーごと出さない** (上流の既定値に任せる。
 * `null` は Option でない列 (`BranchCD` 等) で body 全体が 422 になる)。
 */
export function toBackfillRecord(
  point: VehicleLogPointRaw,
  vehicle: VehicleStateRow,
  readDate: string,
): Record<string, unknown> | null {
  const dataDateTime = withYear(point.dataDatetime, readDate);
  if (dataDateTime === null) return null;
  const record: Record<string, unknown> = {};
  for (const key of VEHICLE_FIXED_KEYS) {
    if (vehicle[key] !== undefined && vehicle[key] !== null) record[key] = vehicle[key];
  }
  const put = (key: string, value: unknown) => {
    if (value !== null) record[key] = value;
  };
  record.VehicleCD = Number(cdOf(vehicle));
  record.VehicleName = nameOf(vehicle);
  record.DataDateTime = toDtakoLogsDataDateTime(dataDateTime);
  put("ComuDateTime", withYear(point.comuDatetime, readDate));
  // ★ DDMM の生値のまま (十進度にしない)。
  put("GPSLatitude", point.rawLatitude);
  put("GPSLongitude", point.rawLongitude);
  put("Speed", point.speed);
  // 上流の Revo は i32。小数が来たら body 全体が 422 になるので送らない。
  put("Revo", point.revo !== null && Number.isInteger(point.revo) ? point.revo : null);
  put("AllState", point.state);
  put("State2", point.roadType);
  put("AddressDispC", point.address);
  put("ReciveTypeName", point.dataType);
  // ★ 生の "(コード)氏名" のまま (点呼簿はこの先頭の "(コード)" で引く)。
  put("DriverName", point.driverName);
  put("DriverCD", driverCdOf(point.driverName));
  return record;
}

/** 直近 1 回の結末 (`GET /cron/vehicle-log-backfill/last` が返す形)。受け付けた時点で
 * `started_at`/`finished_at` が null の 1 件を置き、始まり・終わりで上書きする。 */
export interface VehicleLogBackfillLastRun {
  comp_id: string;
  read_date: string;
  vehicle_no: string;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** 特定した車の CD・車名 (null = 特定まで届いていない)。 */
  vehicle_cd: string | null;
  vehicle_name: string | null;
  /** 履歴の点の数 (null = 履歴まで届いていない)。 */
  points: number | null;
  /** 上流へ送った行の数 (既に在って足されなかった行も含む)。 */
  sent: number;
  error?: string;
}

/** `runVehicleLogBackfill` が外 (theearth・alc) に触る口。DO が束ねて渡す。 */
export interface VehicleLogBackfillDeps {
  /** 現在地一覧 (全事業所、全車)。 */
  listVehicles(): Promise<VehicleStateRow[]>;
  /** 1 台の 1 日分の動態履歴 (`day` は `YYYY/MM/DD`)。 */
  fetchTrack(vehicleCd: string, day: string): Promise<VehicleLogPointRaw[]>;
  rpc: AlcTenantDataForwarder;
  tenantId: string;
}

export interface VehicleLogBackfillResult {
  vehicle_cd: string | null;
  vehicle_name: string | null;
  points: number | null;
  sent: number;
  error?: string;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 1 台の 1 日分: 車を特定し、履歴を取り、`?on_conflict=skip` で 500 行ずつ送る。 */
export async function runVehicleLogBackfill(
  deps: VehicleLogBackfillDeps,
  readDate: string,
  vehicleNo: string,
): Promise<VehicleLogBackfillResult> {
  const result: VehicleLogBackfillResult = { vehicle_cd: null, vehicle_name: null, points: null, sent: 0 };
  let found: FindVehicleResult;
  try {
    found = findVehicle(await deps.listVehicles(), vehicleNo);
  } catch (err) {
    result.error = `現在地一覧を取れませんでした: ${messageOf(err)}`;
    return result;
  }
  if ("error" in found) {
    result.error = found.error;
    return result;
  }
  result.vehicle_cd = found.vehicleCd;
  result.vehicle_name = found.vehicleName;

  let points: VehicleLogPointRaw[];
  try {
    points = await deps.fetchTrack(found.vehicleCd, readDate.replace(/-/g, "/"));
  } catch (err) {
    result.error = `動態履歴 (F-DOV0010) を取れませんでした: ${messageOf(err)}`;
    return result;
  }
  result.points = points.length;
  const records = points
    .map((p) => toBackfillRecord(p, found.row, readDate))
    .filter((r): r is Record<string, unknown> => r !== null);

  for (let start = 0; start < records.length; start += VEHICLE_LOG_BACKFILL_CHUNK) {
    const chunk = records.slice(start, start + VEHICLE_LOG_BACKFILL_CHUNK);
    try {
      const body = unwrapAlcTenantData(
        "alc dtako-logs bulk (backfill)",
        await deps.rpc.forwardAlcTenantData({
          tenantId: deps.tenantId,
          path: DTAKO_LOGS_BULK_PATH,
          search: VEHICLE_LOG_BACKFILL_SEARCH,
          method: "POST",
          body: JSON.stringify(chunk),
          contentType: "application/json",
        }),
      );
      if (!parseDtakoLogsBulkResponse(body).success) {
        throw new Error(`success=true を返しませんでした: ${body.slice(0, 300)}`);
      }
    } catch (err) {
      result.error = `${DTAKO_LOGS_BULK_PATH} へ送れませんでした (${start + 1} 行目から): ${messageOf(err)}`;
      return result;
    }
    result.sent += chunk.length;
  }
  return result;
}
