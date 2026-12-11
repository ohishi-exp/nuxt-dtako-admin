/**
 * 監視対象車両の帰着予定 — 登録・10 分 tick での再計算・帰着の通知・毎朝の一覧。
 *
 * 推定そのものは `return-eta.ts`。ここはその周り (D1・一番星・地理院・LINE WORKS) を
 * **引数で受けて**つなぐ。DO (`dtako-scraper-relay-do.ts`) は deps を作って呼ぶだけにし、
 * 判断はすべてここに置く (node vitest の 100% gate に載せるため)。
 *
 * ## 流れ
 *
 * 1. 画面が車両を選んで登録する (`return_watches` に active 1 行、帰着先の営業所つき)。
 *    車両の一覧は 10 分 tick が D1 に置いた最新の車輌動態 (`return_vehicle_snapshots`)。
 * 2. 10 分 tick (車輌動態の取り込みと同じ回。**theearth への追加ログインなし**) が、
 *    active の車両ごとに一番星の行を引き、卸地を座標にし、ETA を出し直して D1 に書く。
 * 3. 営業所の近くで「運行終了 / 運行外」になったら帰着とみなし、LINE WORKS へ 1 通送って
 *    status を ended にする。**ただし卸していない荷を積んだままなら「途中で寄った」**
 *    (土日祝を営業所で過ごす等) として 1 通だけ送り、監視を続ける。営業所を離れたらまた
 *    帰着を待つ (2026-12-05、積んだまま大阪に寄った 2 台を帰着として終わらせていた)。
 * 4. 毎朝 8:00 (JST) に active の一覧を 1 通送る。日付が変わった ETA は「変更」と書く。
 * 5. 「ずっと監視」(`keep_watching`) の監視は、帰着しても終わらせず帰着の 1 通を送ってから
 *    「次の出発待ち」(departed_at / stopover_at / 推定を空) に戻す。営業所を離れたらまた 2. から。
 *    北九州・大阪で毎運行登録し直していたため (2026-12-11)。乗務員は出発のたびに付け直す。
 *
 * 宛先は plain 変数 `RETURN_ETA_TARGET` (個人宛て `{"recipient_id":"…"}` を想定。値は
 * commit しない)。未設定は fail-closed で、送らなかったことをログに出す。
 */
import { haversineKm, isValidLatLng } from "./depot-distance";
import type { LatLng } from "./depot-distance";
import { plate4OfVehicleCd } from "./etc-card-register";
import {
  estimateReturnEta,
  findCargoOnBoard,
  findLastDelivery,
  isDayOff,
  jstDate,
  selectOwnRows,
  type IchibanTripRow,
  type ReturnEta,
  type StopoverReason,
} from "./return-eta";
import type { VehicleStatePoint } from "./theearth-venus-client";

export const RETURN_ETA_TARGET_VAR = "RETURN_ETA_TARGET";

export interface ReturnDepot {
  key: string;
  name: string;
  point: LatLng;
}

/**
 * 帰着先の営業所。座標はオーナーから受けた所在地 (公開情報) を国土地理院の住所検索で
 * 引いたもの (2026-12-04)。番地まで当たらず町名の代表点になったものもあるが、
 * 帰着の判定半径 ([`DEPOT_ARRIVAL_RADIUS_KM`]) と直線距離の推定には十分。
 *
 * `depot-distance.ts` の `DEPOTS` (回送距離の試算用、帯広/釧路) には足さない —
 * あちらのキーは kyuyo-mcp の tool の引数になっていて、足すと tool の形が変わる。
 */
export const RETURN_DEPOTS: readonly ReturnDepot[] = [
  { key: "honsha", name: "本社営業所", point: { lat: 32.892361, lng: 129.980682 } },
  { key: "saga", name: "佐賀営業所", point: { lat: 33.264709, lng: 130.207718 } },
  { key: "morodomi", name: "諸富営業所", point: { lat: 33.23048, lng: 130.373581 } },
  { key: "hiroshima", name: "広島営業所", point: { lat: 34.420567, lng: 132.710403 } },
  { key: "osaka", name: "大阪営業所", point: { lat: 34.507977, lng: 135.487686 } },
  { key: "obihiro", name: "帯広営業所", point: { lat: 43.051834, lng: 143.184235 } },
  { key: "kitakyushu", name: "北九州営業所", point: { lat: 33.886925, lng: 130.682312 } },
  { key: "shiga", name: "滋賀中継所", point: { lat: 34.956387, lng: 136.238876 } },
];

export function findReturnDepot(key: string): ReturnDepot | null {
  return RETURN_DEPOTS.find((d) => d.key === key) ?? null;
}

/** 営業所から何 km 以内で止まったら帰着とみなすか。所在地が町名の代表点のものもあるので広めにとる。 */
export const DEPOT_ARRIVAL_RADIUS_KM = 2;
/** 帰着とみなす総合状態。走行中に営業所の前を通っただけでは終わらせない。 */
const ARRIVED_STATES = new Set(["運行終了", "運行外"]);

/** 一番星を引く範囲 (今日の何日前〜何日後)。長距離は卸が 1 週間以上先のことがある。 */
const ICHIBAN_LOOKBACK_DAYS = 3;
const ICHIBAN_LOOKAHEAD_DAYS = 21;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// 車輌動態
// ---------------------------------------------------------------------------

/** 画面に出す車両 1 台 (tick が D1 に置く最新の写し)。 */
export interface VehicleSnapshot {
  vehicleCd: string;
  vehicleName: string | null;
  driverCode: string | null;
  driverName: string | null;
  lat: number | null;
  lng: number | null;
  allState: string | null;
  dataDatetime: string | null;
  address: string | null;
}

const DRIVER_NAME_RE = /^\((\d+)\)\s*(.*)$/;

/** theearth の乗務員表示 `(1623)花田　和夫` を乗務員CD と氏名に分ける。`(0)` は乗務員なし。 */
export function parseDriverName(raw: string | null): { code: string | null; name: string | null } {
  const s = (raw ?? "").trim();
  const m = DRIVER_NAME_RE.exec(s);
  if (m === null) return { code: null, name: s === "" ? null : s };
  const code = m[1] === "0" ? null : m[1];
  const name = m[2].trim();
  return { code, name: name === "" ? null : name };
}

export function toVehicleSnapshots(points: readonly VehicleStatePoint[]): VehicleSnapshot[] {
  const out: VehicleSnapshot[] = [];
  for (const p of points) {
    if (p.vehicleCd === null) continue;
    const driver = parseDriverName(p.driverName);
    out.push({
      vehicleCd: p.vehicleCd,
      vehicleName: p.vehicleName,
      driverCode: driver.code,
      driverName: driver.name,
      lat: p.latitude,
      lng: p.longitude,
      allState: p.allState,
      dataDatetime: p.dataDatetime,
      address: p.address,
    });
  }
  return out;
}

function snapshotPoint(v: VehicleSnapshot): LatLng | null {
  if (v.lat === null || v.lng === null) return null;
  const point = { lat: v.lat, lng: v.lng };
  return isValidLatLng(point) ? point : null;
}

/** 営業所からの直線距離 (km)。位置が無ければ null。 */
function kmFromDepot(v: VehicleSnapshot, depot: ReturnDepot): number | null {
  const point = snapshotPoint(v);
  return point === null ? null : haversineKm(point, depot.point);
}

/** 営業所の半径の外にいるか (= 出発している)。位置が無ければ false。 */
export function isAwayFromDepot(v: VehicleSnapshot, depot: ReturnDepot): boolean {
  const km = kmFromDepot(v, depot);
  return km !== null && km > DEPOT_ARRIVAL_RADIUS_KM;
}

/** 営業所の近くで運行を終えたか。**一度営業所を離れたあと** (`departed_at` あり) の呼び手だけが使う。 */
export function hasArrived(v: VehicleSnapshot, depot: ReturnDepot): boolean {
  if (v.allState === null || !ARRIVED_STATES.has(v.allState.trim())) return false;
  const km = kmFromDepot(v, depot);
  return km !== null && km <= DEPOT_ARRIVAL_RADIUS_KM;
}

/** theearth の VehicleCD → 一番星の車輌C (ナンバー下 4 桁を 0 埋め 4 桁)。 */
export function ichibanVehicleCode(vehicleCd: string): string | null {
  const plate4 = plate4OfVehicleCd(vehicleCd);
  return plate4 === null ? null : plate4.padStart(4, "0");
}

// ---------------------------------------------------------------------------
// 一番星
// ---------------------------------------------------------------------------

export function ichibanTripsPath(vehicle4: string, now: Date): string {
  const from = jstDate(new Date(now.getTime() - ICHIBAN_LOOKBACK_DAYS * DAY_MS));
  const to = jstDate(new Date(now.getTime() + ICHIBAN_LOOKAHEAD_DAYS * DAY_MS));
  const q = new URLSearchParams({ from, to, vehicle: vehicle4, limit: "500" });
  return `/api/sales/vehicle-daily?${q.toString()}`;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** `/api/sales/vehicle-daily` の応答から推定に使う列だけを取る。`delivery_date` が無い
 * 旧版の Worker でも null として読む (現在位置からの推定に落ちるだけ)。 */
export function parseIchibanTrips(body: unknown): IchibanTripRow[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error("一番星の運転日報明細の形が違います (data が配列でない)");
  return data.map((r: Record<string, unknown>) => ({
    sale_date: str(r.sale_date),
    delivery_date: typeof r.delivery_date === "string" && r.delivery_date !== "" ? r.delivery_date : null,
    customer_code: str(r.customer_code),
    dest_area_name: str(r.dest_area_name).trim(),
    item_name: str(r.item_name),
    request_kind: str(r.request_kind),
    driver_code: str(r.driver_code),
    vehicle_branch: str(r.vehicle_branch),
  }));
}

// ---------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------

export interface ReturnWatchDb {
  prepare(sql: string): {
    bind(...args: unknown[]): {
      /** D1 は常に `results` を返す (0 件は空配列)。 */
      all<T>(): Promise<{ results: T[] }>;
      run(): Promise<unknown>;
    };
  };
}

export interface ReturnWatchRow {
  id: number;
  comp_id: string;
  vehicle_cd: string;
  vehicle_name: string | null;
  driver_code: string | null;
  driver_name: string | null;
  depot_key: string;
  status: string;
  created_at: string;
  ended_at: string | null;
  eta_json: string | null;
  eta_date: string | null;
  prev_eta_date: string | null;
  eta_updated_at: string | null;
  /** 営業所の外で初めて見えた時刻。これが入るまでは帰着とみなさない (登録時に営業所にいた車両を即終わらせない)。 */
  departed_at: string | null;
  /** 荷を積んだまま営業所に寄って停まっている間だけ入る (寄ったと見えた時刻)。離れたら消す。 */
  stopover_at: string | null;
  /** 今日だけ 1 時間ごとに、この 1 台を送る日 (JST)。null は送らない。 */
  hourly_until: string | null;
  /** 1 時間ごとの 1 通を最後に送った時刻。 */
  hourly_sent_at: string | null;
  /** 1 = ずっと監視 (帰着しても終わらせず、次の出発待ちに戻す)。 */
  keep_watching: number;
}

const WATCH_COLUMNS =
  "id, comp_id, vehicle_cd, vehicle_name, driver_code, driver_name, depot_key, status, created_at, " +
  "ended_at, eta_json, eta_date, prev_eta_date, eta_updated_at, departed_at, stopover_at, hourly_until, hourly_sent_at, keep_watching";

export async function listActiveWatches(db: ReturnWatchDb, compId: string): Promise<ReturnWatchRow[]> {
  const res = await db
    .prepare(`SELECT ${WATCH_COLUMNS} FROM return_watches WHERE comp_id = ? AND status = 'active' ORDER BY id`)
    .bind(compId)
    .all<ReturnWatchRow>();
  return res.results;
}

/** 画面の一覧: active と、`sinceIso` 以降に終わったもの。 */
export async function listWatchesForView(
  db: ReturnWatchDb,
  compId: string,
  sinceIso: string,
): Promise<ReturnWatchRow[]> {
  const res = await db
    .prepare(
      `SELECT ${WATCH_COLUMNS} FROM return_watches WHERE comp_id = ? ` +
        "AND (status = 'active' OR (status = 'ended' AND ended_at >= ?)) ORDER BY status, id",
    )
    .bind(compId, sinceIso)
    .all<ReturnWatchRow>();
  return res.results;
}

export async function saveVehicleSnapshot(
  db: ReturnWatchDb,
  compId: string,
  vehicles: readonly VehicleSnapshot[],
  now: Date,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO return_vehicle_snapshots (comp_id, vehicles_json, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT (comp_id) DO UPDATE SET vehicles_json = excluded.vehicles_json, updated_at = excluded.updated_at",
    )
    .bind(compId, JSON.stringify(vehicles), now.toISOString())
    .run();
}

export async function loadVehicleSnapshot(
  db: ReturnWatchDb,
  compId: string,
): Promise<{ vehicles: VehicleSnapshot[]; updatedAt: string | null }> {
  const res = await db
    .prepare("SELECT vehicles_json, updated_at FROM return_vehicle_snapshots WHERE comp_id = ?")
    .bind(compId)
    .all<{ vehicles_json: string; updated_at: string }>();
  const row = res.results[0];
  if (!row) return { vehicles: [], updatedAt: null };
  return { vehicles: JSON.parse(row.vehicles_json) as VehicleSnapshot[], updatedAt: row.updated_at };
}

async function loadAreaPoints(db: ReturnWatchDb, names: readonly string[]): Promise<Map<string, LatLng | null>> {
  const out = new Map<string, LatLng | null>();
  if (names.length === 0) return out;
  const res = await db
    .prepare(`SELECT area_name, lat, lng FROM return_area_points WHERE area_name IN (${names.map(() => "?").join(", ")})`)
    .bind(...names)
    .all<{ area_name: string; lat: number | null; lng: number | null }>();
  for (const r of res.results) {
    // lat と lng は saveAreaPoint が必ず対で書く (引けなかった地域は両方 NULL)。
    out.set(r.area_name, r.lat === null ? null : { lat: r.lat, lng: r.lng as number });
  }
  return out;
}

async function saveAreaPoint(db: ReturnWatchDb, name: string, point: LatLng | null, now: Date): Promise<void> {
  await db
    .prepare(
      "INSERT INTO return_area_points (area_name, lat, lng, fetched_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (area_name) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, fetched_at = excluded.fetched_at",
    )
    .bind(name, point?.lat ?? null, point?.lng ?? null, now.toISOString())
    .run();
}

async function saveEta(db: ReturnWatchDb, row: ReturnWatchRow, eta: ReturnEta, now: Date): Promise<void> {
  const changed = row.eta_date !== null && eta.etaDate !== null && row.eta_date !== eta.etaDate;
  await db
    .prepare(
      "UPDATE return_watches SET eta_json = ?, eta_date = ?, prev_eta_date = ?, eta_updated_at = ? " +
        "WHERE id = ? AND status = 'active'",
    )
    .bind(JSON.stringify(eta), eta.etaDate, changed ? row.eta_date : row.prev_eta_date, now.toISOString(), row.id)
    .run();
}

/** 登録時に乗務員が付いていなかった監視へ、後から付いた乗務員を書く (空のときだけ。上書きしない)。 */
async function fillDriver(db: ReturnWatchDb, id: number, code: string, name: string | null): Promise<void> {
  await db
    .prepare("UPDATE return_watches SET driver_code = ?, driver_name = ? WHERE id = ? AND driver_code IS NULL")
    .bind(code, name, id)
    .run();
}

async function markDeparted(db: ReturnWatchDb, id: number, now: Date): Promise<void> {
  await db
    .prepare("UPDATE return_watches SET departed_at = ? WHERE id = ? AND departed_at IS NULL")
    .bind(now.toISOString(), id)
    .run();
}

/** ずっと監視の出発: 乗務員を今の車輌動態の値に付け直す (前の運行の乗務員のままだと一番星の枝番がずれる)。 */
async function replaceDriver(db: ReturnWatchDb, id: number, code: string, name: string | null): Promise<void> {
  await db
    .prepare("UPDATE return_watches SET driver_code = ?, driver_name = ? WHERE id = ?")
    .bind(code, name, id)
    .run();
}

/** ずっと監視の帰着: active のまま次の出発待ちに戻す (推定・寄り道・前の日付・1 時間ごとも空に)。 */
async function rearmWatch(db: ReturnWatchDb, id: number): Promise<void> {
  await db
    .prepare(
      "UPDATE return_watches SET departed_at = NULL, stopover_at = NULL, eta_json = NULL, eta_date = NULL, " +
        "prev_eta_date = NULL, eta_updated_at = NULL, hourly_until = NULL WHERE id = ? AND status = 'active'",
    )
    .bind(id)
    .run();
}

/** ずっと監視で、営業所を離れるのを待っている (帰着の後・登録直後)。 */
export function isWaitingDeparture(row: Pick<ReturnWatchRow, "keep_watching" | "departed_at">): boolean {
  return row.keep_watching === 1 && row.departed_at === null;
}

async function setStopover(db: ReturnWatchDb, id: number, at: Date | null): Promise<void> {
  await db
    .prepare("UPDATE return_watches SET stopover_at = ? WHERE id = ?")
    .bind(at === null ? null : at.toISOString(), id)
    .run();
}

async function endWatch(db: ReturnWatchDb, id: number, status: "ended" | "cancelled", now: Date): Promise<void> {
  await db
    .prepare("UPDATE return_watches SET status = ?, ended_at = ? WHERE id = ? AND status = 'active'")
    .bind(status, now.toISOString(), id)
    .run();
}

// ---------------------------------------------------------------------------
// 文面
// ---------------------------------------------------------------------------

function jstMinute(iso: string): string {
  const d = new Date(Date.parse(iso) + 9 * 60 * 60 * 1000).toISOString();
  return `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))} ${d.slice(11, 16)}`;
}

function mdOf(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

function whoOf(row: ReturnWatchRow): string {
  return [row.vehicle_name ?? row.vehicle_cd, row.driver_name].filter((v) => v).join(" ");
}

export function buildArrivedMessage(row: ReturnWatchRow, depot: ReturnDepot, v: VehicleSnapshot, now: Date): string {
  const keep = row.keep_watching === 1 ? "。ずっと監視なので次の出発を待ちます" : "";
  return `【帰着】${whoOf(row)} が${depot.name}に戻りました (${v.allState}, ${jstMinute(now.toISOString())} 確認)${keep}`;
}

/** 積んだまま寄った通知。土日祝をはさむならそう書く。 */
export function buildStopoverMessage(
  row: ReturnWatchRow,
  depot: ReturnDepot,
  v: VehicleSnapshot,
  cargo: IchibanTripRow,
  now: Date,
): string {
  const date = cargo.delivery_date as string;
  const weekend = hasDayOffBetween(jstDate(now), date) ? "土日祝をはさんで " : "";
  return (
    `【途中で寄った】${whoOf(row)} が${depot.name}に寄りました (${v.allState}, ${jstMinute(now.toISOString())} 確認)。` +
    `${weekend}${mdOf(date)} ${cargo.dest_area_name || "卸地不明"} 卸しの荷が残っているので監視を続けます`
  );
}

function hasDayOffBetween(from: string, toExclusive: string): boolean {
  for (let t = Date.parse(`${from}T00:00:00Z`); t < Date.parse(`${toExclusive}T00:00:00Z`); t += DAY_MS) {
    if (isDayOff(new Date(t).toISOString().slice(0, 10))) return true;
  }
  return false;
}

const STOPOVER_REASON_LABEL: Record<StopoverReason, string> = {
  weekend: "土日祝",
  slack: "日程に余裕",
  stock_rest: "積置休み",
};

function parseEta(row: ReturnWatchRow): ReturnEta | null {
  if (row.eta_json === null) return null;
  try {
    return JSON.parse(row.eta_json) as ReturnEta;
  } catch {
    return null;
  }
}

/** 一覧の 1 行。`withDepot` が false なら頭の「営業所 ←」を省く (営業所ごとの見出しの下に並べるとき)。 */
/**
 * 監視 1 台の説明を、見出し (営業所 ← 車両 乗務員) と項目 (帰着予定・寄る見込み・積置休み…) に分けて返す。
 * 1 行にまとめるのが `describeWatchLine`、項目ごとに改行するのが 1 時間ごとの 1 通。
 */
function describeWatchParts(row: ReturnWatchRow, withDepot: boolean): { head: string; items: string[] } {
  const depot = findReturnDepot(row.depot_key);
  const head = withDepot ? `${depot?.name ?? row.depot_key} ← ${whoOf(row)}` : whoOf(row);
  if (isWaitingDeparture(row)) return { head, items: ["営業所で次の出発待ち (ずっと監視)"] };
  const eta = parseEta(row);
  if (eta === null || eta.eta === null) return { head, items: ["推定できません (位置も卸地も不明)"] };
  const basis =
    eta.basis === "last_delivery" && eta.lastDelivery
      ? `(${mdOf(eta.lastDelivery.date)} ${eta.lastDelivery.area} 卸し後)`
      : "(現在地から)";
  const items = [`${jstMinute(eta.eta)} 頃 ${basis}`];
  if (row.stopover_at !== null) {
    items.push(`[${depot?.name ?? row.depot_key}に途中で寄っています ${jstMinute(row.stopover_at)}〜]`);
  } else if (eta.stopover) {
    const s = eta.stopover;
    items.push(
      `[途中 ${jstMinute(s.depotEta)} 頃 ${depot?.name ?? row.depot_key}に寄る見込み (${STOPOVER_REASON_LABEL[s.reason]}、` +
        `${mdOf(s.nextDelivery.date)} ${s.nextDelivery.area} 卸しの前)]`,
    );
  }
  if (eta.stockRestDates && eta.stockRestDates.length > 0) {
    items.push(`[積置休み ${eta.stockRestDates.map(mdOf).join(",")}]`);
  }
  if (eta.plannedReturnDate !== null) {
    const gap = eta.mismatchDays ? ` / ${eta.mismatchDays > 0 ? "+" : ""}${eta.mismatchDays}日ずれ` : "";
    items.push(`[帰庫予定 ${mdOf(eta.plannedReturnDate)}${gap}]`);
  }
  if (row.prev_eta_date !== null && row.prev_eta_date !== row.eta_date) {
    items.push(`※変更 ${mdOf(row.prev_eta_date)}→${mdOf(row.eta_date as string)}`);
  }
  return { head, items };
}

export function describeWatchLine(row: ReturnWatchRow, withDepot = true): string {
  const { head, items } = describeWatchParts(row, withDepot);
  return `${head}: ${items.join(" ")}`;
}

/** 項目ごとに 1 行 (見出し → 帰着予定 → 寄る見込み …)。1 時間ごとの 1 通の詳細に使う。 */
export function describeWatchLines(row: ReturnWatchRow): string {
  const { head, items } = describeWatchParts(row, true);
  return [head, ...items].join("\n");
}

/**
 * 毎朝の一覧の 1 台ぶん。「・車両 乗務員」の下に、帰着予定・寄る見込み・積置休み・変更を 1 行ずつ字下げして並べる
 * (オーナー指示 2026-12-12「見づらい、改行しろ」。1 行に詰めると LINE WORKS で折り返して読めない)。
 */
function describeWatchBlock(row: ReturnWatchRow): string {
  const { head, items } = describeWatchParts(row, false);
  return [`・${head}`, ...items.map((item) => `　${item}`)].join("\n");
}

/** 営業所の並び順 (`RETURN_DEPOTS` の順。一覧に無いキーは最後)。 */
function depotOrder(key: string): number {
  const i = RETURN_DEPOTS.findIndex((d) => d.key === key);
  return i === -1 ? RETURN_DEPOTS.length : i;
}

/** 帰着予定の早い順。推定できないものは最後。 */
function etaOrder(row: ReturnWatchRow): number {
  const eta = parseEta(row)?.eta;
  return eta ? Date.parse(eta) : Number.POSITIVE_INFINITY;
}

/**
 * 毎朝の一覧 (と「今すぐ送る」)。**営業所ごとにまとめ**、見出しの下に帰着予定の早い順で並べる
 * (オーナー指示 2026-12-05)。
 */
export function buildDailyMessage(rows: readonly ReturnWatchRow[], now: Date): string {
  const title = `【帰着予定】${mdOf(jstDate(now))} 朝 (${rows.length} 台)`;
  if (rows.length === 0) return `${title}\n監視中の車両はありません`;
  const groups = new Map<string, ReturnWatchRow[]>();
  const sorted = [...rows].sort(
    (a, b) => depotOrder(a.depot_key) - depotOrder(b.depot_key) || etaOrder(a) - etaOrder(b) || a.id - b.id,
  );
  for (const row of sorted) {
    const group = groups.get(row.depot_key) ?? [];
    group.push(row);
    groups.set(row.depot_key, group);
  }
  const blocks = [...groups].map(([key, group]) =>
    [
      `■ ${findReturnDepot(key)?.name ?? key} (${group.length} 台)`,
      ...group.map((row) => describeWatchBlock(row)),
    ].join("\n\n"),
  );
  return [title, ...blocks].join("\n\n");
}

// ---------------------------------------------------------------------------
// 今日だけ 1 時間ごと (監視 1 台ごと。オーナー指示 2026-12-05「1台ずつにして」)
// ---------------------------------------------------------------------------

/** JST の「日付 + 時」(`yyyy-mm-ddThh`)。同じ時に 2 通送らないための比較に使う。 */
function jstHourKey(at: Date): string {
  return new Date(at.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 13);
}

/** 今日が対象日で、この時 (JST) にまだ送っていなければ送る番。 */
export function isHourlyDue(row: Pick<ReturnWatchRow, "hourly_until" | "hourly_sent_at">, now: Date): boolean {
  if (row.hourly_until !== jstDate(now)) return false;
  return row.hourly_sent_at === null || jstHourKey(new Date(row.hourly_sent_at)) !== jstHourKey(now);
}

/**
 * いちばん近い見込み (1 時間ごとの先頭。オーナー指示 2026-12-05)。時刻と中身を分けて返す。
 * 営業所に寄っている最中ならそれ、寄る見込みが帰着より先ならそれ、どちらでもなければ帰着。
 */
export function nearestOutlook(row: ReturnWatchRow): { time: string; text: string } {
  const depotName = findReturnDepot(row.depot_key)?.name ?? row.depot_key;
  if (row.stopover_at !== null) return { time: `${jstMinute(row.stopover_at)}〜`, text: `${depotName}に寄っています` };
  if (isWaitingDeparture(row)) return { time: "出発待ち", text: `${depotName}で次の出発を待っています` };
  const eta = parseEta(row);
  if (eta === null || eta.eta === null) return { time: "時刻不明", text: "帰着は推定できません (位置も卸地も不明)" };
  if (eta.stopover && Date.parse(eta.stopover.depotEta) < Date.parse(eta.eta)) {
    return { time: `${jstMinute(eta.stopover.depotEta)} 頃`, text: `${depotName}に寄る見込み` };
  }
  return { time: `${jstMinute(eta.eta)} 頃`, text: `${depotName}に帰着見込み` };
}

/** 1 時間ごとの 1 通 (1 台ぶん)。車両 / 乗務員 / 時刻 / 見込み を 1 行ずつ、1 行空けて詳細 (項目ごとに 1 行)。 */
export function buildHourlyMessage(row: ReturnWatchRow, now: Date): string {
  const outlook = nearestOutlook(row);
  return [
    row.vehicle_name ?? row.vehicle_cd,
    row.driver_name ?? "乗務員なし",
    outlook.time,
    outlook.text,
    "",
    `【帰着予定】${jstMinute(now.toISOString())} 時点`,
    describeWatchLines(row),
  ].join("\n");
}

/**
 * 10 分 tick の後ろで呼ぶ。送る番の監視ごとに 1 通ずつ送り、送った時刻を書く。
 * 送れなかった 1 台は時刻を書かず、次の tick でやり直す (他の台は続ける)。戻り値は送った台数と失敗。
 */
export async function sendHourlyIfDue(
  db: ReturnWatchDb,
  compId: string,
  now: Date,
  notify: (text: string) => Promise<void>,
): Promise<{ sent: number; errors: string[] }> {
  const due = (await listActiveWatches(db, compId)).filter((row) => isHourlyDue(row, now));
  let sent = 0;
  const errors: string[] = [];
  for (const row of due) {
    try {
      await notify(buildHourlyMessage(row, now));
    } catch (err) {
      errors.push(`${row.vehicle_cd}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    await db
      .prepare("UPDATE return_watches SET hourly_sent_at = ? WHERE id = ?")
      .bind(now.toISOString(), row.id)
      .run();
    sent++;
  }
  return { sent, errors };
}

// ---------------------------------------------------------------------------
// 10 分 tick
// ---------------------------------------------------------------------------

export interface RefreshDeps {
  db: ReturnWatchDb;
  /** 一番星 Worker の path (`/api/...`) を GET して JSON を返す。 */
  fetchIchiban(path: string): Promise<unknown>;
  geocode(area: string): Promise<LatLng | null>;
  /** 帰着の通知。宛先未設定などで送れなければ投げてよい (ここで捕まえて記録する)。 */
  notify(text: string): Promise<void>;
}

export interface RefreshResult {
  watched: number;
  updated: number;
  arrived: number;
  /** 荷を積んだまま営業所に寄ったと新たに見えた台数。 */
  stopovers: number;
  missing: number;
  errors: string[];
}

/**
 * tick 1 回ぶん。**投げない** — 車輌動態の取り込みの後ろで呼ばれるので、ここの失敗で
 * 取り込みの結末を変えない。失敗は `errors` に入れて返す。
 */
export async function refreshReturnWatches(
  deps: RefreshDeps,
  compId: string,
  points: readonly VehicleStatePoint[],
  now: Date,
): Promise<RefreshResult> {
  const result: RefreshResult = { watched: 0, updated: 0, arrived: 0, stopovers: 0, missing: 0, errors: [] };
  const vehicles = toVehicleSnapshots(points);
  try {
    await saveVehicleSnapshot(deps.db, compId, vehicles, now);
    const watches = await listActiveWatches(deps.db, compId);
    result.watched = watches.length;
    const byCd = new Map(vehicles.map((v) => [v.vehicleCd, v]));
    for (const row of watches) {
      await refreshOne(deps, row, byCd.get(row.vehicle_cd) ?? null, now, result);
    }
  } catch (err) {
    result.errors.push(`return_watches: ${describe(err)}`);
  }
  return result;
}

async function refreshOne(
  deps: RefreshDeps,
  row: ReturnWatchRow,
  vehicle: VehicleSnapshot | null,
  now: Date,
  result: RefreshResult,
): Promise<void> {
  const depot = findReturnDepot(row.depot_key);
  if (depot === null) {
    result.errors.push(`#${row.id}: 営業所 ${row.depot_key} が RETURN_DEPOTS にありません`);
    return;
  }

  // 登録時に乗務員が付いていなかった (営業所で降りていた等) なら、付いた回に埋める。
  // 一番星の行を乗務員の枝番に絞るのに要る (`selectOwnRows`)。
  if (row.driver_code === null && vehicle?.driverCode) {
    await fillDriver(deps.db, row.id, vehicle.driverCode, vehicle.driverName);
    row = { ...row, driver_code: vehicle.driverCode, driver_name: vehicle.driverName };
  }

  // 帰着か途中で寄ったかを荷で決めるので、一番星は帰着の判定より先に引く。
  let trips: IchibanTripRow[] = [];
  let tripsFailed = false;
  const vehicle4 = ichibanVehicleCode(row.vehicle_cd);
  if (vehicle4 !== null) {
    try {
      trips = selectOwnRows(parseIchibanTrips(await deps.fetchIchiban(ichibanTripsPath(vehicle4, now))), row.driver_code);
    } catch (err) {
      tripsFailed = true;
      result.errors.push(`#${row.id} 一番星: ${describe(err)}`);
    }
  }

  let stoppedAtDepot = row.stopover_at !== null;
  if (vehicle === null) {
    result.missing += 1;
  } else if (row.departed_at === null) {
    if (isAwayFromDepot(vehicle, depot)) {
      await markDeparted(deps.db, row.id, now);
      if (row.keep_watching === 1 && vehicle.driverCode && vehicle.driverCode !== row.driver_code) {
        await replaceDriver(deps.db, row.id, vehicle.driverCode, vehicle.driverName);
      }
      row = { ...row, departed_at: now.toISOString() };
    }
  } else if (hasArrived(vehicle, depot)) {
    const cargo = findCargoOnBoard(trips, now);
    if (cargo !== null) {
      if (row.stopover_at === null) {
        await setStopover(deps.db, row.id, now);
        stoppedAtDepot = true;
        result.stopovers += 1;
        try {
          await deps.notify(buildStopoverMessage(row, depot, vehicle, cargo, now));
        } catch (err) {
          result.errors.push(`#${row.id} 途中で寄った通知: ${describe(err)}`);
        }
      }
    } else if (!tripsFailed) {
      // 一番星が引けなかった回は荷が分からないので終わらせない (次の tick で決める)。
      // ずっと監視は終わらせず、次の出発待ちに戻す。
      if (row.keep_watching === 1) await rearmWatch(deps.db, row.id);
      else await endWatch(deps.db, row.id, "ended", now);
      result.arrived += 1;
      try {
        await deps.notify(buildArrivedMessage(row, depot, vehicle, now));
      } catch (err) {
        result.errors.push(`#${row.id} 帰着の通知: ${describe(err)}`);
      }
      return;
    }
  } else if (row.stopover_at !== null && isAwayFromDepot(vehicle, depot)) {
    await setStopover(deps.db, row.id, null);
    stoppedAtDepot = false;
  }

  // ずっと監視で営業所にいる間 (帰着の後) は推定しない。前の運行の卸から古い帰着予定が出るため。
  if (isWaitingDeparture(row)) return;

  const areaPoints = await resolveAreaPoints(deps, trips, now);
  const eta = estimateReturnEta({
    now,
    depot: depot.point,
    stoppedAtDepot,
    position: vehicle ? snapshotPoint(vehicle) : null,
    rows: trips,
    areaPoints,
  });
  await saveEta(deps.db, row, eta, now);
  result.updated += 1;
}

/** 推定が使う卸地 (今日以降の行) の座標。D1 に無いものだけ地理院に聞いて覚える。 */
async function resolveAreaPoints(
  deps: RefreshDeps,
  trips: readonly IchibanTripRow[],
  now: Date,
): Promise<Map<string, LatLng | null>> {
  const today = jstDate(now);
  const names = [
    ...new Set(
      trips
        .filter((t) => t.delivery_date !== null && t.delivery_date >= today && t.dest_area_name !== "")
        .map((t) => t.dest_area_name),
    ),
  ];
  const points = await loadAreaPoints(deps.db, names);
  for (const name of names) {
    if (points.has(name)) continue;
    const point = await deps.geocode(name);
    await saveAreaPoint(deps.db, name, point, now);
    points.set(name, point);
  }
  return points;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// 画面の口 (/restraint-api/return-watch)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 一番星の行を画面のモーダルで見る (オーナー指示 2026-12-05「一番星もmodalでみれるようにして」)
// ---------------------------------------------------------------------------

/** モーダルに出す 1 行。金額は出さない (帰着の推定に使わないため)。 */
export interface TripView {
  sale_date: string;
  delivery_date: string | null;
  customer_name: string;
  origin: string;
  dest: string;
  item_name: string;
  quantity: string;
  driver_name: string;
  /** `transport` 運送 / `record` 運行記録簿用 (帰庫・積置休みなど) / `billing` 請求のみ */
  kind: "transport" | "record" | "billing";
  /** 推定での扱い。`last` 最後の卸 / `cargo` 今積んでいる荷 (両方なら `last`) */
  role: "last" | "cargo" | null;
}

/**
 * 監視 1 台ぶんの一番星の行を、推定と同じ口・同じ絞り込み (乗務員の枝番) で返す。
 * `GET /restraint-api/return-watch/trips?id=`。comp は viewer 認可の値だけを渡すこと。
 */
export async function loadWatchTrips(
  db: ReturnWatchDb,
  compId: string,
  url: URL,
  now: Date,
  fetchIchiban: (path: string) => Promise<unknown>,
): Promise<RouteResult> {
  const id = Number(url.searchParams.get("id"));
  if (!Number.isSafeInteger(id) || id <= 0) return { status: 400, body: { error: "id (正の整数) が必要です" } };
  const row = (await listActiveWatches(db, compId)).find((w) => w.id === id);
  if (!row) return { status: 404, body: { error: "監視中の行が見つかりません" } };
  const vehicle4 = ichibanVehicleCode(row.vehicle_cd);
  if (vehicle4 === null) return { status: 200, body: { rows: [], excluded: 0, note: "車輌C が一番星の形 (4 桁) にならないため引けません" } };
  let body: unknown;
  try {
    body = await fetchIchiban(ichibanTripsPath(vehicle4, now));
  } catch (err) {
    return { status: 502, body: { error: `一番星を引けませんでした: ${err instanceof Error ? err.message : String(err)}` } };
  }
  const parsed = parseIchibanTrips(body);
  const raw = (body as { data: Record<string, unknown>[] }).data;
  const own = new Set(selectOwnRows(parsed, row.driver_code));
  const today = jstDate(now);
  const last = findLastDelivery([...own], today);
  const cargo = findCargoOnBoard([...own], now);
  const rows: TripView[] = parsed
    .map((p, i) => ({ p, r: raw[i] }))
    .filter(({ p }) => own.has(p))
    .sort((a, b) => a.p.sale_date.localeCompare(b.p.sale_date) || (a.p.delivery_date ?? "").localeCompare(b.p.delivery_date ?? ""))
    .map(({ p, r }) => ({
      sale_date: p.sale_date,
      delivery_date: p.delivery_date,
      customer_name: str(r.customer_name).trim(),
      origin: str(r.origin).trim() || str(r.origin_area_name).trim(),
      dest: str(r.dest).trim() || p.dest_area_name,
      item_name: p.item_name.trim(),
      quantity: [r.quantity, str(r.unit).trim()].filter((v) => v !== null && v !== undefined && v !== "").join(" "),
      driver_name: str(r.driver_name).trim(),
      kind: p.customer_code === "000002" ? "record" : p.request_kind === "1" ? "billing" : "transport",
      role: p === last ? "last" : p === cargo ? "cargo" : null,
    }));
  return { status: 200, body: { rows, excluded: parsed.length - own.size } };
}

export interface RouteResult {
  status: number;
  body: unknown;
}

/** 画面の一覧に終わったものを何日ぶん残すか。 */
const ENDED_VISIBLE_DAYS = 3;

/**
 * `GET` 一覧 / `POST` 登録 (`keep: true` でずっと監視) / `PUT ?id=&hourly=on|off` その 1 台を今日だけ 1 時間ごと /
 * `PUT ?id=&keep=on|off` ずっと監視 / `DELETE ?id=` 解除。`compId` は viewer 認可で決まった値
 * (`record.compId`) だけを渡すこと — 画面から来た comp は使わない。
 */
export async function handleReturnWatchRoute(
  db: ReturnWatchDb,
  compId: string,
  method: string,
  url: URL,
  readBody: () => Promise<unknown>,
  now: Date,
): Promise<RouteResult> {
  if (method === "GET") {
    const since = new Date(now.getTime() - ENDED_VISIBLE_DAYS * DAY_MS).toISOString();
    const [watches, snapshot] = await Promise.all([
      listWatchesForView(db, compId, since),
      loadVehicleSnapshot(db, compId),
    ]);
    return {
      status: 200,
      body: {
        depots: RETURN_DEPOTS.map(({ key, name }) => ({ key, name })),
        watches: watches.map((w) => ({
          ...w,
          eta: parseEta(w),
          line: describeWatchLine(w),
          // 画面で営業所の見出しの下に並べる用 (行頭の「○○営業所 ←」を省く)
          line_body: describeWatchLine(w, false),
          // 今日だけ 1 時間ごとが入っているか (日付が変われば false に戻る)
          hourly_today: w.hourly_until === jstDate(now),
          // ずっと監視 (帰着しても終わらせない) か
          keep: w.keep_watching === 1,
        })),
        vehicles: snapshot.vehicles,
        vehicles_updated_at: snapshot.updatedAt,
      },
    };
  }
  if (method === "POST") {
    let body: { vehicle_cd?: unknown; depot_key?: unknown; keep?: unknown };
    try {
      body = ((await readBody()) ?? {}) as typeof body;
    } catch {
      return { status: 400, body: { error: "JSON の本文が必要です" } };
    }
    const vehicleCd = typeof body.vehicle_cd === "string" ? body.vehicle_cd.trim() : "";
    const depotKey = typeof body.depot_key === "string" ? body.depot_key : "";
    if (vehicleCd === "") return { status: 400, body: { error: "vehicle_cd が必要です" } };
    if (findReturnDepot(depotKey) === null) return { status: 400, body: { error: "depot_key が営業所の一覧にありません" } };
    const { vehicles } = await loadVehicleSnapshot(db, compId);
    const vehicle = vehicles.find((v) => v.vehicleCd === vehicleCd);
    if (!vehicle) return { status: 404, body: { error: "その車両は最新の車輌動態にありません" } };
    const active = await listActiveWatches(db, compId);
    if (active.some((w) => w.vehicle_cd === vehicleCd)) {
      return { status: 409, body: { error: "その車両は既に監視中です" } };
    }
    await db
      .prepare(
        "INSERT INTO return_watches (comp_id, vehicle_cd, vehicle_name, driver_code, driver_name, depot_key, status, created_at, keep_watching) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
      )
      .bind(
        compId,
        vehicleCd,
        vehicle.vehicleName,
        vehicle.driverCode,
        vehicle.driverName,
        depotKey,
        now.toISOString(),
        body.keep === true ? 1 : 0,
      )
      .run();
    return { status: 201, body: { ok: true } };
  }
  if (method === "PUT" && url.searchParams.get("hourly") !== null) {
    // `PUT ?id=&hourly=on|off` その監視 1 台を今日だけ 1 時間ごとに送る / 止める
    const flag = url.searchParams.get("hourly");
    if (flag !== "on" && flag !== "off") return { status: 400, body: { error: "hourly は on か off です" } };
    const id = Number(url.searchParams.get("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return { status: 400, body: { error: "id (正の整数) が必要です" } };
    const active = await listActiveWatches(db, compId);
    if (!active.some((w) => w.id === id)) return { status: 404, body: { error: "監視中の行が見つかりません" } };
    await db
      .prepare("UPDATE return_watches SET hourly_until = ? WHERE id = ?")
      .bind(flag === "on" ? jstDate(now) : null, id)
      .run();
    return { status: 200, body: { ok: true, hourly_today: flag === "on" } };
  }
  if (method === "PUT" && url.searchParams.get("keep") !== null) {
    // `PUT ?id=&keep=on|off` ずっと監視にする / 帰着で終わる監視に戻す
    const flag = url.searchParams.get("keep");
    if (flag !== "on" && flag !== "off") return { status: 400, body: { error: "keep は on か off です" } };
    const id = Number(url.searchParams.get("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return { status: 400, body: { error: "id (正の整数) が必要です" } };
    const active = await listActiveWatches(db, compId);
    if (!active.some((w) => w.id === id)) return { status: 404, body: { error: "監視中の行が見つかりません" } };
    await db
      .prepare("UPDATE return_watches SET keep_watching = ? WHERE id = ?")
      .bind(flag === "on" ? 1 : 0, id)
      .run();
    return { status: 200, body: { ok: true, keep: flag === "on" } };
  }
  if (method === "DELETE") {
    const id = Number(url.searchParams.get("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return { status: 400, body: { error: "id (正の整数) が必要です" } };
    const active = await listActiveWatches(db, compId);
    if (!active.some((w) => w.id === id)) return { status: 404, body: { error: "監視中の行が見つかりません" } };
    await endWatch(db, id, "cancelled", now);
    return { status: 200, body: { ok: true } };
  }
  return { status: 405, body: { error: "method not allowed" } };
}
