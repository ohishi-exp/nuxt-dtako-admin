import { describe, expect, it } from "vitest";
import { buildHighwayIndex, type TrackPoint } from "../src/net780-analysis";
import { markWays, onRememberedRoad, touchesHighway } from "../src/net780-remember";

/** 緯度 34 の東西の線。経度 0.01 度 = 約 920m、緯度 0.001 度 = 約 111m */
const road: TrackPoint[] = [[0, 34, 131, 60], [60, 34, 131.01, 70], [120, 34, 131.02, 70]];

describe("onRememberedRoad", () => {
  it("覚えた線から 100m 以内なら同じ道。点と点の間でもよい", () => {
    expect(onRememberedRoad([[0, 34.0008, 131.005, 70]], [road])).toBe(true); // 約 89m
    expect(onRememberedRoad([[0, 34.001, 131.005, 70]], [road])).toBe(false); // 約 111m
    expect(onRememberedRoad([[0, 34, 131.03, 70]], [road])).toBe(false); // 端より先
  });
  it("65km/h を超えた点の半分以上で決める。超えていない点は数えない", () => {
    const on: TrackPoint = [0, 34, 131.005, 70];
    const off: TrackPoint = [60, 35, 131, 70];
    expect(onRememberedRoad([on, off], [road])).toBe(true);
    expect(onRememberedRoad([on, off, off], [road])).toBe(false);
    expect(onRememberedRoad([on, [60, 35, 131, 65]], [road])).toBe(true);
    expect(onRememberedRoad([[0, 34, 131.005, 65]], [road])).toBe(false);
  });
  it("複数の道にまたがってもよく、道が無ければ当たらない", () => {
    const other: TrackPoint[] = [[0, 36, 138, 70]];
    expect(onRememberedRoad([[0, 34, 131, 70], [60, 36, 138, 70]], [road, other])).toBe(true);
    expect(onRememberedRoad(road, [])).toBe(false);
  });
  it("GPS が長く途切れた 2 点の間は道とみなさない (点の周りだけ)", () => {
    const gap: TrackPoint[] = [[0, 34, 131, 70], [151, 34, 131.02, 70]];
    expect(onRememberedRoad([[0, 34, 131.01, 70]], [gap])).toBe(false);
    expect(onRememberedRoad([[0, 34, 131.02, 70]], [gap])).toBe(true);
  });
});

describe("markWays", () => {
  const start = "2026-01-05 09:00:00";
  const ways = [
    { button: "専用", start, verdict: "candidate" as const },
    { button: "高速", start, verdict: "candidate" as const },
    { button: "専用", start, verdict: "ok" as const },
  ];
  const tracks = [{ button: "専用", start, points: road }];
  const mark = (on: boolean, roads = [{ points: road }]) => markWays(ways, tracks, () => on, roads);

  it("足した道 → 誤検知、覚えた道 → 確認済み、どちらでもない → null。足した道が先", () => {
    expect(mark(true)[0]).toEqual({ ...ways[0], on_road: true, auto: "false_positive" });
    expect(mark(false)[0]).toEqual({ ...ways[0], on_road: false, auto: "confirmed" });
    expect(mark(false, [])[0]).toEqual({ ...ways[0], on_road: false, auto: null });
  });
  it("候補でない操作と、線の無い候補はそのまま", () => {
    expect(mark(true).slice(1)).toEqual(ways.slice(1));
  });
});

it("touchesHighway は 1 点でも乗っていれば true", () => {
  const index = buildHighwayIndex({ year: 2025, lines: [[13100000, 3400000, 1000, 0]] });
  expect(touchesHighway([[0, 35, 131, 70], [60, 34, 131.005, 70]], index)).toBe(true);
  expect(touchesHighway([[0, 35, 131, 70]], index)).toBe(false);
});
