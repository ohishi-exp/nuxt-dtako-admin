import { describe, expect, it } from "vitest";
import freeRoads from "../src/free-roads.json";
import { buildHighwayIndex, isOnHighway, type TrackPoint } from "../src/net780-analysis";
import type { PointLimit } from "../src/net780-limits";
import { type JudgedRoads, judgeTrack, markWays, onRoads } from "../src/net780-remember";

/** 緯度 34 の東西の線。経度 0.01 度 = 約 920m、緯度 0.001 度 = 約 111m */
const road: TrackPoint[] = [[0, 34, 131, 60], [60, 34, 131.01, 70], [120, 34, 131.02, 70]];
const NONE: JudgedRoads = { free: buildHighwayIndex({ year: 2026, lines: [] }), falsePositive: [], remember: [] };
const other = [{ operationNo: "2", points: road }];
const judge = (limits: PointLimit[], roads: Partial<JudgedRoads> = {}, points = road) => judgeTrack(points, limits, { ...NONE, ...roads }, "1").judge;
const all = (l: PointLimit) => road.map(() => l);

describe("onRoads", () => {
  it("線から 100m 以内なら同じ道。点と点の間でもよく、端より先は違う", () => {
    expect(onRoads([0, 34.0008, 131.005, 70], [road])).toBe(true); // 約 89m
    expect(onRoads([0, 34.001, 131.005, 70], [road])).toBe(false); // 約 111m
    expect(onRoads([0, 34, 131.03, 70], [road])).toBe(false);
    expect(onRoads([0, 34, 131, 70], [])).toBe(false);
  });
  it("GPS が長く途切れた 2 点の間は道とみなさない (点の周りだけ)", () => {
    const gap: TrackPoint[] = [[0, 34, 131, 70], [151, 34, 131.02, 70]];
    expect(onRoads([0, 34, 131.01, 70], [gap])).toBe(false);
    expect(onRoads([0, 34, 131.02, 70], [gap])).toBe(true);
  });
});

describe("judgeTrack", () => {
  it("制限 70 以上なら数えない。60 以下と、書いていない道 (法定 60) はアウト", () => {
    expect(judge(all([70, "A", 1]))).toBe("ok");
    expect(judge(all([60, "A", 1]))).toBe("out");
    expect(judge(all([0, "A", 0]))).toBe("out");
    expect(judge(all([0, "A", 3]))).toBe("out");
  });
  it("近くに幹線が無い所は、記憶した線の上ならアウト、でなければ分からない", () => {
    expect(judge(all(null))).toBe("unknown");
    expect(judge([])).toBe("unknown");
    expect(judge(all(null), { remember: other })).toBe("out");
  });
  it("書いていない道は、人が押してよいと決めた道なら数えない", () => {
    expect(judge(all([0, "A", 0]), { remember: other, falsePositive: other })).toBe("ok");
    expect(judge(all([0, "A", 0]), { free: buildHighwayIndex({ year: 2026, lines: [[13100000, 3400000, 2000, 0]] }) })).toBe("ok");
    expect(judge(all(null), { falsePositive: other })).toBe("ok");
  });
  it("道路データに取り込んだ決定は、まだ取り込んでいない別の印より先", () => {
    expect(judge(all([0, "A", 4]), { falsePositive: other })).toBe("out");
    expect(judge(all([0, "A", 5]), { remember: other })).toBe("ok");
  });
  it("書いてある制限は人の印より強く、自分の運行の印は使わない", () => {
    expect(judge(all([60, "A", 1]), { falsePositive: other })).toBe("out");
    expect(judge(all([80, "A", 1]), { remember: other })).toBe("ok");
    expect(judge(all([0, "A", 0]), { falsePositive: [{ operationNo: "1", points: road }] })).toBe("out");
  });
  it("65km/h 以下の点は見ない。押してよい道を降りた直後の点も数えない", () => {
    expect(judge([[60, "A", 1], [70, "B", 1], [70, "B", 1]])).toBe("ok");
    expect(judge([[70, "B", 1], [60, "A", 1], [70, "B", 1]])).toBe("ok");
    expect(judge([[70, "B", 1], [60, "A", 1], [60, "A", 1]])).toBe("out");
  });
  it("1 点でもアウトならアウト。制限の書いていない道の点を返す (決めた道は含めない)", () => {
    expect(judge([null, null, [60, "B", 1]])).toBe("out");
    expect(judgeTrack(road, [null, [0, "A", 0], [0, "A", 3]], NONE, "1")).toEqual({ judge: "out", unspecifiedAt: [1, 2] });
    expect(judgeTrack(road, [null, [0, "A", 4], null], NONE, "1")).toEqual({ judge: "out", unspecifiedAt: [] });
  });
});

it("markWays は候補だけに足し、線か制限速度がまだ無ければ足さない", () => {
  const start = "2026-01-05 09:00:00";
  const ways = [
    { button: "専用", start, verdict: "candidate" as const },
    { button: "高速", start, verdict: "candidate" as const },
    { button: "専用", start, verdict: "ok" as const },
  ];
  const tracks = [{ button: "専用", start, points: road }];
  expect(markWays(ways, tracks, [[null, [0, "A", 0], [0, "", 0]]], { ...NONE, falsePositive: other }, "1")).toEqual([
    { ...ways[0], judge: "ok", data_judge: "out", unspecified_roads: ["A"] }, ways[1], ways[2],
  ]);
  expect(markWays(ways, tracks, null, NONE, "1")).toEqual(ways);
});

it.each([
  ["八木山バイパス", 33.60673, 130.58308, true],
  ["八木山バイパス 穂波東IC", 33.62258, 130.66863, true],
  ["鳥栖筑紫野道路 柚比IC (60km/h の一般道なので足さない)", 33.4055458, 130.5133595, false],
])("人が決めて足した道 (scripts/highways/extra-roads.json): %s", (_name, lat, lon, want) => {
  expect(isOnHighway(buildHighwayIndex(freeRoads), lat, lon)).toBe(want);
});
