import { describe, expect, it } from "vitest";
import { net780Edits, pickOperationEvents } from "../src/net780-edits";

const OP = "2601050500000000000101";
const t = (hm: string) => `2026-01-05 ${hm}`;
const span = (name: string, s: string, e: string): [string, string, string] => [name, t(s), t(e)];

describe("pickOperationEvents", () => {
  it("その運行の、その日に始まったデジタコの行だけを選ぶ", () => {
    const row = { source: "dtako_events", unko_no: `${OP}1`, state: "積み", datetime: t("09:00:00"), end_datetime: t("09:10:00") };
    expect(
      pickOperationEvents(
        { events: [row, { ...row, source: "timecard" }, { ...row, unko_no: null }, { ...row, datetime: "2026-01-04 23:00:00" }, { ...row, end_datetime: null }] },
        OP,
        "2026-01-05",
      ),
    ).toEqual([span("積み", "09:00:00", "09:10:00")]);
    expect(() => pickOperationEvents(null, OP, "2026-01-05")).toThrow("events がありません");
  });
});

describe("net780Edits", () => {
  const origin = [span("専用", "09:00:00", "09:30:00"), span("運転", "09:05:00", "10:00:00"), span("積み", "11:00:00", "11:20:00")];

  it("同じなら (2 秒までの丸めも) 差なし。ボタンの無い行は見ない", () => {
    expect(
      net780Edits(origin, [span("専用道", "09:00:02", "09:29:58"), span("一般道空車", "09:30:00", "10:00:00"), span("積み", "11:00:00", "11:20:00"), span("休憩", "10:00:00", "11:00:00")]),
    ).toEqual([]);
  });

  it("時刻の変更・種類の変更・追加・削除を、時刻順に出す", () => {
    const more = [...origin, span("降し", "12:00:00", "12:10:00")];
    expect(net780Edits(more, [span("高速道", "09:00:00", "09:30:00"), span("積み", "11:00:00", "11:40:03"), span("積み", "13:00:00", "13:10:00")])).toEqual([
      { kind: "changed", origin: origin[0], now: span("高速", "09:00:00", "09:30:00") },
      { kind: "changed", origin: origin[2], now: span("積み", "11:00:00", "11:40:03") },
      { kind: "removed", origin: more[3], now: null },
      { kind: "added", origin: null, now: span("積み", "13:00:00", "13:10:00") },
    ]);
  });

  it("休憩・休息なのに動いていれば、動いた秒数を出す (丸めの 2 秒は除く)", () => {
    const same = [span("専用道", "09:00:00", "09:30:00"), span("積み", "11:00:00", "11:20:00")];
    expect(net780Edits(origin, [...same, span("休憩", "09:50:00", "10:30:00"), span("休息", "09:59:58", "10:40:00")])).toEqual([
      { kind: "moving", origin: null, now: span("休憩", "09:50:00", "10:30:00"), moving_secs: 600 },
    ]);
  });
});
