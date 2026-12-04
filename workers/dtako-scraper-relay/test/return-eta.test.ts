import { describe, it, expect } from "vitest";
import {
  DEFAULT_RETURN_ETA_PARAMS,
  estimateReturnEta,
  findLastDelivery,
  findPlannedReturnDate,
  jstDate,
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

  it("卸日の出発時刻を過ぎていれば今から出発する", () => {
    const rows = [row({ delivery_date: "2026-12-04", dest_area_name: AREA_A })];
    const late = new Date("2026-12-04T06:00:00Z"); // 15:00 JST
    const r = estimateReturnEta({ now: late, depot: DEPOT, position: HERE, rows, areaPoints });
    const km = haversineKm(AREA_A_POINT, DEPOT) as number;
    expect(r.basis).toBe("last_delivery");
    expect(r.eta).toBe(new Date(late.getTime() + travelMs(km, DEFAULT_RETURN_ETA_PARAMS)).toISOString());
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
