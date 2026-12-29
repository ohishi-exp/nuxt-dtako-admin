import { describe, expect, it } from "vitest";
import {
  analyzeNet780,
  buildHighwayIndex,
  isOnHighway,
  net780FilesFromZip,
  parseEvd,
  parseGpd,
  type WayUse,
} from "../src/net780-analysis";
import highways from "../src/highways.json";
import { wallSeconds } from "../src/net780-spd";

// 緯度 35 度を東西に走る 1 本 (途中に長さ 0 の線分を挟む)
const INDEX = buildHighwayIndex({ year: 2025, lines: [[13900000, 3500000, 5000, 0, 0, 0, 5000, 0]] });
const ON = 35;
const OFF = 35.01; // 約 1.1km 北

const T0 = wallSeconds("2026-01-05 09:00:00");
const u16 = (n: number) => [n & 255, (n >> 8) & 255];
const u32 = (n: number) => [...u16(n % 65536), ...u16(Math.floor(n / 65536))];
/** 見出し。24〜29 / 30〜35 が出庫・帰庫の BCD */
const header = () => {
  const h = new Array<number>(256).fill(0);
  h.splice(24, 12, 0x26, 0x01, 0x05, 9, 0, 0, 0x26, 0x01, 0x05, 0x12, 0, 0);
  return h;
};
const evd = (...ev: Array<[sec: number, code: number, body?: number[]]>) =>
  new Uint8Array([...header(), ...ev.flatMap(([s, c, b = []]) => [...u32(T0 + s), 0, 0, c, 0, b.length, ...b])]);
const ddmm = (deg: number) => Math.round((Math.floor(deg) + ((deg % 1) * 60) / 100) * 1e6);
const gpd = (points: Array<[sec: number, lat: number, lon: number]>, tail: number[] = [0, 0]) =>
  new Uint8Array([...header(), ...points.flatMap(([s, la, lo]) => [255, 255, ...u32(T0 + s), ...u32(ddmm(la)), ...u32(ddmm(lo)), ...tail])]);
/** from 秒から secs 秒を一定の速度で (0.5 秒ごと) */
const spd = (...runs: Array<[from: number, secs: number, kmh: number]>) =>
  new Uint8Array([...header(), ...runs.flatMap(([s, n, v]) => [255, 255, ...u32(T0 + s), ...u16(v * 10), 0, ...new Array<number>(n * 2).fill(0x7f)])]);
const track = (from: number, to: number, lat: number) =>
  Array.from({ length: Math.floor((to - from) / 60) + 1 }, (_, i): [number, number, number] => [from + i * 60, lat, 139.01 + i * 0.001]);

const one = (files: { spd: Uint8Array; gpd: Uint8Array; evd: Uint8Array }): WayUse => analyzeNet780(files, INDEX).ways[0];

const REAL = buildHighwayIndex(highways);

describe("isOnHighway", () => {
  it("50m 以内だけを路線上とし、端より先は端点までの距離で見る", () => {
    expect(isOnHighway(INDEX, 35.0004, 139.05)).toBe(true); // 約 45m
    expect(isOnHighway(INDEX, 35.0005, 139.05)).toBe(false); // 約 56m
    expect(isOnHighway(INDEX, 35, 139.1004)).toBe(true);
    expect(isOnHighway(INDEX, 35, 139.102)).toBe(false);
    expect(isOnHighway(INDEX, 43, 141)).toBe(false);
  });
  it("同梱の道路データに、国のデータに無い専用道 (有明海沿岸道路・島原道路) も載っている", () => {
    expect(isOnHighway(REAL, 33.201, 130.2144)).toBe(true);
    expect(isOnHighway(REAL, 32.8389, 130.0102)).toBe(true);
    expect(isOnHighway(REAL, 34, 139)).toBe(false);
  });
  it.each([
    ["八木山バイパス", 33.60673, 130.58308, true],
    ["鳥栖筑紫野道路 柚比IC", 33.4055458, 130.5133595, true],
    ["鳥栖筑紫野道路 国泰寺IC", 33.3924614, 130.5027073, true],
    ["国泰寺IC より南の県道", 33.37, 130.5005, false],
    ["八王子バイパス 相原IC", 35.6115131, 139.3404541, true],
    ["八王子バイパスの信号のある区間", 35.6662, 139.3664, false],
    ["新新バイパス 東港IC", 37.9578384, 139.2302028, true],
    ["新新バイパス 聖籠IC", 37.963129, 139.276369, true],
  ])("人が決めて足した道 (scripts/highways/extra-roads.json): %s", (_name, lat, lon, want) => {
    expect(isOnHighway(REAL, lat, lon)).toBe(want);
  });
});

describe("生データの読み取り", () => {
  it(".evd は本体の長さぶん進み、途中で切れた末尾を捨てる", () => {
    const u = evd([0, 0xc1, [1, 2, 3]], [5, 0x17, [0]]);
    expect(parseEvd(u)).toEqual([{ ts: T0, code: 0xc1 }, { ts: T0 + 5, code: 0x17 }]);
    expect(parseEvd(u.subarray(0, u.length - 5))).toHaveLength(1);
  });
  it(".gpd は区切りで切る (後ろに余分が続く行・測位なし・途中で切れた末尾)", () => {
    const u = gpd([[0, 32.891585, 129.979981], [60, 0, 0], [120, 35, 139.5]], [0, 2, 9, 9, 9, 9]);
    const points = parseGpd(u);
    expect(points.map((p) => p.ts - T0)).toEqual([0, 120]);
    expect(points[0].lat).toBeCloseTo(32.891585, 5);
    expect(points[0].lon).toBeCloseTo(129.979981, 5);
    expect(parseGpd(u.subarray(0, u.length - 10))).toHaveLength(1);
  });
});

describe("analyzeNet780", () => {
  it("路線外で押して 65km/h を 5 秒以上超えたら確認候補", () => {
    const w = one({ evd: evd([100, 0x17, [0]], [220, 0x27, [0]]), gpd: gpd(track(100, 220, OFF)), spd: spd([90, 20, 62], [150, 5, 80], [230, 60, 90]) });
    expect(w).toMatchObject({
      button: "専用",
      start: "2026-01-05 09:01:40",
      end: "2026-01-05 09:03:40",
      verdict: "candidate",
      start_kmh: 62,
      max_kmh: 80,
      off_route_over_secs: 5,
    });
    expect(w.lat).toBeCloseTo(OFF, 5);
  });

  it("候補の線だけを、点ごとに前の点からの最高速度をつけて残す", () => {
    const { tracks } = analyzeNet780(
      {
        evd: evd([100, 0x17], [220, 0x27], [300, 0x16], [420, 0x26]),
        gpd: gpd([...track(40, 220, OFF), ...track(300, 420, ON)]),
        spd: spd([90, 20, 62], [170, 10, 80], [300, 60, 90]),
      },
      INDEX,
    );
    expect(tracks).toEqual([
      { button: "専用", start: "2026-01-05 09:01:40", points: [[0, OFF, 139.011, 62], [60, OFF, 139.012, 62], [120, OFF, 139.013, 80]] },
    ]);
  });

  it("5 秒に満たない超過と、ちょうど 65km/h は候補にしない", () => {
    const files = { evd: evd([100, 0x17], [220, 0x27]), gpd: gpd(track(100, 220, OFF)) };
    expect(one({ ...files, spd: spd([110, 4, 70]) })).toMatchObject({ verdict: "record", off_route_over_secs: 4 });
    expect(one({ ...files, spd: spd([110, 60, 65]) })).toMatchObject({ verdict: "record", off_route_over_secs: 0 });
  });

  it("路線上なら速くても対象にしない", () => {
    const w = one({ evd: evd([100, 0x16], [700, 0x26]), gpd: gpd(track(100, 700, ON)), spd: spd([100, 600, 85]) });
    expect(w).toMatchObject({ button: "高速", verdict: "ok", max_kmh: 85, off_route_over_secs: 0 });
  });

  it.each([[240, "ok"], [3000, "partial"]])("一度でも路線に乗っていれば候補にしない (降りた後 %i 秒は %s)", (tail, verdict) => {
    const left = 1300;
    const w = one({
      evd: evd([100, 0x16], [left + tail, 0x26]),
      gpd: gpd([...track(100, left - 60, ON), ...track(left, left + tail, OFF)]),
      spd: spd([100, left + tail - 100, 80]),
    });
    expect(w.verdict).toBe(verdict);
  });

  it("GPS が無い区間は位置不明", () => {
    const w = one({ evd: evd([100, 0x17], [220, 0x27]), gpd: gpd([]), spd: spd([150, 20, 80]) });
    expect(w).toMatchObject({ verdict: "unknown", start_kmh: null, max_kmh: 80, off_route_over_secs: 0, lat: null, lon: null });
  });

  it("元の時刻: ボタンと運転を開始順に。押し直しは最初から、対の無い OFF は無視、切り忘れは最後まで", () => {
    const { origin, ways } = analyzeNet780(
      {
        evd: evd([0, 0x27], [10, 0xa4, [5, 0]], [20, 0x11], [30, 0x11], [40, 0xa5, [5, 0]], [50, 0x21], [60, 0x16], [70, 0x17], [80, 0x27], [90, 0xa1]),
        gpd: gpd([]),
        spd: spd(),
      },
      INDEX,
    );
    expect(origin.map(([n, s, e]) => [n, s.slice(17), e.slice(14)])).toEqual([
      ["運転", "10", "00:40"],
      ["積み", "20", "00:50"],
      ["高速", "00", "01:30"],
      ["専用", "10", "01:20"],
    ]);
    expect(ways.map((w) => w.button)).toEqual(["高速", "専用"]);
  });

  it("イベントが 1 件も無ければ空、値の無い速度のサンプルは数えない", () => {
    expect(analyzeNet780({ evd: evd(), gpd: gpd([]), spd: spd() }, INDEX)).toEqual({ ways: [], origin: [], tracks: [] });
    const s = new Uint8Array([...spd([100, 2, 70]), 0xff, 0x7f]);
    expect(one({ evd: evd([100, 0x17], [220, 0x27]), gpd: gpd(track(100, 220, OFF)), spd: s }).off_route_over_secs).toBe(2.5);
  });
});

describe("net780FilesFromZip", () => {
  /** 無圧縮の zip */
  const zip = (names: string[]) => {
    const local: number[] = [];
    const central: number[] = [];
    names.forEach((name, i) => {
      const n = [...new TextEncoder().encode(name)];
      const at = local.length;
      local.push(...u32(0x04034b50), ...new Array<number>(14).fill(0), ...u32(1), ...u32(1), ...u16(n.length), 0, 0, ...n, i);
      central.push(...u32(0x02014b50), ...new Array<number>(16).fill(0), ...u32(1), ...u32(1), ...u16(n.length), ...new Array<number>(12).fill(0), ...u32(at), ...n);
    });
    const end = [...u32(0x06054b50), 0, 0, 0, 0, ...u16(names.length), ...u16(names.length), ...u32(central.length), ...u32(local.length), 0, 0];
    return new Uint8Array([...local, ...central, ...end]).buffer;
  };
  it("拡張子で 3 ファイルを取り出し、欠けていれば失敗", async () => {
    const got = await net780FilesFromZip(zip(["1/a.cfg", "1/a.EVD", "1/a.gpd", "1/a.spd"]));
    expect([got.evd[0], got.gpd[0], got.spd[0]]).toEqual([1, 2, 3]);
    await expect(net780FilesFromZip(zip(["1/a.spd"]))).rejects.toThrow(".gpd がありません");
  });
});
