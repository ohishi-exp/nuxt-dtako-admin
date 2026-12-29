import { describe, expect, it } from "vitest";
import { inHokkaido, noDriver, parseNet780Review, REVIEW_NOTE_MAX } from "../src/net780-review";

const ok = { operation_no: "2601050500000000000101", button: "高速", start: "2026-01-05 09:00:00", status: "confirmed" };

describe("parseNet780Review", () => {
  it.each(["confirmed", "false_positive", "remember", "ignore"])("印は 4 種類: %s", (status) => {
    expect(parseNet780Review({ ...ok, status })).toMatchObject({ status });
  });
  it("メモは省略でき、前後の空白を落とす。null は印を外す", () => {
    expect(parseNet780Review(ok)).toEqual({ operationNo: ok.operation_no, button: "高速", start: ok.start, status: "confirmed", note: "" });
    expect(parseNet780Review({ ...ok, button: "専用", status: null, note: " x " })).toMatchObject({ status: null, note: "x" });
  });
  it.each([
    [null, "operation_no"],
    [{ ...ok, operation_no: "1" }, "operation_no"],
    [{ ...ok, button: "積み" }, "button"],
    [{ ...ok, start: "2026/01/05" }, "start"],
    [{ ...ok, start: 1 }, "start"],
    [{ ...ok, status: undefined }, "status"],
    [{ ...ok, status: "x" }, "status"],
    [{ ...ok, note: 1 }, "メモ"],
    [{ ...ok, note: "a".repeat(REVIEW_NOTE_MAX + 1) }, "メモ"],
  ])("不正な本文は理由を返す %#", (body, word) => {
    expect(parseNet780Review(body)).toEqual({ error: expect.stringContaining(word) });
  });
});

describe("inHokkaido", () => {
  it.each([
    [43.06, 141.35, true], // 札幌
    [41.4, 140.1, true], // 松前
    [41.4, 141.2, false], // 下北半島
    [33.6, 130.4, false],
    [null, null, false],
    [43, null, false],
  ])("%s, %s → %s", (lat, lon, want) => {
    expect(inHokkaido({ lat, lon })).toBe(want);
  });
});

describe("noDriver", () => {
  it.each([
    [["0"], true],
    [["0", "0"], true],
    [["0", "11"], false], // 片方でも分かれば数える
    [["10"], false],
  ])("%j → %s", (cds, want) => {
    expect(noDriver(cds)).toBe(want);
  });
});
