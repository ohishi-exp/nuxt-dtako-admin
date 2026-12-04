/**
 * 監視対象車両の「営業所へのおおよその帰着予定」を推定する pure ロジック。
 *
 * ## 決まっていること (ユーザー決定 2026-12-04)
 *
 * - **推測が主。** 一番星に帰着日の列は無い。材料は 一番星の運送行の
 *   `delivery_date` (納入年月日 = 卸日) と `dest_area_name` (卸地、市区町村まで) と、
 *   theearth の車輌動態の現在位置。
 * - **「帰庫」行は補助。** 得意先 `000002` (運行記録簿用) の品名「帰庫」の行は配車担当が
 *   先に入れる予定の行 (実データで入力担当を確認済み)。推測を上書きせず、
 *   `plannedReturnDate` として並べ、推測と 1 日以上ずれたら `mismatchDays` に出す。
 * - **「空車回送」は使わない。** 実データでは次の積地への移動だった (営業所への帰着ではない)。
 * - **距離は直線 × 迂回係数** (外部の経路 API は使わない)。直線は道なりの下限なので係数で補う。
 *
 * ## 推定の 2 系統
 *
 * | basis | いつ | 出発点 | 出発時刻 |
 * |---|---|---|---|
 * | `last_delivery` | 最後の卸が**今日以降** | 卸地 (地理院で座標化した市区町村) | 卸日の `departAfterDeliveryHour` 時 (JST)。過ぎていれば今 |
 * | `current_position` | 最後の卸が済んだ / 運送行が無い / 卸地の座標が引けない | 車輌動態の現在位置 | 今 |
 *
 * どちらも引けなければ `unknown` (ETA は null)。**欠測を 0 km に倒さない**
 * (`depot-distance.ts` と同じ規約) — 0 km は「もう着いている」という実在しうる値に化ける。
 *
 * ## 走行時間の簡易則
 *
 * `距離 × 迂回係数 ÷ 平均速度` に、連続運転 4 時間ごとの休憩 30 分と、
 * 1 日の運転 `dailyDriveHours` 時間ごとの休息 `restHours` 時間を足す
 * (改善基準告示の形をなぞった目安。法令判定ではない)。
 */
import { haversineKm, isValidLatLng } from "./depot-distance";
import type { LatLng } from "./depot-distance";

/** 一番星 `/api/sales/vehicle-daily` の 1 行のうち、推定に使う列だけ。 */
export interface IchibanTripRow {
  /** 売上年月日 (`yyyy-mm-dd`)。帰庫行の日付はここ。 */
  sale_date: string;
  /** 納入年月日 (`yyyy-mm-dd`)。NULL は null。 */
  delivery_date: string | null;
  customer_code: string;
  /** 卸地 (`着地域C → 地域N`、市区町村まで)。 */
  dest_area_name: string;
  item_name: string;
  /** 請求K。`"1"` は請求のみで走っていない行。 */
  request_kind: string;
}

export interface ReturnEtaParams {
  /** 直線距離に掛ける迂回係数。 */
  detourFactor: number;
  /** 平均速度 (km/h)。 */
  averageSpeedKmh: number;
  /** 卸日の何時 (JST) に卸し終えて走り出すとみなすか。 */
  departAfterDeliveryHour: number;
  /** 1 日の運転時間の上限 (時間)。超えるごとに休息を足す。 */
  dailyDriveHours: number;
  /** 休息 (時間)。 */
  restHours: number;
}

export const DEFAULT_RETURN_ETA_PARAMS: ReturnEtaParams = {
  detourFactor: 1.3,
  averageSpeedKmh: 60,
  departAfterDeliveryHour: 12,
  dailyDriveHours: 9,
  restHours: 8,
};

/** 運行記録簿用の得意先 (休み・定時・帰庫などの金額 0 の行)。運送行ではない。 */
export const RECORD_BOOK_CUSTOMER = "000002";
/** 帰庫行の品名。 */
export const RETURN_ITEM_NAME = "帰庫";
/** 請求のみ (走っていない) の請求K。 */
const BILLING_ONLY_REQUEST_KIND = "1";

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type ReturnEtaBasis = "last_delivery" | "current_position" | "unknown";

export interface ReturnEtaInput {
  now: Date;
  depot: LatLng;
  /** 車輌動態の現在位置。GPS 未捕捉は null。 */
  position: LatLng | null;
  /** 当該車両の今日以前を含む一番星の行 (順不同)。 */
  rows: readonly IchibanTripRow[];
  /** 卸地 (`dest_area_name`) → 座標。引けなかった地域は null か未登録。 */
  areaPoints: ReadonlyMap<string, LatLng | null>;
  params?: ReturnEtaParams;
}

export interface ReturnEta {
  basis: ReturnEtaBasis;
  /** 帰着予定 (ISO 8601、UTC)。`unknown` は null。 */
  eta: string | null;
  /** 帰着予定の日付 (JST `yyyy-mm-dd`)。 */
  etaDate: string | null;
  /** 出発点から営業所までの直線距離 (km)。 */
  straightKm: number | null;
  /** 最後の卸 (今日以降のものだけ)。 */
  lastDelivery: { date: string; area: string } | null;
  /** 今日以降で最も早い「帰庫」行の日付 (JST `yyyy-mm-dd`)。 */
  plannedReturnDate: string | null;
  /** `etaDate - plannedReturnDate` (日)。どちらか欠ければ null。 */
  mismatchDays: number | null;
}

/** JST の暦日 (`yyyy-mm-dd`)。 */
export function jstDate(at: Date): string {
  return new Date(at.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** JST の `yyyy-mm-dd` の `hour` 時を UTC の Date にする。 */
function jstDateAtHour(date: string, hour: number): Date {
  return new Date(Date.parse(`${date}T00:00:00Z`) - JST_OFFSET_MS + hour * HOUR_MS);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** 直線距離 (km) から休憩・休息込みの所要時間 (ミリ秒)。 */
export function travelMs(straightKm: number, params: ReturnEtaParams): number {
  const driveHours = (straightKm * params.detourFactor) / params.averageSpeedKmh;
  const breaks = Math.floor(driveHours / 4) * 0.5;
  const rests = Math.floor(driveHours / params.dailyDriveHours) * params.restHours;
  return (driveHours + breaks + rests) * HOUR_MS;
}

/** 運送行 (運行記録簿用でも請求のみでもない) か。 */
function isTransportRow(row: IchibanTripRow): boolean {
  return (
    row.customer_code !== RECORD_BOOK_CUSTOMER && row.request_kind !== BILLING_ONLY_REQUEST_KIND
  );
}

/** 今日以降の運送行のうち、納入年月日が最も遅いもの。 */
export function findLastDelivery(
  rows: readonly IchibanTripRow[],
  today: string,
): IchibanTripRow | null {
  let last: IchibanTripRow | null = null;
  for (const row of rows) {
    if (!isTransportRow(row) || row.delivery_date === null) continue;
    if (row.delivery_date < today) continue;
    if (last === null || row.delivery_date > (last.delivery_date as string)) last = row;
  }
  return last;
}

/** 今日以降で最も早い帰庫行の日付。 */
export function findPlannedReturnDate(
  rows: readonly IchibanTripRow[],
  today: string,
): string | null {
  let first: string | null = null;
  for (const row of rows) {
    if (row.customer_code !== RECORD_BOOK_CUSTOMER || row.item_name.trim() !== RETURN_ITEM_NAME) {
      continue;
    }
    if (row.sale_date < today) continue;
    if (first === null || row.sale_date < first) first = row.sale_date;
  }
  return first;
}

export function estimateReturnEta(input: ReturnEtaInput): ReturnEta {
  const params = input.params ?? DEFAULT_RETURN_ETA_PARAMS;
  const today = jstDate(input.now);
  const plannedReturnDate = findPlannedReturnDate(input.rows, today);
  const last = findLastDelivery(input.rows, today);
  const lastDelivery = last ? { date: last.delivery_date as string, area: last.dest_area_name } : null;

  let basis: ReturnEtaBasis = "unknown";
  let origin: LatLng | null = null;
  let departAt = input.now;

  const lastPoint = last ? (input.areaPoints.get(last.dest_area_name) ?? null) : null;
  if (last && isValidLatLng(lastPoint)) {
    basis = "last_delivery";
    origin = lastPoint;
    const afterDelivery = jstDateAtHour(last.delivery_date as string, params.departAfterDeliveryHour);
    if (afterDelivery > departAt) departAt = afterDelivery;
  } else if (isValidLatLng(input.position)) {
    basis = "current_position";
    origin = input.position;
  }

  const straightKm = origin ? haversineKm(origin, input.depot) : null;
  if (straightKm === null) {
    return {
      basis: "unknown",
      eta: null,
      etaDate: null,
      straightKm: null,
      lastDelivery,
      plannedReturnDate,
      mismatchDays: null,
    };
  }
  const eta = new Date(departAt.getTime() + travelMs(straightKm, params));
  const etaDate = jstDate(eta);
  return {
    basis,
    eta: eta.toISOString(),
    etaDate,
    straightKm,
    lastDelivery,
    plannedReturnDate,
    mismatchDays: plannedReturnDate === null ? null : daysBetween(plannedReturnDate, etaDate),
  };
}
