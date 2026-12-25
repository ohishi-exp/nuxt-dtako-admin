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
 * | `current_position` | 最後の卸が済んだ / 運送行が無い / 卸地の座標が引けない / **卸して走り出した** | 車輌動態の現在位置 | 今 |
 *
 * 「卸して走り出した」= 出発時刻 (卸日の `departAfterDeliveryHour` 時) を過ぎ、現在位置が卸地より
 * 営業所に近い。卸地のままだと、日付が変わるまで「卸地を今出る」と計算して予定が後ろへずれ続ける
 * (2026-12-25: 岡山で朝に卸して大阪市内まで戻った車に、岡山発の 0 時過ぎを出していた)。
 *
 * どちらも引けなければ `unknown` (ETA は null)。**欠測を 0 km に倒さない**
 * (`depot-distance.ts` と同じ規約) — 0 km は「もう着いている」という実在しうる値に化ける。
 *
 * ## 荷を積んだまま営業所に寄る (2026-12-05 追加)
 *
 * 長距離では、積んだ荷を納める前に帰着先の営業所に寄って土日を過ごすことがある
 * (例: 金曜に積み、大阪に寄って、月曜に関東で卸す)。最後の卸から戻る推定だけだと、その
 * 寄り道を帰着と取り違える。
 *
 * - **積んでいる荷** = 積日 (`sale_date`) が今日以前で、まだ卸し終えていない運送行
 *   (`findCargoOnBoard`)。積日が先の行は次の運行なので数えない
 * - **寄る見込み** (`forecastStopover`) = 営業所が「今の位置 → 次の納入先」の道筋にあり
 *   (寄り道が `stopoverMaxDetourKm` か直行の `stopoverMaxDetourRatio` 以内)、かつ
 *   営業所に着く日から納入日の前日までに**土日祝がある** / 1 日以上**余る** /
 *   **「積置休み」の行がある** (補助。後から入力されることが多い) のどれか
 * - 一番星には同じ車輌C の別の車 (枝番違い) が混ざるので、監視中の乗務員の行の枝番に
 *   絞ってから使う (`selectOwnRows`)
 *
 * ## 走行時間の簡易則
 *
 * `距離 × 迂回係数 ÷ 平均速度` に、連続運転 4 時間ごとの休憩 30 分と、
 * 1 日の運転 `dailyDriveHours` 時間ごとの休息 `restHours` 時間を足す
 * (改善基準告示の形をなぞった目安。法令判定ではない)。
 */
import { haversineKm, isValidLatLng } from "./depot-distance";
import { isJpHoliday } from "./jp-holiday";
import type { LatLng } from "./depot-distance";

/** 一番星 `/api/sales/vehicle-daily` の 1 行のうち、推定に使う列だけ。 */
export interface IchibanTripRow {
  /** 売上年月日 (`yyyy-mm-dd`)。運送行では積日。帰庫行・積置休み行の日付もここ。 */
  sale_date: string;
  /** 納入年月日 (`yyyy-mm-dd`)。NULL は null。 */
  delivery_date: string | null;
  customer_code: string;
  /** 卸地 (`着地域C → 地域N`、市区町村まで)。 */
  dest_area_name: string;
  item_name: string;
  /** 請求K。`"1"` は請求のみで走っていない行。 */
  request_kind: string;
  /** 乗務員CD。 */
  driver_code: string;
  /** 車輌C の枝番。**同じ車輌C の別の車** (`"00"` と `"01"`) が一番星には混ざる。 */
  vehicle_branch: string;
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
  /** 営業所に寄るとみなす寄り道 (km) の下限側の目安。 */
  stopoverMaxDetourKm: number;
  /** 営業所に寄るとみなす寄り道の、直行距離に対する割合。km と比べて大きい方を使う。 */
  stopoverMaxDetourRatio: number;
}

export const DEFAULT_RETURN_ETA_PARAMS: ReturnEtaParams = {
  detourFactor: 1.3,
  averageSpeedKmh: 60,
  departAfterDeliveryHour: 12,
  dailyDriveHours: 9,
  restHours: 8,
  stopoverMaxDetourKm: 30,
  stopoverMaxDetourRatio: 0.1,
};

/** 運行記録簿用の得意先 (休み・定時・帰庫などの金額 0 の行)。運送行ではない。 */
export const RECORD_BOOK_CUSTOMER = "000002";
/** 帰庫行の品名。 */
export const RETURN_ITEM_NAME = "帰庫";
/** 積んだまま休む日の品名 (運行記録簿用)。配車担当が**後から**入れることが多いので補助にとどめる。 */
export const STOCK_REST_ITEM_NAME = "積置休み";
/** 請求のみ (走っていない) の請求K。 */
const BILLING_ONLY_REQUEST_KIND = "1";

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type ReturnEtaBasis = "last_delivery" | "current_position" | "unknown";

export interface ReturnEtaInput {
  now: Date;
  depot: LatLng;
  /** いま営業所に途中で寄っている (帰着ではない) か。寄っている間は「寄る見込み」を出さない。 */
  stoppedAtDepot?: boolean;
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
  /** 荷を積んだまま帰着先の営業所に途中で寄る見込み。無ければ null。 */
  stopover?: StopoverForecast | null;
  /** 今日以降の「積置休み」行の日付 (昇順)。 */
  stockRestDates?: string[];
}

/**
 * 途中で営業所に寄る理由。
 * - `weekend` — 営業所に着く日から納入日の前日までに土日祝がある (キー名は保存済みの推定と
 *   揃えるため `weekend` のまま)
 * - `slack` — 営業所経由でも納入日の前日までに着いてしまう (1 日以上余る)
 * - `stock_rest` — 上の 2 つは無いが、その間に「積置休み」の行がある (補助)
 */
export type StopoverReason = "weekend" | "slack" | "stock_rest";

export interface StopoverForecast {
  /** 営業所に着く見込み (ISO 8601、UTC)。 */
  depotEta: string;
  reason: StopoverReason;
  /** 寄った後に向かう納入 (積んでいる荷のうち最も早いもの)。 */
  nextDelivery: { date: string; area: string };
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

/** 関門 (下関と門司の間)。本州と九州を陸路で行き来する車は必ずここを通る。 */
const KANMON: LatLng = { lat: 33.96, lng: 130.96 };

/**
 * 九州 (陸路で関門を通らずに行ける側) か。緯度経度の箱でおおまかに分ける。
 * 下関・宇部など関門の東側 (本州の西端) は九州の箱から外す。門司の一部が本州側に
 * 入るが、関門のすぐそばなので距離はほとんど変わらない。
 */
function isKyushu(p: LatLng): boolean {
  if (p.lat >= 34.0 || p.lng >= 131.95) return false;
  return !(p.lat > 33.93 && p.lng > 130.86);
}

/**
 * 2 点の間の道のりの目安 (km、直線ベース)。本州と九州をまたぐときは関門を経由させる。
 * 直線のままだと海の上を通り、広島 → 熊本のような便で北九州の営業所が「寄り道」に見える
 * (2026-12-05、直線だと寄り道 56km で、寄る見込みが出なかった)。
 */
export function legKm(a: LatLng, b: LatLng): number {
  if (isKyushu(a) === isKyushu(b)) return haversineKm(a, b) as number;
  return (haversineKm(a, KANMON) as number) + (haversineKm(KANMON, b) as number);
}

/** 運送行 (運行記録簿用でも請求のみでもない) か。 */
function isTransportRow(row: IchibanTripRow): boolean {
  return (
    row.customer_code !== RECORD_BOOK_CUSTOMER && row.request_kind !== BILLING_ONLY_REQUEST_KIND
  );
}

/**
 * この行より後に積んだ荷が既にあるか (積日が今日以前で、この行の積日より後の運送行)。
 * あれば、この行の荷はもう卸したとみなす。一番星の納入年月日は予定のまま残ることがあり
 * (2026-12-05: 愛知→福岡 納入 12/7 の後に、12/5 北九州積み→千葉 納入 12/7 が入っていた)、
 * 納入日だけで並べると卸し済みの荷を「最後の卸」に取り違える。
 */
function supersededByLaterLoad(row: IchibanTripRow, rows: readonly IchibanTripRow[], today: string): boolean {
  return rows.some(
    (other) => isTransportRow(other) && other.sale_date > row.sale_date && other.sale_date <= today,
  );
}

/**
 * 今日以降の運送行のうち、最後に卸すもの。後から積んだ荷がある行 (`supersededByLaterLoad`) は
 * 卸し済みとして除き、残りから納入年月日が最も遅いもの (同じ日なら積日が遅いもの) を選ぶ。
 */
export function findLastDelivery(
  rows: readonly IchibanTripRow[],
  today: string,
): IchibanTripRow | null {
  let last: IchibanTripRow | null = null;
  for (const row of rows) {
    if (!isTransportRow(row) || row.delivery_date === null) continue;
    if (row.delivery_date < today || supersededByLaterLoad(row, rows, today)) continue;
    const lastDate = last?.delivery_date as string;
    if (
      last === null ||
      row.delivery_date > lastDate ||
      (row.delivery_date === lastDate && row.sale_date > last.sale_date)
    ) {
      last = row;
    }
  }
  return last;
}

/** 監視中の乗務員の行の枝番に絞る。乗務員の行が無ければそのまま返す (絞れないので混ざりうる)。 */
export function selectOwnRows(
  rows: readonly IchibanTripRow[],
  driverCode: string | null,
): IchibanTripRow[] {
  let own: IchibanTripRow | null = null;
  for (const row of rows) {
    if (driverCode === null || row.driver_code !== driverCode) continue;
    if (own === null || row.sale_date > own.sale_date) own = row;
  }
  if (own === null) return [...rows];
  const branch = own.vehicle_branch;
  return rows.filter((row) => row.vehicle_branch === branch);
}

/** 卸し終えて走り出す時刻 (納入日の `departAfterDeliveryHour` 時 JST)。 */
function deliveryDoneAt(row: IchibanTripRow, params: ReturnEtaParams): Date {
  return jstDateAtHour(row.delivery_date as string, params.departAfterDeliveryHour);
}

/**
 * いま積んでいる荷のうち、最も早く卸すもの。**積日 (`sale_date`) が今日以前で、まだ卸し終えて
 * いない** 運送行を「積んでいる」とみなす。積日が先の行は次の運行なので数えない
 * (営業所に戻った後の運行がもう入っていても、帰着を「途中」と読み違えないため)。
 */
export function findCargoOnBoard(
  rows: readonly IchibanTripRow[],
  now: Date,
  params: ReturnEtaParams = DEFAULT_RETURN_ETA_PARAMS,
): IchibanTripRow | null {
  const today = jstDate(now);
  let next: IchibanTripRow | null = null;
  for (const row of rows) {
    if (!isTransportRow(row) || row.delivery_date === null || row.sale_date > today) continue;
    if (deliveryDoneAt(row, params) <= now || supersededByLaterLoad(row, rows, today)) continue;
    if (next === null || row.delivery_date < (next.delivery_date as string)) next = row;
  }
  return next;
}

/** 今日以降の積置休み行の日付 (重複なし・昇順)。 */
export function findStockRestDates(rows: readonly IchibanTripRow[], today: string): string[] {
  const dates = new Set<string>();
  for (const row of rows) {
    if (row.customer_code !== RECORD_BOOK_CUSTOMER || row.item_name.trim() !== STOCK_REST_ITEM_NAME) {
      continue;
    }
    if (row.sale_date >= today) dates.add(row.sale_date);
  }
  return [...dates].sort();
}

/** `from` から `toExclusive` の前日までの暦日 (`yyyy-mm-dd`)。 */
function datesBetween(from: string, toExclusive: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t < Date.parse(`${toExclusive}T00:00:00Z`); t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** 土曜・日曜・祝日 (振替休日・国民の休日を含む) か。 */
export function isDayOff(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6 || isJpHoliday(date);
}

/**
 * 積んでいる荷を卸しに行く途中で、帰着先の営業所に寄るか。
 *
 * 営業所が「今の位置 → 次の納入先」の道筋にある (寄り道が小さい) ことが前提。そのうえで、
 * 待つ理由があるときだけ寄るとみなす — 平日に通り過ぎるだけの車まで「寄る」と言わない。
 */
export function forecastStopover(input: {
  now: Date;
  depot: LatLng;
  position: LatLng | null;
  next: IchibanTripRow | null;
  nextPoint: LatLng | null;
  stockRestDates: readonly string[];
  params: ReturnEtaParams;
}): StopoverForecast | null {
  const { now, depot, position, next, nextPoint, params } = input;
  if (next === null || !isValidLatLng(position) || !isValidLatLng(nextPoint)) return null;
  // 3 点とも有効な座標なので haversineKm は null を返さない。
  const toDepot = legKm(position, depot);
  const depotToNext = legKm(depot, nextPoint);
  const direct = legKm(position, nextPoint);
  const detour = toDepot + depotToNext - direct;
  if (detour > Math.max(params.stopoverMaxDetourKm, direct * params.stopoverMaxDetourRatio)) return null;

  const deliveryDate = next.delivery_date as string;
  const depotEta = new Date(now.getTime() + travelMs(toDepot, params));
  const waitDates = datesBetween(jstDate(depotEta), deliveryDate);
  const reachDest = new Date(depotEta.getTime() + travelMs(depotToNext, params));
  let reason: StopoverReason | null = null;
  if (waitDates.some(isDayOff)) reason = "weekend";
  else if (daysBetween(jstDate(reachDest), deliveryDate) >= 1) reason = "slack";
  else if (input.stockRestDates.some((d) => waitDates.includes(d))) reason = "stock_rest";
  if (reason === null) return null;
  return {
    depotEta: depotEta.toISOString(),
    reason,
    nextDelivery: { date: deliveryDate, area: next.dest_area_name },
  };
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
  const afterDelivery = last ? deliveryDoneAt(last, params) : input.now;
  const leftDelivery =
    afterDelivery <= input.now &&
    isValidLatLng(input.position) &&
    isValidLatLng(lastPoint) &&
    legKm(input.position, input.depot) < legKm(lastPoint, input.depot);
  if (isValidLatLng(lastPoint) && !leftDelivery) {
    basis = "last_delivery";
    origin = lastPoint;
    if (afterDelivery > departAt) departAt = afterDelivery;
  } else if (isValidLatLng(input.position)) {
    basis = "current_position";
    origin = input.position;
  }

  const stockRestDates = findStockRestDates(input.rows, today);
  const next = input.stoppedAtDepot ? null : findCargoOnBoard(input.rows, input.now, params);
  const stopover = forecastStopover({
    now: input.now,
    depot: input.depot,
    position: input.position,
    next,
    nextPoint: next ? (input.areaPoints.get(next.dest_area_name) ?? null) : null,
    stockRestDates,
    params,
  });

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
      stopover,
      stockRestDates,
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
    stopover,
    stockRestDates,
  };
}
