import { describe, it, expect, beforeEach } from "vitest";
import {
  buildArrivedMessage,
  buildDailyMessage,
  describeWatchLine,
  describeWatchLines,
  findReturnDepot,
  handleReturnWatchRoute,
  hasArrived,
  ichibanTripsPath,
  ichibanVehicleCode,
  listActiveWatches,
  loadWatchTrips,
  nearestOutlook,
  loadVehicleSnapshot,
  parseDriverName,
  parseIchibanTrips,
  refreshReturnWatches,
  RETURN_DEPOTS,
  buildHourlyMessage,
  sendHourlyIfDue,
  toVehicleSnapshots,
  type RefreshDeps,
  type ReturnWatchRow,
  type VehicleSnapshot,
} from "../src/return-watch";
import type { VehicleStatePoint } from "../src/theearth-venus-client";
import type { LatLng } from "../src/depot-distance";
import { openSqliteD1, type SqliteD1 } from "./helpers/litigation-d1";

// 車両・乗務員・地域はすべて架空。営業所の座標だけは RETURN_DEPOTS の値を使う。
const COMP = "11111111";
const NOW = new Date("2026-12-04T01:00:00Z"); // 10:00 JST
const KITA = findReturnDepot("kitakyushu")!;
const AWAY: LatLng = { lat: 34.5, lng: 133.5 };

function point(over: Partial<VehicleStatePoint>): VehicleStatePoint {
  return {
    vehicleCd: "3001",
    vehicleName: "架空100か3001",
    branchName: null,
    driverName: "(9001)架空　太郎",
    latitude: AWAY.lat,
    longitude: AWAY.lng,
    dataDatetime: "12/04 09:58",
    comuDatetime: null,
    speed: 0,
    revo: 0,
    direction: 0,
    currentWorkName: null,
    allState: "運転",
    address: "架空県",
    ...over,
  };
}

function snap(over: Partial<VehicleSnapshot>): VehicleSnapshot {
  return toVehicleSnapshots([point({})]).map((v) => ({ ...v, ...over }))[0];
}

let db: SqliteD1;
beforeEach(async () => {
  db = await openSqliteD1(["0023_create_return_watch.sql", "0024_return_watch_departed_at.sql", "0025_return_watch_stopover_at.sql", "0026_return_hourly_notify.sql", "0027_return_watch_hourly_per_vehicle.sql", "0029_return_watch_keep.sql"]);
});

function seedWatch(over: Partial<ReturnWatchRow> = {}): number {
  const r: Omit<ReturnWatchRow, "id"> = {
    comp_id: COMP,
    vehicle_cd: "3001",
    vehicle_name: "架空100か3001",
    driver_code: "9001",
    driver_name: "架空　太郎",
    depot_key: "kitakyushu",
    status: "active",
    created_at: "2026-12-01T00:00:00.000Z",
    ended_at: null,
    eta_json: null,
    eta_date: null,
    prev_eta_date: null,
    eta_updated_at: null,
    departed_at: null,
    stopover_at: null,
    hourly_until: null,
    hourly_sent_at: null,
    keep_watching: 0,
    ...over,
  };
  db.exec(
    "INSERT INTO return_watches (comp_id, vehicle_cd, vehicle_name, driver_code, driver_name, depot_key, status, created_at, ended_at, eta_json, eta_date, prev_eta_date, departed_at, stopover_at, hourly_until, keep_watching) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    r.comp_id, r.vehicle_cd, r.vehicle_name, r.driver_code, r.driver_name, r.depot_key, r.status, r.created_at, r.ended_at, r.eta_json, r.eta_date, r.prev_eta_date, r.departed_at, r.stopover_at, r.hourly_until, r.keep_watching,
  );
  return Number(db.rows("SELECT MAX(id) AS id FROM return_watches")[0].id);
}

function watchRow(over: Partial<ReturnWatchRow> = {}): ReturnWatchRow {
  return {
    id: 1, comp_id: COMP, vehicle_cd: "3001", vehicle_name: "架空100か3001", driver_code: "9001", driver_name: "架空　太郎",
    depot_key: "kitakyushu", status: "active", created_at: "", ended_at: null, eta_json: null, eta_date: null,
    prev_eta_date: null, eta_updated_at: null, departed_at: null, stopover_at: null, hourly_until: null, hourly_sent_at: null, keep_watching: 0, ...over,
  };
}

describe("営業所", () => {
  it("8 か所あり、キーで引ける", () => {
    expect(RETURN_DEPOTS).toHaveLength(8);
    expect(KITA.name).toBe("北九州営業所");
    expect(findReturnDepot("nowhere")).toBeNull();
  });
});

describe("parseDriverName", () => {
  it("(CD)氏名 を分ける。(0) は乗務員なし", () => {
    expect(parseDriverName("(1234)架空　太郎")).toEqual({ code: "1234", name: "架空　太郎" });
    expect(parseDriverName("(0)")).toEqual({ code: null, name: null });
  });
  it("形が違えば氏名だけ。空・null は両方 null", () => {
    expect(parseDriverName("架空")).toEqual({ code: null, name: "架空" });
    expect(parseDriverName(" ")).toEqual({ code: null, name: null });
    expect(parseDriverName(null)).toEqual({ code: null, name: null });
  });
});

describe("toVehicleSnapshots / hasArrived / ichibanVehicleCode", () => {
  it("VehicleCD の無い行は捨てる", () => {
    expect(toVehicleSnapshots([point({ vehicleCd: null }), point({})]).map((v) => v.vehicleCd)).toEqual(["3001"]);
  });
  it("営業所の半径内で運行終了・運行外なら帰着", () => {
    const at = { lat: KITA.point.lat + 0.005, lng: KITA.point.lng };
    expect(hasArrived(snap({ ...at, allState: "運行終了" }), KITA)).toBe(true);
    expect(hasArrived(snap({ ...at, allState: " 運行外 " }), KITA)).toBe(true);
  });
  it("走行中・遠い・位置なし・状態なしは帰着でない", () => {
    const at = { lat: KITA.point.lat, lng: KITA.point.lng };
    expect(hasArrived(snap({ ...at, allState: "運転" }), KITA)).toBe(false);
    expect(hasArrived(snap({ allState: "運行終了" }), KITA)).toBe(false);
    expect(hasArrived(snap({ lat: null, allState: "運行終了" }), KITA)).toBe(false);
    expect(hasArrived(snap({ lat: 999, lng: 999, allState: "運行終了" }), KITA)).toBe(false);
    expect(hasArrived(snap({ ...at, allState: null }), KITA)).toBe(false);
  });
  it("一番星の車輌C は下 4 桁を 0 埋め", () => {
    expect(ichibanVehicleCode("10040")).toBe("0040");
    expect(ichibanVehicleCode("3829")).toBe("3829");
    expect(ichibanVehicleCode("x")).toBeNull();
  });
});

describe("一番星", () => {
  it("今日の 3 日前〜21 日後を車輌C で引く", () => {
    expect(ichibanTripsPath("0040", NOW)).toBe("/api/sales/vehicle-daily?from=2026-12-01&to=2026-12-25&vehicle=0040&limit=500");
  });
  it("推定に使う列だけ取り、delivery_date が無い/空なら null", () => {
    const rows = parseIchibanTrips({
      data: [
        { sale_date: "2026-12-04", delivery_date: "2026-12-05", customer_code: "1", dest_area_name: " 架空県甲市 ", item_name: "x", request_kind: "0" },
        { sale_date: "2026-12-04", delivery_date: "" },
        { sale_date: 1 },
      ],
    });
    expect(rows[0]).toEqual({ sale_date: "2026-12-04", delivery_date: "2026-12-05", customer_code: "1", dest_area_name: "架空県甲市", item_name: "x", request_kind: "0", driver_code: "", vehicle_branch: "" });
    expect(rows[1].delivery_date).toBeNull();
    expect(rows[2]).toEqual({ sale_date: "", delivery_date: null, customer_code: "", dest_area_name: "", item_name: "", request_kind: "", driver_code: "", vehicle_branch: "" });
  });
  it("data が配列でなければ投げる", () => {
    expect(() => parseIchibanTrips({})).toThrow("data が配列でない");
    expect(() => parseIchibanTrips(null)).toThrow("data が配列でない");
  });
});

describe("文面", () => {
  const eta = (over: Record<string, unknown>) =>
    JSON.stringify({
      basis: "current_position", eta: "2026-12-05T03:30:00.000Z", etaDate: "2026-12-05", straightKm: 100,
      lastDelivery: null, plannedReturnDate: null, mismatchDays: null, ...over,
    });

  it("現在地からの推定", () => {
    expect(describeWatchLine(watchRow({ eta_json: eta({}), eta_date: "2026-12-05" }))).toBe(
      "北九州営業所 ← 架空100か3001 架空　太郎: 12/5 12:30 頃 (現在地から)",
    );
  });
  it("卸し後の推定・帰庫のずれ・日付の変更", () => {
    const line = describeWatchLine(
      watchRow({
        eta_json: eta({ basis: "last_delivery", lastDelivery: { date: "2026-12-04", area: "架空県甲市" }, plannedReturnDate: "2026-12-04", mismatchDays: 1 }),
        eta_date: "2026-12-05",
        prev_eta_date: "2026-12-04",
      }),
    );
    expect(line).toBe("北九州営業所 ← 架空100か3001 架空　太郎: 12/5 12:30 頃 (12/4 架空県甲市 卸し後) [帰庫予定 12/4 / +1日ずれ] ※変更 12/4→12/5");
  });
  it("帰庫が前にずれる・ずれ 0・lastDelivery の無い last_delivery", () => {
    expect(describeWatchLine(watchRow({ eta_json: eta({ plannedReturnDate: "2026-12-06", mismatchDays: -1 }) }))).toContain("[帰庫予定 12/6 / -1日ずれ]");
    expect(describeWatchLine(watchRow({ eta_json: eta({ plannedReturnDate: "2026-12-05", mismatchDays: 0 }) }))).toContain("[帰庫予定 12/5]");
    expect(describeWatchLine(watchRow({ eta_json: eta({ basis: "last_delivery" }) }))).toContain("(現在地から)");
  });
  it("推定できない・壊れた JSON・知らない営業所・氏名なし", () => {
    expect(describeWatchLine(watchRow({ eta_json: null }))).toContain("推定できません");
    expect(describeWatchLine(watchRow({ eta_json: "{" }))).toContain("推定できません");
    expect(describeWatchLine(watchRow({ eta_json: eta({ eta: null }) }))).toContain("推定できません");
    expect(describeWatchLine(watchRow({ depot_key: "x", driver_name: null, vehicle_name: null }))).toMatch(/^x ← 3001:/);
  });
  it("途中で寄っている・寄る見込み・積置休み", () => {
    expect(describeWatchLine(watchRow({ eta_json: eta({}), stopover_at: "2026-12-04T21:00:00.000Z" }))).toContain(
      "[北九州営業所に途中で寄っています 12/5 06:00〜]",
    );
    const forecast = (reason: string) =>
      describeWatchLine(
        watchRow({
          eta_json: eta({
            stopover: { depotEta: "2026-12-04T09:00:00.000Z", reason, nextDelivery: { date: "2026-12-07", area: "架空県甲市" } },
            stockRestDates: ["2026-12-05", "2026-12-06"],
          }),
        }),
      );
    expect(forecast("weekend")).toContain("[途中 12/4 18:00 頃 北九州営業所に寄る見込み (土日祝、12/7 架空県甲市 卸しの前)] [積置休み 12/5,12/6]");
    expect(forecast("slack")).toContain("(日程に余裕、");
    expect(forecast("stock_rest")).toContain("(積置休み、");
    expect(describeWatchLine(watchRow({ depot_key: "x", eta_json: eta({ stopover: { depotEta: "2026-12-04T09:00:00.000Z", reason: "weekend", nextDelivery: { date: "2026-12-07", area: "a" } } }) }))).toContain("x に寄る見込み".replace(" ", ""));
    expect(describeWatchLine(watchRow({ depot_key: "x", eta_json: eta({}), stopover_at: "2026-12-04T21:00:00.000Z" }))).toContain("[xに途中で寄っています");
    expect(describeWatchLine(watchRow({ eta_json: eta({ stockRestDates: [] }) }))).not.toContain("積置休み");
  });

  it("日次の一覧は営業所ごとにまとめ、営業所の並び・帰着予定の早い順 (推定なしは最後) に並べる", () => {
    const at = (iso: string) => eta({ eta: iso });
    const msg = buildDailyMessage(
      [
        watchRow({ id: 1, vehicle_name: "K-遅", eta_json: at("2026-12-06T03:00:00.000Z") }),
        watchRow({ id: 2, vehicle_name: "O-推定なし", depot_key: "osaka", eta_json: null }),
        watchRow({ id: 3, vehicle_name: "O-早", depot_key: "osaka", eta_json: at("2026-12-05T03:00:00.000Z") }),
        watchRow({ id: 4, vehicle_name: "X-未知", depot_key: "nowhere", eta_json: null }),
        watchRow({ id: 5, vehicle_name: "K-早", eta_json: at("2026-12-05T03:00:00.000Z") }),
        watchRow({ id: 6, vehicle_name: "O-推定なし2", depot_key: "osaka", eta_json: null }),
      ],
      NOW,
    );
    const heads = msg.split("\n").filter((l) => !l.startsWith("　")).map((l) => l.replace(/ 架空　太郎.*$/, ""));
    expect(heads).toEqual([
      "【帰着予定】12/4 朝 (6 台)",
      "",
      "■ 大阪営業所 (3 台)",
      "",
      "・O-早",
      "",
      "・O-推定なし",
      "",
      "・O-推定なし2",
      "",
      "■ 北九州営業所 (2 台)",
      "",
      "・K-早",
      "",
      "・K-遅",
      "",
      "■ nowhere (1 台)",
      "",
      "・X-未知",
    ]);
  });

  it("日次の一覧と帰着", () => {
    expect(buildDailyMessage([], NOW)).toBe("【帰着予定】12/4 朝 (0 台)\n監視中の車両はありません");
    expect(buildDailyMessage([watchRow({ eta_json: eta({}) })], NOW)).toBe(
      "【帰着予定】12/4 朝 (1 台)\n\n■ 北九州営業所 (1 台)\n\n・架空100か3001 架空　太郎\n　12/5 12:30 頃 (現在地から)",
    );
    // 項目が複数あれば 1 行ずつ字下げして並べる
    expect(
      buildDailyMessage([watchRow({ eta_json: eta({}), eta_date: "2026-12-05", prev_eta_date: "2026-12-04" })], NOW).split("\n").slice(4),
    ).toEqual(["・架空100か3001 架空　太郎", "　12/5 12:30 頃 (現在地から)", "　※変更 12/4→12/5"]);
    expect(buildArrivedMessage(watchRow(), KITA, snap({ allState: "運行終了" }), NOW)).toBe(
      "【帰着】架空100か3001 架空　太郎 が北九州営業所に戻りました (運行終了, 12/4 10:00 確認)",
    );
  });
});

describe("refreshReturnWatches", () => {
  const A_POINT: LatLng = { lat: 34.0, lng: 131.0 };
  function deps(over: Partial<RefreshDeps> = {}) {
    const sent: string[] = [];
    const geocoded: string[] = [];
    const fetched: string[] = [];
    const d: RefreshDeps = {
      db,
      fetchIchiban: async (path) => {
        fetched.push(path);
        return {
          data: [
            { sale_date: "2026-12-04", delivery_date: "2026-12-05", customer_code: "100001", dest_area_name: "架空県甲市", item_name: "", request_kind: "0" },
            { sale_date: "2026-12-04", delivery_date: "2026-12-05", customer_code: "100001", dest_area_name: "", item_name: "", request_kind: "0" },
            { sale_date: "2026-12-01", delivery_date: "2026-12-01", customer_code: "100001", dest_area_name: "架空県乙市", item_name: "", request_kind: "0" },
          ],
        };
      },
      geocode: async (area) => {
        geocoded.push(area);
        return A_POINT;
      },
      notify: async (text) => {
        sent.push(text);
      },
      ...over,
    };
    return { d, sent, geocoded, fetched };
  }

  it("監視対象が無くても車両の写しは置く", async () => {
    const { d } = deps();
    const r = await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(r).toEqual({ watched: 0, updated: 0, arrived: 0, stopovers: 0, missing: 0, errors: [] });
    expect((await loadVehicleSnapshot(db, COMP)).vehicles.map((v) => v.driverCode)).toEqual(["9001"]);
  });

  it("卸地を座標にして覚え、ETA を書く。2 回目は地理院を叩かない。日付が変われば前の値を残す", async () => {
    const id = seedWatch({ eta_date: "2026-12-03" });
    const { d, geocoded, fetched } = deps();
    const r = await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(r).toMatchObject({ watched: 1, updated: 1, errors: [] });
    expect(fetched).toEqual(["/api/sales/vehicle-daily?from=2026-12-01&to=2026-12-25&vehicle=3001&limit=500"]);
    expect(geocoded).toEqual(["架空県甲市"]);
    const row = db.rows("SELECT * FROM return_watches WHERE id = ?", id)[0];
    expect(JSON.parse(String(row.eta_json)).basis).toBe("last_delivery");
    expect(row.prev_eta_date).toBe("2026-12-03");
    expect(db.count("return_area_points")).toBe(1);

    await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(geocoded).toEqual(["架空県甲市"]);
    // 日付が同じなら prev は触らない
    expect(db.rows("SELECT prev_eta_date FROM return_watches WHERE id = ?", id)[0].prev_eta_date).toBe("2026-12-03");
  });

  it("引けなかった地域も null で覚え、現在地から推定する", async () => {
    seedWatch();
    const { d } = deps({ geocode: async () => null });
    await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(db.rows("SELECT lat FROM return_area_points")[0].lat).toBeNull();
    expect(JSON.parse(String(db.rows("SELECT eta_json FROM return_watches")[0].eta_json)).basis).toBe("current_position");
    await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(db.count("return_area_points")).toBe(1);
  });

  it("登録時に営業所にいた車両は終わらせず、離れたら departed_at を書く", async () => {
    const id = seedWatch();
    const { d, sent } = deps();
    const at = point({ latitude: KITA.point.lat, longitude: KITA.point.lng, allState: "運行外" });
    const r = await refreshReturnWatches(d, COMP, [at], NOW);
    expect(r).toMatchObject({ arrived: 0, updated: 1 });
    expect(sent).toEqual([]);
    expect(db.rows("SELECT status, departed_at FROM return_watches WHERE id = ?", id)[0]).toEqual({ status: "active", departed_at: null });
    // 位置が無い回も出発とはみなさない
    await refreshReturnWatches(d, COMP, [point({ latitude: null, longitude: null })], NOW);
    expect(db.rows("SELECT departed_at FROM return_watches WHERE id = ?", id)[0].departed_at).toBeNull();
    // 営業所の外で見えたら出発
    await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(db.rows("SELECT departed_at FROM return_watches WHERE id = ?", id)[0].departed_at).toBe(NOW.toISOString());
    // 戻って運行外 → 荷 (12/5 卸し) を積んだままなので途中で寄った
    await refreshReturnWatches(d, COMP, [at], NOW);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^【途中で寄った】/);
  });

  const delivered = async () => ({
    data: [{ sale_date: "2026-12-02", delivery_date: "2026-12-03", customer_code: "100001", dest_area_name: "架空県乙市", item_name: "", request_kind: "0" }],
  });

  it("営業所で運行終了したら ended にして 1 通送る", async () => {
    seedWatch({ departed_at: "2026-12-03T00:00:00.000Z" });
    const { d, sent } = deps({ fetchIchiban: delivered });
    const at = point({ latitude: KITA.point.lat, longitude: KITA.point.lng, allState: "運行終了" });
    const r = await refreshReturnWatches(d, COMP, [at], NOW);
    expect(r).toMatchObject({ arrived: 1, updated: 0 });
    expect(sent).toHaveLength(1);
    expect(await listActiveWatches(db, COMP)).toEqual([]);
  });

  it("ずっと監視は帰着しても終わらせず、出発待ちに戻して推定しない。離れたら乗務員を付け直して推定する", async () => {
    const id = seedWatch({
      departed_at: "2026-12-03T00:00:00.000Z",
      keep_watching: 1,
      eta_json: "{}",
      eta_date: "2026-12-04",
      prev_eta_date: "2026-12-03",
      hourly_until: "2026-12-04",
    });
    const { d, sent } = deps({ fetchIchiban: delivered });
    const at = point({ latitude: KITA.point.lat, longitude: KITA.point.lng, allState: "運行終了" });
    const r = await refreshReturnWatches(d, COMP, [at], NOW);
    expect(r).toMatchObject({ arrived: 1, updated: 0, errors: [] });
    expect(sent).toEqual([expect.stringMatching(/^【帰着】.*北九州営業所に戻りました.*次の出発を待ちます$/)]);
    expect(db.rows("SELECT status, ended_at, departed_at, stopover_at, eta_json, eta_date, prev_eta_date, eta_updated_at, hourly_until FROM return_watches WHERE id = ?", id)[0]).toEqual({
      status: "active", ended_at: null, departed_at: null, stopover_at: null, eta_json: null, eta_date: null,
      prev_eta_date: null, eta_updated_at: null, hourly_until: null,
    });

    // 営業所にいる間は推定も通知もしない
    expect(await refreshReturnWatches(d, COMP, [at], NOW)).toMatchObject({ arrived: 0, updated: 0 });
    expect(sent).toHaveLength(1);
    expect(db.rows("SELECT eta_json FROM return_watches WHERE id = ?", id)[0].eta_json).toBeNull();

    // 別の乗務員で離れたら、出発を書き、乗務員を付け直して同じ回で推定する
    const r2 = await refreshReturnWatches(d, COMP, [point({ driverName: "(9002)架空　次郎" })], NOW);
    expect(r2).toMatchObject({ updated: 1, errors: [] });
    expect(db.rows("SELECT departed_at, driver_code, driver_name FROM return_watches WHERE id = ?", id)[0]).toEqual({
      departed_at: NOW.toISOString(), driver_code: "9002", driver_name: "架空　次郎",
    });
    expect(db.rows("SELECT eta_json FROM return_watches WHERE id = ?", id)[0].eta_json).not.toBeNull();
  });

  it("ずっと監視の出発で、乗務員が同じ・付いていないなら書き換えない", async () => {
    const same = seedWatch({ keep_watching: 1 });
    const none = seedWatch({ keep_watching: 1, vehicle_cd: "3002" });
    const { d } = deps({ fetchIchiban: delivered });
    await refreshReturnWatches(d, COMP, [point({}), point({ vehicleCd: "3002", driverName: "(0)" })], NOW);
    expect(db.rows("SELECT driver_code FROM return_watches WHERE id IN (?, ?) ORDER BY id", same, none)).toEqual([
      { driver_code: "9001" }, { driver_code: "9001" },
    ]);
  });

  it("帰着の通知が失敗しても ended にし、失敗を返す", async () => {
    seedWatch({ departed_at: "2026-12-03T00:00:00.000Z" });
    const { d } = deps({ fetchIchiban: delivered, notify: async () => { throw new Error("宛先未設定"); } });
    const at = point({ latitude: KITA.point.lat, longitude: KITA.point.lng, allState: "運行外" });
    const r = await refreshReturnWatches(d, COMP, [at], NOW);
    expect(r.errors).toEqual(["#1 帰着の通知: 宛先未設定"]);
    expect(db.count("return_watches", "status = 'ended'")).toBe(1);
  });

  it("車両が動態に無い・一番星が落ちる・車輌C が作れない・知らない営業所", async () => {
    seedWatch({ vehicle_cd: "9999" });
    seedWatch({ vehicle_cd: "3001", depot_key: "nowhere" });
    seedWatch({ vehicle_cd: "abc" });
    const { d } = deps({ fetchIchiban: async () => { throw "down"; } });
    const r = await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(r.missing).toBe(2);
    expect(r.updated).toBe(2);
    expect(r.errors).toEqual(["#1 一番星: down", "#2: 営業所 nowhere が RETURN_DEPOTS にありません"]);
  });


  describe("荷を積んだまま営業所に寄る", () => {
    const at = point({ latitude: KITA.point.lat, longitude: KITA.point.lng, allState: "運行外" });
    // 12/4 (金) 積み → 12/7 (月) 卸し。別の車 (枝番 01) の行も混ぜる
    const onBoard = async () => ({
      data: [
        { sale_date: "2026-12-04", delivery_date: "2026-12-07", customer_code: "100001", dest_area_name: "架空県甲市", item_name: "", request_kind: "0", driver_code: "9001", vehicle_branch: "00" },
        { sale_date: "2026-12-04", delivery_date: "2026-12-09", customer_code: "100001", dest_area_name: "架空県乙市", item_name: "", request_kind: "0", driver_code: "9002", vehicle_branch: "01" },
      ],
    });

    it("途中で寄ったと 1 回だけ送り、監視を続ける。離れたら消え、荷を卸した後の帰着で終わる", async () => {
      const id = seedWatch({ departed_at: "2026-12-03T00:00:00.000Z" });
      const { d, sent, geocoded } = deps({ fetchIchiban: onBoard });
      const r = await refreshReturnWatches(d, COMP, [at], NOW);
      expect(r).toMatchObject({ arrived: 0, stopovers: 1, updated: 1, errors: [] });
      expect(sent).toEqual([
        "【途中で寄った】架空100か3001 架空　太郎 が北九州営業所に寄りました (運行外, 12/4 10:00 確認)。" +
          "土日祝をはさんで 12/7 架空県甲市 卸しの荷が残っているので監視を続けます",
      ]);
      // 別の車 (枝番 01) の卸地は見ない
      expect(geocoded).toEqual(["架空県甲市"]);
      const row = db.rows("SELECT status, stopover_at, eta_json FROM return_watches WHERE id = ?", id)[0];
      expect(row.status).toBe("active");
      expect(row.stopover_at).toBe(NOW.toISOString());
      expect(JSON.parse(String(row.eta_json)).stopover).toBeNull();

      // 停まっている間は送らない
      await refreshReturnWatches(d, COMP, [at], NOW);
      expect(sent).toHaveLength(1);

      // 離れたら stopover_at を消す
      await refreshReturnWatches(d, COMP, [point({})], NOW);
      expect(db.rows("SELECT stopover_at FROM return_watches WHERE id = ?", id)[0].stopover_at).toBeNull();

      // 卸した後 (12/7 12 時過ぎ) に戻れば帰着
      const after = new Date("2026-12-07T04:00:00Z");
      const r2 = await refreshReturnWatches(d, COMP, [at], after);
      expect(r2.arrived).toBe(1);
      expect(sent[1]).toMatch(/^【帰着】/);
    });

    it("平日に寄った通知は土日と書かない。卸地が空でも送る。通知の失敗は返す", async () => {
      seedWatch({ departed_at: "2026-12-03T00:00:00.000Z" });
      const { d, sent } = deps({
        fetchIchiban: async () => ({
          data: [{ sale_date: "2026-12-04", delivery_date: "2026-12-04", customer_code: "100001", dest_area_name: "", item_name: "", request_kind: "0" }],
        }),
      });
      await refreshReturnWatches(d, COMP, [at], NOW);
      expect(sent[0]).toContain("。12/4 卸地不明 卸しの荷が");

      seedWatch({ vehicle_cd: "3002", departed_at: "2026-12-03T00:00:00.000Z" });
      const failing = deps({ fetchIchiban: onBoard, notify: async () => { throw new Error("x"); } });
      const r = await refreshReturnWatches(failing.d, COMP, [at, point({ vehicleCd: "3002", latitude: KITA.point.lat, longitude: KITA.point.lng, allState: "運行外" })], NOW);
      expect(r.errors).toEqual(["#2 途中で寄った通知: x"]);
      expect(db.count("return_watches", "stopover_at IS NOT NULL")).toBe(2);
    });

    it("一番星が引けない回は荷が分からないので終わらせない", async () => {
      seedWatch({ departed_at: "2026-12-03T00:00:00.000Z" });
      const { d, sent } = deps({ fetchIchiban: async () => { throw new Error("down"); } });
      const r = await refreshReturnWatches(d, COMP, [at], NOW);
      expect(r).toMatchObject({ arrived: 0, stopovers: 0, errors: ["#1 一番星: down"] });
      expect(sent).toEqual([]);
      expect(db.count("return_watches", "status = 'active'")).toBe(1);
    });
  });

  it("乗務員が空の監視は、車輌動態に乗務員が付いた回に埋める。入っている乗務員は上書きしない", async () => {
    const empty = seedWatch({ driver_code: null, driver_name: null });
    const set = seedWatch({ vehicle_cd: "3002", driver_code: "9100", driver_name: "架空　先客" });
    const { d } = deps();
    // 乗務員なし (0) の回は埋めない
    await refreshReturnWatches(d, COMP, [point({ driverName: "(0)" })], NOW);
    expect(db.rows("SELECT driver_code FROM return_watches WHERE id = ?", empty)[0].driver_code).toBeNull();
    await refreshReturnWatches(d, COMP, [point({}), point({ vehicleCd: "3002" })], NOW);
    expect(db.rows("SELECT driver_code, driver_name FROM return_watches WHERE id = ?", empty)[0]).toEqual({ driver_code: "9001", driver_name: "架空　太郎" });
    expect(db.rows("SELECT driver_code FROM return_watches WHERE id = ?", set)[0].driver_code).toBe("9100");
  });

  it("D1 が落ちても投げずに返す", async () => {
    db.failWhen = (sql) => sql.startsWith("INSERT INTO return_vehicle_snapshots");
    const { d } = deps();
    const r = await refreshReturnWatches(d, COMP, [point({})], NOW);
    expect(r.errors).toEqual(["return_watches: D1_ERROR: injected failure"]);
  });
});

describe("handleReturnWatchRoute", () => {
  const url = (q = "") => new URL(`https://relay/restraint-api/return-watch${q}`);
  const call = (method: string, body?: unknown, q = "") =>
    handleReturnWatchRoute(db, COMP, method, url(q), async () => {
      if (body instanceof Error) throw body;
      return body;
    }, NOW);

  beforeEach(async () => {
    await refreshReturnWatches({ db, fetchIchiban: async () => ({ data: [] }), geocode: async () => null, notify: async () => {} }, COMP, [point({})], NOW);
  });

  it("GET は営業所・監視中と 3 日以内に終わったもの・車両の写しを返す (comp で区切る)", async () => {
    seedWatch();
    seedWatch({ vehicle_cd: "3002", status: "ended", ended_at: "2026-12-02T00:00:00.000Z" });
    seedWatch({ vehicle_cd: "3003", status: "ended", ended_at: "2026-11-01T00:00:00.000Z" });
    seedWatch({ comp_id: "22222222" });
    const r = await call("GET");
    const body = r.body as { depots: unknown[]; watches: { vehicle_cd: string; line: string }[]; vehicles: unknown[]; vehicles_updated_at: string };
    expect(r.status).toBe(200);
    expect(body.depots).toHaveLength(8);
    expect(body.watches.map((w) => w.vehicle_cd)).toEqual(["3001", "3002"]);
    expect(body.vehicles).toHaveLength(1);
    expect(body.vehicles_updated_at).toBe(NOW.toISOString());
  });

  it("GET で写しが無ければ空", async () => {
    const other = await handleReturnWatchRoute(db, "33333333", "GET", url(), async () => null, NOW);
    expect(other.body).toMatchObject({ vehicles: [], vehicles_updated_at: null, watches: [] });
  });

  it("POST で登録し、同じ車両の 2 重登録は 409", async () => {
    expect(await call("POST", { vehicle_cd: " 3001 ", depot_key: "kitakyushu" })).toEqual({ status: 201, body: { ok: true } });
    expect(db.rows("SELECT driver_code, depot_key FROM return_watches")).toEqual([{ driver_code: "9001", depot_key: "kitakyushu" }]);
    expect((await call("POST", { vehicle_cd: "3001", depot_key: "osaka" })).status).toBe(409);
  });

  it("POST の入力不備", async () => {
    expect((await call("POST", new Error("bad json"))).status).toBe(400);
    expect((await call("POST", null)).body).toEqual({ error: "vehicle_cd が必要です" });
    expect((await call("POST", { vehicle_cd: 1 })).body).toEqual({ error: "vehicle_cd が必要です" });
    expect((await call("POST", { vehicle_cd: "3001", depot_key: 1 })).status).toBe(400);
    expect((await call("POST", { vehicle_cd: "9999", depot_key: "osaka" })).status).toBe(404);
  });

  it("DELETE は監視中の自社の行だけ cancelled にする", async () => {
    const id = seedWatch();
    const other = seedWatch({ comp_id: "22222222" });
    expect((await call("DELETE", undefined, "?id=x")).status).toBe(400);
    expect((await call("DELETE", undefined, `?id=${other}`)).status).toBe(404);
    expect(await call("DELETE", undefined, `?id=${id}`)).toEqual({ status: 200, body: { ok: true } });
    expect(db.rows("SELECT status FROM return_watches WHERE id = ?", id)[0].status).toBe("cancelled");
  });

  it("POST の keep: true でずっと監視として登録し、GET の keep に出る", async () => {
    expect((await call("POST", { vehicle_cd: "3001", depot_key: "osaka", keep: true })).status).toBe(201);
    expect(db.rows("SELECT keep_watching FROM return_watches")).toEqual([{ keep_watching: 1 }]);
    const body = (await call("GET")).body as { watches: { keep: boolean; line_body: string }[] };
    expect(body.watches[0].keep).toBe(true);
    expect(body.watches[0].line_body).toBe("架空100か3001 架空　太郎: 営業所で次の出発待ち (ずっと監視)");
  });

  it("PUT ?id=&keep=on|off でずっと監視を切り替える", async () => {
    const id = seedWatch();
    const other = seedWatch({ comp_id: "22222222" });
    expect(await call("PUT", undefined, `?id=${id}&keep=on`)).toEqual({ status: 200, body: { ok: true, keep: true } });
    expect(db.rows("SELECT keep_watching FROM return_watches WHERE id = ?", id)).toEqual([{ keep_watching: 1 }]);
    expect(await call("PUT", undefined, `?id=${id}&keep=off`)).toEqual({ status: 200, body: { ok: true, keep: false } });
    expect(db.rows("SELECT keep_watching FROM return_watches WHERE id = ?", id)).toEqual([{ keep_watching: 0 }]);
    expect((await call("PUT", undefined, `?id=${id}&keep=yes`)).status).toBe(400);
    expect((await call("PUT", undefined, "?id=x&keep=on")).status).toBe(400);
    expect((await call("PUT", undefined, `?id=${other}&keep=on`)).status).toBe(404);
  });

  it("他の method は 405", async () => {
    expect((await call("PUT")).status).toBe(405);
  });

  it("GET の各行に営業所を省いた line_body を付ける", async () => {
    seedWatch();
    const body = (await call("GET")).body as { watches: { line: string; line_body: string }[] };
    expect(body.watches[0].line.startsWith("北九州営業所 ← ")).toBe(true);
    expect(body.watches[0].line_body).toBe(body.watches[0].line.replace("北九州営業所 ← ", ""));
  });

  it("PUT ?id=&hourly=on|off でその 1 台を今日だけ 1 時間ごとにする。GET の各行の hourly_today に出る", async () => {
    const id = seedWatch();
    const id2 = seedWatch({ vehicle_cd: "3002" });
    const other = seedWatch({ comp_id: "22222222" });
    const flags = async (at = NOW) => {
      const r = await handleReturnWatchRoute(db, COMP, "GET", url(), async () => null, at);
      return (r.body as { watches: { id: number; hourly_today: boolean }[] }).watches.map((w) => [w.id, w.hourly_today]);
    };
    expect(await flags()).toEqual([[id, false], [id2, false]]);
    expect(await call("PUT", undefined, `?id=${id}&hourly=on`)).toEqual({ status: 200, body: { ok: true, hourly_today: true } });
    expect(await flags()).toEqual([[id, true], [id2, false]]);
    expect(db.rows("SELECT hourly_until FROM return_watches WHERE id = ?", id)).toEqual([{ hourly_until: "2026-12-04" }]);
    // 翌日は自然に false
    expect(await flags(new Date("2026-12-04T15:00:00Z"))).toEqual([[id, false], [id2, false]]);
    expect(await call("PUT", undefined, `?id=${id}&hourly=off`)).toEqual({ status: 200, body: { ok: true, hourly_today: false } });
    expect(await flags()).toEqual([[id, false], [id2, false]]);
    expect((await call("PUT", undefined, `?id=${id}&hourly=yes`)).status).toBe(400);
    expect((await call("PUT", undefined, "?id=x&hourly=on")).status).toBe(400);
    expect((await call("PUT", undefined, `?id=${other}&hourly=on`)).status).toBe(404);
  });
});

describe("sendHourlyIfDue (今日だけ 1 時間ごと、1 台ずつ)", () => {
  const at = (iso: string) => new Date(iso);
  let sent: string[];
  const notify = async (text: string) => {
    sent.push(text);
  };
  const on = (id: number, date = "2026-12-04") => db.exec(`UPDATE return_watches SET hourly_until = '${date}' WHERE id = ${id}`);
  beforeEach(() => {
    sent = [];
  });

  it("入れた台だけを 1 台 1 通で送る。入れていない台・終わった台は送らない", async () => {
    const a = seedWatch();
    seedWatch({ vehicle_cd: "3002", vehicle_name: "架空100か3002" });
    const ended = seedWatch({ vehicle_cd: "3003", status: "ended" });
    on(a);
    on(ended);
    expect(await sendHourlyIfDue(db, COMP, at("2026-12-04T01:05:00Z"), notify)).toEqual({ sent: 1, errors: [] });
    expect(sent).toHaveLength(1);
    const row = (await listActiveWatches(db, COMP)).find((w) => w.id === a)!;
    expect(sent[0]).toBe(buildHourlyMessage(row, at("2026-12-04T01:05:00Z")));
    expect(sent[0].split("\n")).toEqual([
      "架空100か3001",
      "架空　太郎",
      "時刻不明",
      "帰着は推定できません (位置も卸地も不明)",
      "",
      "【帰着予定】12/4 10:05 時点",
      "北九州営業所 ← 架空100か3001 架空　太郎",
      "推定できません (位置も卸地も不明)",
    ]);
    expect(sent[0]).toContain("架空100か3001");
    expect(sent[0]).not.toContain("架空100か3002");
  });

  it("同じ時のうちは送らず、時が変われば送る", async () => {
    const a = seedWatch();
    on(a);
    expect((await sendHourlyIfDue(db, COMP, at("2026-12-04T01:05:00Z"), notify)).sent).toBe(1);
    expect((await sendHourlyIfDue(db, COMP, at("2026-12-04T01:55:00Z"), notify)).sent).toBe(0);
    expect((await sendHourlyIfDue(db, COMP, at("2026-12-04T02:00:00Z"), notify)).sent).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("日付 (JST) が変われば止まる", async () => {
    const a = seedWatch();
    on(a);
    expect((await sendHourlyIfDue(db, COMP, at("2026-12-04T15:00:00Z"), notify)).sent).toBe(0); // 12/5 0:00 JST
    expect((await sendHourlyIfDue(db, COMP, at("2026-12-04T14:50:00Z"), notify)).sent).toBe(1); // 12/4 23:50 JST
  });

  it("送れなかった台は時刻を書かず次の tick でやり直す。他の台は続ける", async () => {
    const a = seedWatch();
    const b = seedWatch({ vehicle_cd: "3002", vehicle_name: "架空100か3002" });
    on(a);
    on(b);
    const flaky = async (text: string) => {
      if (text.includes("架空100か3001")) throw new Error("LINE WORKS 失敗");
      sent.push(text);
    };
    expect(await sendHourlyIfDue(db, COMP, NOW, flaky)).toEqual({ sent: 1, errors: ["3001: LINE WORKS 失敗"] });
    expect(
      await sendHourlyIfDue(db, COMP, NOW, async () => {
        throw "文字列";
      }),
    ).toEqual({ sent: 0, errors: ["3001: 文字列"] });
    expect(await sendHourlyIfDue(db, COMP, at("2026-12-04T01:10:00Z"), notify)).toEqual({ sent: 1, errors: [] });
    expect(sent.at(-1)).toContain("架空100か3001");
  });
});

describe("loadWatchTrips (一番星のモーダル)", () => {
  const url = (q: string) => new URL(`https://relay/restraint-api/return-watch/trips${q}`);
  const t = (over: Record<string, unknown>) => ({
    sale_date: "2026-12-04", delivery_date: "2026-12-07", customer_code: "100001", customer_name: " 架空商事 ",
    origin_area_name: "架空県", origin: "架空県甲市", dest_area_name: "架空県乙市", dest: "架空県乙市丙町",
    item_name: " 鋼材 ", quantity: 1, unit: "車", request_kind: "0", driver_code: "9001", driver_name: "架空　太郎",
    vehicle_branch: "00", amount: 100000, ...over,
  });
  // NOW = 12/4 10:00 JST。12/3 積み (卸し済み 12/3) → 12/4 積み・12/7 卸し (積んでいる荷) → 12/8 積み・12/10 卸し (最後)
  const data = [
    t({ sale_date: "2026-12-08", delivery_date: "2026-12-10", dest: "", dest_area_name: "架空県丁市" }),
    t({}),
    t({ sale_date: "2026-12-03", delivery_date: "2026-12-03", origin: "", quantity: null, unit: "" }),
    t({ customer_code: "000002", customer_name: "運行記録簿用", item_name: "積置休み", sale_date: "2026-12-05", delivery_date: "2026-12-05" }),
    t({ request_kind: "1", sale_date: "2026-12-04", delivery_date: "2026-12-04" }),
    t({ driver_code: "9999", vehicle_branch: "01", sale_date: "2026-12-04" }),
    // 納入日の無い行は、同じ積日の中で先に並ぶ
    t({ sale_date: "2026-12-08", delivery_date: "" }),
    t({ sale_date: "2026-12-08", delivery_date: null }),
  ];

  it("推定と同じ口と枝番で引き、積日順に並べて最後の卸と積んでいる荷に印を付ける。金額は返さない", async () => {
    const id = seedWatch();
    const paths: string[] = [];
    const r = await loadWatchTrips(db, COMP, url(`?id=${id}`), NOW, async (path) => {
      paths.push(path);
      return { data };
    });
    expect(paths).toEqual([ichibanTripsPath("3001", NOW)]);
    expect(r.status).toBe(200);
    const body = r.body as { rows: Record<string, unknown>[]; excluded: number };
    expect(body.excluded).toBe(1);
    expect(body.rows.map((x) => [x.sale_date, x.kind, x.role])).toEqual([
      ["2026-12-03", "transport", null],
      ["2026-12-04", "billing", null],
      ["2026-12-04", "transport", "cargo"],
      ["2026-12-05", "record", null],
      ["2026-12-08", "transport", null],
      ["2026-12-08", "transport", null],
      ["2026-12-08", "transport", "last"],
    ]);
    expect(body.rows[2]).toEqual({
      sale_date: "2026-12-04", delivery_date: "2026-12-07", customer_name: "架空商事", origin: "架空県甲市",
      dest: "架空県乙市丙町", item_name: "鋼材", quantity: "1 車", driver_name: "架空　太郎", kind: "transport", role: "cargo",
    });
    // 発地・着地の詳細が空なら地域名、数量が無ければ空
    expect(body.rows[0]).toMatchObject({ origin: "架空県", quantity: "" });
    expect(body.rows[6]).toMatchObject({ dest: "架空県丁市", delivery_date: "2026-12-10" });
    expect(body.rows[4].delivery_date).toBeNull();
    expect(JSON.stringify(body)).not.toContain("100000");
  });

  it("入力不備・他社や終わった行は 4xx、一番星が引けなければ 502、車輌C が 4 桁にならなければ空", async () => {
    const id = seedWatch();
    const other = seedWatch({ comp_id: "22222222" });
    const ended = seedWatch({ vehicle_cd: "3002", status: "ended" });
    const ok = async () => ({ data });
    expect((await loadWatchTrips(db, COMP, url("?id=x"), NOW, ok)).status).toBe(400);
    expect((await loadWatchTrips(db, COMP, url(`?id=${other}`), NOW, ok)).status).toBe(404);
    expect((await loadWatchTrips(db, COMP, url(`?id=${ended}`), NOW, ok)).status).toBe(404);
    const failed = await loadWatchTrips(db, COMP, url(`?id=${id}`), NOW, async () => {
      throw new Error("HTTP 503");
    });
    expect(failed).toEqual({ status: 502, body: { error: "一番星を引けませんでした: HTTP 503" } });
    const failed2 = await loadWatchTrips(db, COMP, url(`?id=${id}`), NOW, async () => {
      throw "x";
    });
    expect(failed2.body).toEqual({ error: "一番星を引けませんでした: x" });
    const odd = seedWatch({ vehicle_cd: "架空" });
    const r = await loadWatchTrips(db, COMP, url(`?id=${odd}`), NOW, ok);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rows: [], excluded: 0 });
  });
});

describe("nearestOutlook (1 時間ごとの 1 行目)", () => {
  const etaJson = (over: Record<string, unknown>) =>
    JSON.stringify({ basis: "last_delivery", eta: "2026-12-07T05:00:00.000Z", etaDate: "2026-12-07", straightKm: 100, lastDelivery: null, plannedReturnDate: null, mismatchDays: null, ...over });
  const stop = (depotEta: string) => ({ depotEta, reason: "weekend", nextDelivery: { date: "2026-12-07", area: "架空県" } });
  it("寄っている最中 > 寄る見込み (帰着より先) > 帰着 > 推定なし。時刻と中身を分けて返す", () => {
    expect(nearestOutlook(watchRow({ stopover_at: "2026-12-04T23:50:00.000Z", eta_json: etaJson({}) }))).toEqual({ time: "12/5 08:50〜", text: "北九州営業所に寄っています" });
    expect(nearestOutlook(watchRow({ keep_watching: 1 }))).toEqual({ time: "出発待ち", text: "北九州営業所で次の出発を待っています" });
    expect(nearestOutlook(watchRow({ eta_json: etaJson({ stopover: stop("2026-12-05T10:17:00.000Z") }) }))).toEqual({ time: "12/5 19:17 頃", text: "北九州営業所に寄る見込み" });
    // 寄る見込みが帰着より後なら帰着を出す
    expect(nearestOutlook(watchRow({ eta_json: etaJson({ stopover: stop("2026-12-08T00:00:00.000Z") }) }))).toEqual({ time: "12/7 14:00 頃", text: "北九州営業所に帰着見込み" });
    expect(nearestOutlook(watchRow({ eta_json: etaJson({}) }))).toEqual({ time: "12/7 14:00 頃", text: "北九州営業所に帰着見込み" });
    expect(nearestOutlook(watchRow({ eta_json: etaJson({ eta: null }) }))).toEqual({ time: "時刻不明", text: "帰着は推定できません (位置も卸地も不明)" });
    expect(nearestOutlook(watchRow({ depot_key: "nowhere", eta_json: etaJson({}) })).text).toBe("nowhereに帰着見込み");
  });
  it("1 時間ごとの先頭は 車両 / 乗務員 / 時刻 / 見込み の 4 行。乗務員が空なら「乗務員なし」、車名が無ければ車輌C", () => {
    const head = (over: Partial<ReturnWatchRow>) => buildHourlyMessage(watchRow({ eta_json: etaJson({}), ...over }), NOW).split("\n").slice(0, 5);
    expect(head({})).toEqual(["架空100か3001", "架空　太郎", "12/7 14:00 頃", "北九州営業所に帰着見込み", ""]);
    expect(head({ vehicle_name: null, driver_name: null }).slice(0, 2)).toEqual(["3001", "乗務員なし"]);
  });

});

describe("describeWatchLines (1 時間ごとの詳細、項目ごとに 1 行)", () => {
  it("見出し → 帰着予定 → 寄る見込み → 積置休み → 帰庫予定 → 変更 を 1 行ずつ。1 行版と同じ項目", () => {
    const eta = JSON.stringify({
      basis: "last_delivery", eta: "2026-12-07T05:38:00.000Z", etaDate: "2026-12-07", straightKm: 100,
      lastDelivery: { date: "2026-12-07", area: "架空県" }, plannedReturnDate: "2026-12-08", mismatchDays: 1,
      stopover: { depotEta: "2026-12-05T10:11:00.000Z", reason: "weekend", nextDelivery: { date: "2026-12-07", area: "架空県" } },
      stockRestDates: ["2026-12-06"],
    });
    const row = watchRow({ eta_json: eta, eta_date: "2026-12-07", prev_eta_date: "2026-12-06" });
    expect(describeWatchLines(row).split("\n")).toEqual([
      "北九州営業所 ← 架空100か3001 架空　太郎",
      "12/7 14:38 頃 (12/7 架空県 卸し後)",
      "[途中 12/5 19:11 頃 北九州営業所に寄る見込み (土日祝、12/7 架空県 卸しの前)]",
      "[積置休み 12/6]",
      "[帰庫予定 12/8 / +1日ずれ]",
      "※変更 12/6→12/7",
    ]);
    expect(describeWatchLine(row)).toBe(
      describeWatchLines(row).split("\n")[0] + ": " + describeWatchLines(row).split("\n").slice(1).join(" "),
    );
  });
});
