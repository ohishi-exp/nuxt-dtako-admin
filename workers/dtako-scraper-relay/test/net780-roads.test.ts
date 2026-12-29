import { describe, expect, it } from "vitest";
import type { TrackPoint } from "../src/net780-analysis";
import type { LimitRoad, PointLimit } from "../src/net780-limits";
import { decidedLines, type MarkedTrack, parseRoadDecision, type RoadDecision, roadsToDecide } from "../src/net780-roads";

const points: TrackPoint[] = [[0, 34, 131, 60], [60, 34, 131.01, 70], [120, 34, 131.02, 70]];
const track = (no: string, limits: PointLimit[], over: Partial<MarkedTrack> = {}): MarkedTrack => ({
  operation_no: no, button: "専用", start: "2026-01-05 09:00:00", status: "false_positive", note: "", driver_cds: ["11"], points, limits, ...over,
});
const key = (no: string) => ({ operation_no: no, button: "専用", start: "2026-01-05 09:00:00" });
const decision = (road: string, status: "out" | "ok", nos: string[]): RoadDecision => ({ road, status, marks: nos.map(key), decided_by: null, decided_at: "t" });

describe("roadsToDecide", () => {
  it("制限の書いていない道だけを、印の多い順に、超えた点つきでまとめる", () => {
    const roads = roadsToDecide(
      [track("1", [null, [0, "A", 0], [0, "B", 0]]), track("2", [null, [0, "B", 0], [60, "C", 1]]), track("3", [null, null, [0, "", 0]])],
      [],
    );
    expect(roads.map((r) => [r.road, r.marks.map((m) => [m.operation_no, m.over_at])])).toEqual([["B", [["1", [2]], ["2", [1]]]], ["A", [["1", [1]]]]]);
    expect(roads[0].marks[0]).not.toHaveProperty("limits");
    expect(roadsToDecide([track("1", [null, [0, "い", 0], [0, "あ", 0]])], []).map((r) => r.road)).toEqual(["あ", "い"]);
  });
  it("「記憶済み」の印しか無い道は出さない。「誤検知」もある道には並べて出す", () => {
    const remember = (no: string, name: string) => track(no, [null, [0, name, 0], null], { status: "remember" });
    const roads = roadsToDecide([remember("1", "A"), remember("2", "B"), track("3", [null, [0, "B", 0], null])], []);
    expect(roads.map((r) => [r.road, r.marks.map((m) => m.status)])).toEqual([["B", ["remember", "false_positive"]]]);
    expect(roadsToDecide([remember("1", "A")], [decision("A", "out", ["1"])])).toHaveLength(1); // 決めた道は残す
  });
  it("取り込み済みの道も、決め直せるように残す", () => {
    const [road] = roadsToDecide([track("1", [null, [0, "B", 4], [0, "B", 5]]), track("2", [null, [0, "B", 4], [0, "B", 0]])], []);
    expect(road.marks.map((m) => [m.over_at, m.merged])).toEqual([[[1, 2], true], [[1, 2], false]]);
  });
  it("決定は、その道・その印についての最後のものを付ける", () => {
    const b: PointLimit[] = [null, [0, "B", 0], [0, "B", 0]];
    const [road] = roadsToDecide([track("1", b), track("2", b)], [decision("B", "out", ["1"]), decision("A", "out", ["2"]), decision("B", "ok", ["1"])]);
    expect(road.marks.map((m) => m.decision?.status ?? null)).toEqual(["ok", null]);
  });
});

describe("decidedLines", () => {
  // 東西の道を 4 つに切ったもの: 131.000-131.009 / -131.011 / -131.015 / 離れた 131.05
  const line = (from: number, to: number, kmh = 0): LimitRoad => [kmh, 0, "B", [from, 3400000, to - from, 0]];
  const shapes = [line(13100000, 13100900), line(13100900, 13101100), line(13101100, 13101500), line(13105000, 13105500)];
  it("超えた点のある区間と、続けてその道にいた 2 点の間の区間を採る", () => {
    expect(decidedLines(shapes, [[[0, 34, 131.005, 60], [60, 34, 131.01, 70]]])).toEqual([true, true, false, false]);
    expect(decidedLines(shapes, [[[0, 34, 131.01, 70], [60, 34, 131.014, 60]]])).toEqual([false, true, false, false]); // 後の点は超えていない
  });
  it("間が途切れた・前の点が別の道なら、超えた点の区間だけ", () => {
    expect(decidedLines(shapes, [[[0, 34, 131, 60], [151, 34, 131.01, 70]]])).toEqual([false, true, false, false]);
    expect(decidedLines(shapes, [[[0, 34.1, 131, 60], [60, 34, 131.01, 70]]])).toEqual([false, true, false, false]);
  });
  it("30m より離れた点は、その道にいたとみなさない", () => {
    expect(decidedLines(shapes, [[[0, 34.0002, 131.01, 70]]])).toEqual([false, true, false, false]); // 約 22m
    expect(decidedLines(shapes, [[[0, 34.0004, 131.01, 70]]])).toEqual([false, false, false, false]); // 約 44m
  });
  it("制限の書いてある区間は採らない", () => {
    expect(decidedLines([line(13100000, 13100900, 60), shapes[1]], [[[0, 34, 131.005, 70], [60, 34, 131.01, 70]]])).toEqual([false, true]);
    expect(decidedLines([], [points])).toEqual([]);
  });
});

describe("parseRoadDecision", () => {
  const ok = { road: "国道B", status: "out", marks: [{ ...key("1"), extra: 1 }] };
  it("決定と取り消し (null) を受け、印は要る項目だけ残す", () => {
    expect(parseRoadDecision(ok)).toEqual({ road: "国道B", status: "out", marks: [key("1")] });
    expect(parseRoadDecision({ ...ok, status: null })).toMatchObject({ status: null });
    expect(parseRoadDecision({ ...ok, status: "ok" })).toMatchObject({ status: "ok" });
  });
  it.each([
    [null, "road"],
    [{ ...ok, road: "" }, "road"],
    [{ ...ok, status: "remember" }, "status"],
    [{ ...ok, marks: [] }, "marks"],
    [{ ...ok, marks: "x" }, "marks"],
    [{ ...ok, marks: Array(201).fill(key("1")) }, "marks"],
    [{ ...ok, marks: [null] }, "operation_no"],
  ])("不正な本文は理由を返す %#", (body, word) => {
    expect(parseRoadDecision(body)).toEqual({ error: expect.stringContaining(word) });
  });
});
