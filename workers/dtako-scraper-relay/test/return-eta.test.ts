import { describe, it, expect } from "vitest";
import {
  DEFAULT_RETURN_ETA_PARAMS,
  estimateReturnEta,
  findLastDelivery,
  findCargoOnBoard,
  findPlannedReturnDate,
  findStockRestDates,
  forecastStopover,
  legKm,
  isDayOff,
  jstDate,
  selectOwnRows,
  travelMs,
  type IchibanTripRow,
} from "../src/return-eta";
import { haversineKm } from "../src/depot-distance";
import type { LatLng } from "../src/depot-distance";

// 架空の座標と地域名 (実在の営業所・取引先を写さない)。
const DEPOT: LatLng = { lat: 33.0, lng: 130.0 };
const AREA_A = "架空県甲市";
const AREA_A_POINT: LatLng = { lat: 34.0, lng: 131.0 };
const AREA_B = "架空県乙市";
const HERE: LatLng = { lat: 33.5, lng: 130.5 };

// 2026-12-04 10:00 JST
const NOW = new Date("2026-12-04T01:00:00Z");
const HOUR = 3_600_000;

function row(over: Partial<IchibanTripRow>): IchibanTripRow {
  return {
    sale_date: "2026-12-04",
    delivery_date: null,
    customer_code: "100001",
    dest_area_name: "",
    item_name: "",
    request_kind: "0",
    driver_code: "9001",
    vehicle_branch: "00",
    ...over,
  };
}

describe("jstDate", () => {
  it("UTC 15:00 以降は JST の翌日", () => {
    expect(jstDate(new Date("2026-12-03T14:59:00Z"))).toBe("2026-12-03");
    expect(jstDate(new Date("2026-12-03T15:00:00Z"))).toBe("2026-12-04");
  });
});

describe("travelMs", () => {
  const p = { ...DEFAULT_RETURN_ETA_PARAMS, detourFactor: 1, averageSpeedKmh: 60 };
  it("4 時間未満は休憩なし", () => {
    expect(travelMs(180, p)).toBe(3 * HOUR);
  });
  it("4 時間ごとに 30 分の休憩", () => {
    expect(travelMs(240, p)).toBe(4.5 * HOUR);
  });
  it("1 日の運転上限ごとに休息を足す", () => {
    // 9h 運転 → 休憩 2 回 (1h) + 休息 1 回 (8h)
    expect(travelMs(540, p)).toBe(18 * HOUR);
  });
  it("迂回係数を掛ける", () => {
    expect(travelMs(100, { ...p, detourFactor: 1.2 })).toBe(2 * HOUR);
  });
});

describe("findLastDelivery", () => {
  it("今日以降の運送行のうち納入年月日が最も遅いものを返す", () => {
    const rows = [
      row({ delivery_date: "2026-12-05", dest_area_name: AREA_B }),
      row({ delivery_date: "2026-12-06", dest_area_name: AREA_A }),
      row({ delivery_date: "2026-12-03", dest_area_name: AREA_B }),
    ];
    expect(findLastDelivery(rows, "2026-12-04")?.dest_area_name).toBe(AREA_A);
  });
  it("運行記録簿用・請求のみ・納入年月日なし・過去の行は除く", () => {
    const rows = [
      row({ customer_code: "000002", delivery_date: "2026-12-09" }),
      row({ request_kind: "1", delivery_date: "2026-12-09" }),
      row({ delivery_date: null }),
      row({ delivery_date: "2026-12-01" }),
    ];
    expect(findLastDelivery(rows, "2026-12-04")).toBeNull();
  });
  it("後から積んだ荷がある行は卸し済みとして除く。納入日が同じなら積日の遅い方", () => {
    // 12/4 積み → 納入 12/7 (A) の後に、12/5 (今日) 積み → 納入 12/7 (B) がある
    const rows = [
      row({ sale_date: "2026-12-04", delivery_date: "2026-12-07", dest_area_name: AREA_A }),
      row({ sale_date: "2026-12-05", delivery_date: "2026-12-07", dest_area_name: AREA_B }),
    ];
    expect(findLastDelivery(rows, "2026-12-05")?.dest_area_name).toBe(AREA_B);
    // 対照: 後の積みが未来 (積日 > 今日) なら、まだ積んでいないので前の荷は残る。納入日の遅い方を選ぶ
    const future = [
      row({ sale_date: "2026-12-04", delivery_date: "2026-12-08", dest_area_name: AREA_A }),
      row({ sale_date: "2026-12-06", delivery_date: "2026-12-07", dest_area_name: AREA_B }),
    ];
    expect(findLastDelivery(future, "2026-12-05")?.dest_area_name).toBe(AREA_A);
    // 運行記録簿用の行は「後の積み」に数えない
    const record = [
      row({ sale_date: "2026-12-04", delivery_date: "2026-12-07", dest_area_name: AREA_A }),
      row({ customer_code: "000002", sale_date: "2026-12-05", delivery_date: "2026-12-05" }),
    ];
    expect(findLastDelivery(record, "2026-12-05")?.dest_area_name).toBe(AREA_A);
  });
  it("同じ日なら先に出た行を残す", () => {
    const rows = [
      row({ delivery_date: "2026-12-05", dest_area_name: AREA_A }),
      row({ delivery_date: "2026-12-05", dest_area_name: AREA_B }),
    ];
    expect(findLastDelivery(rows, "2026-12-04")?.dest_area_name).toBe(AREA_A);
  });
});

describe("findPlannedReturnDate", () => {
  it("今日以降で最も早い帰庫行の売上年月日", () => {
    const rows = [
      row({ customer_code: "000002", item_name: "帰庫", sale_date: "2026-12-08" }),
      row({ customer_code: "000002", item_name: " 帰庫 ", sale_date: "2026-12-06" }),
      row({ customer_code: "000002", item_name: "帰庫", sale_date: "2026-12-01" }),
      row({ customer_code: "000002", item_name: "空車回送", sale_date: "2026-12-05" }),
      row({ customer_code: "100001", item_name: "帰庫", sale_date: "2026-12-05" }),
      row({ customer_code: "000002", item_name: "帰庫", sale_date: "2026-12-09" }),
    ];
    expect(findPlannedReturnDate(rows, "2026-12-04")).toBe("2026-12-06");
  });
  it("帰庫行が無ければ null", () => {
    expect(findPlannedReturnDate([row({})], "2026-12-04")).toBeNull();
  });
});

describe("estimateReturnEta", () => {
  const areaPoints = new Map<string, LatLng | null>([
    [AREA_A, AREA_A_POINT],
    [AREA_B, null],
  ]);

  it("最後の卸が先なら卸地から、卸日の既定時刻に出発して推定する", () => {
    const rows = [
      row({ delivery_date: "2026-12-06", dest_area_name: AREA_A }),
      row({ customer_code: "000002", item_name: "帰庫", sale_date: "2026-12-07" }),
    ];
    const r = estimateReturnEta({ now: NOW, depot: DEPOT, position: HERE, rows, areaPoints });
    const km = haversineKm(AREA_A_POINT, DEPOT) as number;
    const depart = new Date("2026-12-06T03:00:00Z"); // 12:00 JST
    expect(r.basis).toBe("last_delivery");
    expect(r.straightKm).toBe(km);
    expect(r.eta).toBe(new Date(depart.getTime() + travelMs(km, DEFAULT_RETURN_ETA_PARAMS)).toISOString());
    expect(r.lastDelivery).toEqual({ date: "2026-12-06", area: AREA_A });
    expect(r.plannedReturnDate).toBe("2026-12-07");
    expect(r.etaDate).toBe(jstDate(new Date(r.eta as string)));
    const diff = (Date.parse(`${r.etaDate}T00:00:00Z`) - Date.parse("2026-12-07T00:00:00Z")) / 86_400_000;
    expect(r.mismatchDays).toBe(diff);
  });

  it("卸日の出発時刻を過ぎても、卸地より営業所に近づいていない (か位置が無い) なら卸地を今出発する", () => {
    const rows = [row({ delivery_date: "2026-12-04", dest_area_name: AREA_A })];
    const late = new Date("2026-12-04T06:00:00Z"); // 15:00 JST
    const km = haversineKm(AREA_A_POINT, DEPOT) as number;
    for (const position of [AREA_A_POINT, { lat: 34.5, lng: 131.5 }, null]) {
      const r = estimateReturnEta({ now: late, depot: DEPOT, position, rows, areaPoints });
      expect(r.basis).toBe("last_delivery");
      expect(r.eta).toBe(new Date(late.getTime() + travelMs(km, DEFAULT_RETURN_ETA_PARAMS)).toISOString());
    }
  });

  it("卸日の出発時刻を過ぎて卸地より営業所に近ければ、走り出したとみて現在位置から推定する", () => {
    const rows = [row({ delivery_date: "2026-12-04", dest_area_name: AREA_A })];
    const late = new Date("2026-12-04T06:00:00Z"); // 15:00 JST
    const r = estimateReturnEta({ now: late, depot: DEPOT, position: HERE, rows, areaPoints });
    const km = haversineKm(HERE, DEPOT) as number;
    expect(r.basis).toBe("current_position");
    expect(r.straightKm).toBe(km);
    expect(r.eta).toBe(new Date(late.getTime() + travelMs(km, DEFAULT_RETURN_ETA_PARAMS)).toISOString());
    expect(r.lastDelivery).toEqual({ date: "2026-12-04", area: AREA_A });
    // 出発時刻より前は、営業所に近くても (まだ卸していないので) 卸地から
    const before = estimateReturnEta({ now: NOW, depot: DEPOT, position: HERE, rows, areaPoints });
    expect(before.basis).toBe("last_delivery");
  });

  it("卸地の座標が引けなければ現在位置から推定する", () => {
    const rows = [row({ delivery_date: "2026-12-06", dest_area_name: AREA_B })];
    const r = estimateReturnEta({ now: NOW, depot: DEPOT, position: HERE, rows, areaPoints });
    expect(r.basis).toBe("current_position");
    expect(r.straightKm).toBe(haversineKm(HERE, DEPOT));
    expect(r.lastDelivery).toEqual({ date: "2026-12-06", area: AREA_B });
    expect(r.plannedReturnDate).toBeNull();
    expect(r.mismatchDays).toBeNull();
  });

  it("未登録の地域も現在位置から推定する", () => {
    const rows = [row({ delivery_date: "2026-12-06", dest_area_name: "未登録" })];
    const r = estimateReturnEta({ now: NOW, depot: DEPOT, position: HERE, rows, areaPoints });
    expect(r.basis).toBe("current_position");
  });

  it("運送行が無ければ現在位置から今出発して推定する", () => {
    const r = estimateReturnEta({ now: NOW, depot: DEPOT, position: HERE, rows: [], areaPoints });
    const km = haversineKm(HERE, DEPOT) as number;
    expect(r.basis).toBe("current_position");
    expect(r.eta).toBe(new Date(NOW.getTime() + travelMs(km, DEFAULT_RETURN_ETA_PARAMS)).toISOString());
    expect(r.lastDelivery).toBeNull();
  });

  it("位置も卸地も無ければ unknown (0 km に倒さない)", () => {
    const rows = [row({ customer_code: "000002", item_name: "帰庫", sale_date: "2026-12-05" })];
    const r = estimateReturnEta({ now: NOW, depot: DEPOT, position: null, rows, areaPoints });
    expect(r).toEqual({
      basis: "unknown",
      eta: null,
      etaDate: null,
      straightKm: null,
      lastDelivery: null,
      plannedReturnDate: "2026-12-05",
      mismatchDays: null,
      stopover: null,
      stockRestDates: [],
    });
  });

  it("推測と帰庫の日付のずれを日数で返す", () => {
    const rows = [row({ customer_code: "000002", item_name: "帰庫", sale_date: "2026-12-04" })];
    const params = { ...DEFAULT_RETURN_ETA_PARAMS, averageSpeedKmh: 1 };
    const r = estimateReturnEta({ now: NOW, depot: DEPOT, position: HERE, rows, areaPoints, params });
    expect(r.mismatchDays).toBeGreaterThan(0);
    const back = new Date(`${r.etaDate}T00:00:00Z`).getTime() - new Date("2026-12-04T00:00:00Z").getTime();
    expect(r.mismatchDays).toBe(back / 86_400_000);
  });
});

describe("selectOwnRows", () => {
  it("監視中の乗務員の最新の行の枝番に絞る (同じ車輌C の別の車を混ぜない)", () => {
    const rows = [
      row({ driver_code: "9001", vehicle_branch: "01", sale_date: "2026-11-01" }),
      row({ driver_code: "9001", vehicle_branch: "00", sale_date: "2026-12-01" }),
      row({ driver_code: "9001", vehicle_branch: "01", sale_date: "2026-11-15" }),
      row({ driver_code: "", vehicle_branch: "00", customer_code: "000002" }),
      row({ driver_code: "9002", vehicle_branch: "01" }),
    ];
    expect(selectOwnRows(rows, "9001").map((r) => r.sale_date)).toEqual(["2026-12-01", "2026-12-04"]);
  });
  it("乗務員の行が無い・乗務員CD が無いなら絞らない", () => {
    const rows = [row({ driver_code: "9002", vehicle_branch: "01" }), row({ vehicle_branch: "00" })];
    expect(selectOwnRows(rows, "9999")).toHaveLength(2);
    expect(selectOwnRows(rows, null)).toHaveLength(2);
  });
});

describe("findCargoOnBoard / findStockRestDates / isDayOff", () => {
  it("積日が今日以前で卸し終えていない運送行のうち、最も早く卸すもの", () => {
    const rows = [
      row({ sale_date: "2026-12-03", delivery_date: "2026-12-08", dest_area_name: AREA_B }),
      row({ sale_date: "2026-12-04", delivery_date: "2026-12-07", dest_area_name: AREA_A }),
      // 次の運行 (積日が先)・運行記録簿用・請求のみ・納入日なし・卸し終えた行は数えない
      row({ sale_date: "2026-12-05", delivery_date: "2026-12-06" }),
      row({ customer_code: "000002", sale_date: "2026-12-04", delivery_date: "2026-12-05" }),
      row({ request_kind: "1", delivery_date: "2026-12-05" }),
      row({ delivery_date: null }),
      row({ sale_date: "2026-12-01", delivery_date: "2026-12-03" }),
    ];
    expect(findCargoOnBoard(rows, NOW)?.dest_area_name).toBe(AREA_A);
  });
  it("後から積んだ荷があれば、前に積んだ荷は積んでいない (今積んでいるのは後の荷)", () => {
    const now = new Date("2026-12-05T07:00:00Z"); // 12/5 16:00 JST
    const rows = [
      row({ sale_date: "2026-12-04", delivery_date: "2026-12-07", dest_area_name: AREA_A }),
      row({ sale_date: "2026-12-05", delivery_date: "2026-12-07", dest_area_name: AREA_B }),
    ];
    expect(findCargoOnBoard(rows, now)?.dest_area_name).toBe(AREA_B);
  });
  it("今日卸す荷は、卸し終える時刻 (既定 12 時) を過ぎたら積んでいない", () => {
    const rows = [row({ delivery_date: "2026-12-04" })];
    expect(findCargoOnBoard(rows, NOW)).not.toBeNull();
    expect(findCargoOnBoard(rows, new Date("2026-12-04T03:00:00Z"))).toBeNull();
  });
  it("積置休みは今日以降の日付だけ、重複なしの昇順", () => {
    const rows = [
      row({ customer_code: "000002", item_name: " 積置休み ", sale_date: "2026-12-06" }),
      row({ customer_code: "000002", item_name: "積置休み", sale_date: "2026-12-05" }),
      row({ customer_code: "000002", item_name: "積置休み", sale_date: "2026-12-05" }),
      row({ customer_code: "000002", item_name: "積置休み", sale_date: "2026-12-03" }),
      row({ customer_code: "000002", item_name: "帰庫", sale_date: "2026-12-07" }),
      row({ item_name: "積置休み", sale_date: "2026-12-07" }),
    ];
    expect(findStockRestDates(rows, "2026-12-04")).toEqual(["2026-12-05", "2026-12-06"]);
  });
  it("土日と祝日が休み", () => {
    expect(["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-11-03"].map(isDayOff)).toEqual([false, true, true, false, true]);
  });
});

describe("forecastStopover (営業所に途中で寄る見込み)", () => {
  // 西 → 営業所 → 東 にほぼ一直線に並べる (架空)
  const DEPOT_MID: LatLng = { lat: 34.5, lng: 135.5 };
  const WEST: LatLng = { lat: 34.0, lng: 132.0 };
  const EAST: LatLng = { lat: 35.5, lng: 140.0 };
  const BEHIND: LatLng = { lat: 33.0, lng: 129.0 };
  const base = {
    now: NOW, // 12/4 (金) 10:00
    depot: DEPOT_MID,
    position: WEST,
    nextPoint: EAST,
    stockRestDates: [] as string[],
    params: DEFAULT_RETURN_ETA_PARAMS,
  };
  const cargo = (delivery: string) => row({ delivery_date: delivery, dest_area_name: AREA_A });

  it("道筋に営業所があり、着いてから納入までに土日があれば weekend", () => {
    const f = forecastStopover({ ...base, next: cargo("2026-12-07") });
    const toDepot = haversineKm(WEST, DEPOT_MID) as number;
    expect(f).toEqual({
      depotEta: new Date(NOW.getTime() + travelMs(toDepot, DEFAULT_RETURN_ETA_PARAMS)).toISOString(),
      reason: "weekend",
      nextDelivery: { date: "2026-12-07", area: AREA_A },
    });
  });
  it("平日の祝日をはさむなら weekend (土日祝)", () => {
    // 11/3 (火・文化の日) 10:00 → 翌日卸し。同じ並びの平日 (11/10 → 11/11) は余りが無く寄らない
    expect(forecastStopover({ ...base, now: new Date("2026-11-03T01:00:00Z"), next: cargo("2026-11-04") })?.reason).toBe("weekend");
    expect(forecastStopover({ ...base, now: new Date("2026-11-10T01:00:00Z"), next: cargo("2026-11-11") })).toBeNull();
  });
  it("平日でも 1 日以上余るなら slack", () => {
    const mon = new Date("2026-12-07T01:00:00Z");
    expect(forecastStopover({ ...base, now: mon, next: cargo("2026-12-11") })?.reason).toBe("slack");
  });
  it("平日で余りが無ければ寄らない。ただし間に積置休みがあれば stock_rest", () => {
    const mon = new Date("2026-12-07T01:00:00Z");
    expect(forecastStopover({ ...base, now: mon, next: cargo("2026-12-08") })).toBeNull();
    expect(
      forecastStopover({ ...base, now: mon, next: cargo("2026-12-08"), stockRestDates: ["2026-12-07"] })?.reason,
    ).toBe("stock_rest");
  });
  it("営業所が道筋から外れる・荷が無い・位置や卸地の座標が無ければ null", () => {
    expect(forecastStopover({ ...base, nextPoint: BEHIND, next: cargo("2026-12-07") })).toBeNull();
    expect(forecastStopover({ ...base, next: null })).toBeNull();
    expect(forecastStopover({ ...base, position: null, next: cargo("2026-12-07") })).toBeNull();
    expect(forecastStopover({ ...base, nextPoint: null, next: cargo("2026-12-07") })).toBeNull();
  });
});

describe("legKm (本州と九州をまたぐと関門を通す)", () => {
  const KANMON: LatLng = { lat: 33.96, lng: 130.96 };
  const HONSHU: LatLng = { lat: 34.47, lng: 132.59 }; // 広島の山あい
  const KYUSHU_NORTH: LatLng = { lat: 33.89, lng: 130.68 }; // 北九州
  const KYUSHU_SOUTH: LatLng = { lat: 32.79, lng: 130.74 }; // 熊本
  const HONSHU_WEST_TIP: LatLng = { lat: 33.95, lng: 131.25 }; // 宇部 (緯度 34 未満でも本州)
  const via = (a: LatLng, b: LatLng) => (haversineKm(a, KANMON) as number) + (haversineKm(KANMON, b) as number);

  it("同じ島どうしは直線のまま", () => {
    expect(legKm(KYUSHU_NORTH, KYUSHU_SOUTH)).toBe(haversineKm(KYUSHU_NORTH, KYUSHU_SOUTH));
    expect(legKm(HONSHU, HONSHU_WEST_TIP)).toBe(haversineKm(HONSHU, HONSHU_WEST_TIP));
  });
  it("本州と九州をまたぐと関門を経由する (直線より長い)", () => {
    expect(legKm(HONSHU, KYUSHU_SOUTH)).toBe(via(HONSHU, KYUSHU_SOUTH));
    expect(legKm(HONSHU_WEST_TIP, KYUSHU_SOUTH)).toBe(via(HONSHU_WEST_TIP, KYUSHU_SOUTH));
    expect(legKm(HONSHU, KYUSHU_SOUTH)).toBeGreaterThan(haversineKm(HONSHU, KYUSHU_SOUTH) as number);
  });
  it("広島 → 北九州の営業所 → 熊本卸しは、土曜に寄る見込みになる (直線だと寄り道 56km で外れていた)", () => {
    const input = {
      now: new Date("2026-12-05T06:10:00Z"), // 12/5 (土) 15:10
      depot: KYUSHU_NORTH,
      position: HONSHU,
      next: row({ delivery_date: "2026-12-07", dest_area_name: AREA_A }),
      nextPoint: KYUSHU_SOUTH,
      stockRestDates: [] as string[],
      params: DEFAULT_RETURN_ETA_PARAMS,
    };
    expect(forecastStopover(input)?.reason).toBe("weekend");
    // 対照: 直線の寄り道は基準 (30km) を超える
    const straightDetour =
      (haversineKm(HONSHU, KYUSHU_NORTH) as number) +
      (haversineKm(KYUSHU_NORTH, KYUSHU_SOUTH) as number) -
      (haversineKm(HONSHU, KYUSHU_SOUTH) as number);
    expect(straightDetour).toBeGreaterThan(DEFAULT_RETURN_ETA_PARAMS.stopoverMaxDetourKm);
  });
});

describe("estimateReturnEta の途中で寄る見込み", () => {
  const DEPOT_MID: LatLng = { lat: 34.5, lng: 135.5 };
  const rows = [
    row({ sale_date: "2026-12-04", delivery_date: "2026-12-07", dest_area_name: AREA_A }),
    row({ customer_code: "000002", item_name: "積置休み", sale_date: "2026-12-05" }),
  ];
  const points = new Map<string, LatLng | null>([[AREA_A, { lat: 35.5, lng: 140.0 }]]);
  it("積んだ荷の手前に営業所があれば stopover を出し、積置休みも並べる", () => {
    const r = estimateReturnEta({ now: NOW, depot: DEPOT_MID, position: { lat: 34.0, lng: 132.0 }, rows, areaPoints: points });
    expect(r.stopover?.reason).toBe("weekend");
    expect(r.stockRestDates).toEqual(["2026-12-05"]);
    expect(r.basis).toBe("last_delivery");
  });
  it("いま営業所に寄っている間は出さない", () => {
    const r = estimateReturnEta({ now: NOW, depot: DEPOT_MID, stoppedAtDepot: true, position: DEPOT_MID, rows, areaPoints: points });
    expect(r.stopover).toBeNull();
  });
});
