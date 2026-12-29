import { describe, expect, it } from "vitest";
import type { TrackPoint } from "../src/net780-analysis";
import { type LimitRoad, matchLimits, tileOf } from "../src/net780-limits";

const at = (lat: number, lon: number): TrackPoint => [0, lat, lon, 70];

it("タイルの名前は 0.5 度ごと (build.py と同じ)", () => {
  expect(tileOf(at(34.1, 131.6))).toBe("263_68");
  expect(tileOf(at(33.99, 131.49))).toBe("262_67");
});

describe("matchLimits", () => {
  // 緯度 34 の東西の道 (途中で曲がらず 3 点) と、100m 北の並走する道
  const roads: LimitRoad[] = [
    [60, 1, "国道A", [13100000, 3400000, 5000, 0, 5000, 0]],
    [0, 0, "県道B", [13100000, 3400090, 10000, 0]],
  ];
  it("30m 以内で一番近い道の制限速度と名前を返す", () => {
    expect(matchLimits([at(34.0001, 131.02), at(34.0008, 131.07), at(34.0002, 131.09)], roads)).toEqual([[60, "国道A", 1], [0, "県道B", 0], [60, "国道A", 1]]);
  });
  it("30m より遠い点・道の端より先の点は null", () => {
    expect(matchLimits([at(33.9995, 131.05), at(34, 131.101), at(36, 140)], roads)).toEqual([null, null, null]);
  });
  it("升の境をまたいだ道も、長さ 0 の線も見つける", () => {
    expect(matchLimits([at(34.00005, 131.01)], [[50, 2, "C", [13101000, 3399990, 0, 0]]])).toEqual([[50, "C", 2]]);
    expect(matchLimits([], roads)).toEqual([]);
  });
});
