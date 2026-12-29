import { describe, expect, it } from "vitest";
import { countByDay, net780WatchDays, pickWatchOperations } from "../src/net780-watch";

const DAY = "2026-01-03";
const row = (unko_no: unknown, return_at: unknown, driver_cd: unknown = 11) => ({ unko_no, driver_cd, departure_at: "2026-01-02 05:00:00", return_at });
const A = "2601020500000000000101";

describe("net780WatchDays", () => {
  it("今日・昨日と、回ごとにずれる 2〜5 日前の 1 日 (日本時間)", () => {
    const at = (iso: string) => net780WatchDays(new Date(iso));
    expect(at("2026-01-04T17:45:00Z")).toEqual(["2026-01-05", "2026-01-04", "2026-01-03"]); // 2:45
    expect(at("2026-01-04T23:45:00Z")).toEqual(["2026-01-05", "2026-01-04", "2026-01-02"]); // 8:45
    expect(at("2026-01-05T05:45:00Z")[2]).toBe("2026-01-01"); // 14:45
    expect(at("2026-01-05T11:45:00Z")[2]).toBe("2025-12-31"); // 20:45
  });
});

describe("pickWatchOperations", () => {
  it("その日に帰庫した運行。2 人乗務は 1 つにまとめる", () => {
    const items = [row(`${A}1`, `${DAY} 10:00:00`), row(`${A}2`, `${DAY} 10:00:00`, 12)];
    expect(pickWatchOperations({ items }, DAY)).toEqual([
      { operationNo: A, driverCds: ["11", "12"], startedAt: "2026-01-02 05:00:00", endedAt: `${DAY} 10:00:00` },
    ]);
  });
  it("別の日の帰庫・運行中 (帰庫なし)・形の崩れた行は落とす", () => {
    const items = [row(A, "2026-01-04 00:00:00"), row(A, null), row("123", `${DAY} 10:00:00`), row(1, `${DAY} 10:00:00`), { ...row(A, `${DAY} 10:00:00`), departure_at: null }];
    expect(pickWatchOperations({ items }, DAY)).toEqual([]);
  });
  it("items が無い応答は 0 件と読まずに失敗", () => {
    expect(() => pickWatchOperations(null, DAY)).toThrow("items がありません");
  });
});

describe("countByDay", () => {
  it("帰庫の日ごとに数える", () => {
    expect(countByDay([{ ended_at: "2026-01-04 10:00:00" }, { ended_at: "2026-01-04 01:00:00" }, { ended_at: "2026-01-03 10:00:00" }])).toEqual({ "2026-01-04": 2, "2026-01-03": 1 });
  });
});
