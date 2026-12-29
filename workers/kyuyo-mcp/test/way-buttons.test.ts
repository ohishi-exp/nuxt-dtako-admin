import { describe, expect, it, vi } from "vitest";
import { decideWayButtonRoadTool, getWayButtonEditsTool, getWayButtonRoadsTool, getWayButtonsTool, setWayButtonMarkTool } from "../src/mcp/tools";
import type { Env } from "../src/env";

const NO = "2601050500000000000101";
const way = (start: string, over: object = {}) => ({
  button: "専用",
  start: `2026-01-05 ${start}`,
  end: "2026-01-05 12:00:00",
  verdict: "candidate",
  start_kmh: 60,
  max_kmh: 72,
  off_route_over_secs: 30,
  lat: 33.6,
  lon: 130.4,
  ...over,
});
const review = (start: string, status: string, note = "") => ({ operation_no: NO, button: "専用", start: `2026-01-05 ${start}`, status, note });

function setup(body: unknown) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body));
  const env = { SCRAPER_RELAY: { fetch }, INTERNAL_SHARED_SECRET: "s" } as unknown as Env;
  const sent = () => {
    const [url, init] = fetch.mock.calls[0];
    return [url.replace("https://relay.internal", ""), JSON.parse(init.body as string)];
  };
  return { env, sent };
}

describe("get_way_buttons", () => {
  const body = {
    operations: [
      {
        operation_no: NO,
        driver_cds: ["11"],
        ways: [
          way("09:00:00"),
          way("10:00:00"),
          way("11:00:00", { lat: 43, lon: 141.3 }),
          way("11:10:00", { lat: 43, lon: 141.3 }),
          way("11:20:00", { verdict: "ok" }),
        ],
      },
      { operation_no: "2601050500000000000202", driver_cds: ["12"], ways: null },
    ],
    reviews: [review("10:00:00", "remember", "国道"), review("11:10:00", "confirmed")],
  };

  it("候補だけを印つきで返す。人の印が先で、印の無い北海道は「無視」", async () => {
    const { env, sent } = setup(body);
    const res = await getWayButtonsTool.execute(env, { month: "2026-01" });
    expect(sent()).toEqual(["/kintai-relay/net780-ways", { month: "2026-01" }]);
    expect(res.counts).toEqual({ open: 1, confirmed: 1, false_positive: 0, remember: 1, ignore: 1 });
    expect(res.pending_operations).toBe(1);
    expect(res.candidates.map((c) => c.mark)).toEqual(["open", "remember", "ignore", "confirmed"]);
    expect(res.candidates[1]).toEqual({
      operation_no: NO, driver_cds: ["11"], button: "専用", start: "2026-01-05 10:00:00", end: "2026-01-05 12:00:00",
      start_kmh: 60, max_kmh: 72, over_secs: 30, lat: 33.6, lon: 130.4, mark: "remember", marked_by_human: true, note: "国道", roads_to_decide: [],
    });
  });

  it("人の印が無ければ制限速度の判定で決まる。人の印が先、北海道はその次", async () => {
    const { env } = setup({
      operations: [{
        operation_no: NO,
        driver_cds: ["11"],
        ways: [
          way("09:00:00", { judge: "out", unspecified_roads: [] }),
          way("10:00:00", { judge: "out" }),
          way("11:00:00", { judge: "out", lat: 43, lon: 141.3 }),
          way("11:10:00", { judge: "ok" }),
          way("11:20:00", { judge: "unknown", unspecified_roads: [] }),
        ],
      }],
      reviews: [review("10:00:00", "remember")],
    });
    const { candidates, outs } = await getWayButtonsTool.execute(env, { month: "2026-01" });
    expect(candidates.map((c) => [c.mark, c.marked_by_human])).toEqual([
      ["confirmed", false], ["remember", true], ["ignore", false], ["false_positive", false], ["open", false],
    ]);
    expect(outs).toBe(2);
  });

  it("乗務員CD が 0 の運行は「無視」でアウトに数えない。人の印があればそちらが先", async () => {
    const out = { judge: "out" };
    const { env } = setup({
      operations: [
        { operation_no: NO, driver_cds: ["0"], ways: [way("09:00:00", out), way("10:00:00", out)] },
        { operation_no: "2601050500000000000202", driver_cds: ["0", "11"], ways: [way("09:00:00", out)] },
      ],
      reviews: [review("10:00:00", "confirmed")],
    });
    const { candidates, outs } = await getWayButtonsTool.execute(env, { month: "2026-01" });
    expect(candidates.map((c) => c.mark)).toEqual(["ignore", "confirmed", "confirmed"]);
    expect(outs).toBe(2);
  });

  it("「誤検知」の候補だけ、例外かを確かめる道を返す", async () => {
    const unknown = { judge: "out", data_judge: "out", unspecified_roads: ["国道7号"] };
    const { env } = setup({
      operations: [{ operation_no: NO, driver_cds: ["11"], ways: [way("09:00:00", unknown), way("10:00:00", unknown), way("11:00:00", unknown), way("11:10:00")] }],
      reviews: [review("09:00:00", "remember"), review("10:00:00", "false_positive"), review("11:10:00", "false_positive")], // 最後はまだ制限速度を引いていない
    });
    const { candidates } = await getWayButtonsTool.execute(env, { month: "2026-01" });
    expect(candidates.map((c) => c.roads_to_decide)).toEqual([[], ["国道7号"], [], []]);
    expect(candidates[0]).not.toHaveProperty("data_judge");
  });

  it("区分で絞っても counts は全体のまま。mark は relay へ送らない", async () => {
    const { env, sent } = setup(body);
    const res = await getWayButtonsTool.execute(env, { month: "2026-01", mark: "open", comp_id: "1" });
    expect(sent()[1]).toEqual({ month: "2026-01", comp_id: "1" });
    expect(res.candidates.map((c) => c.start)).toEqual(["2026-01-05 09:00:00"]);
    expect(res.counts.remember).toBe(1);
  });
});

describe("get_way_button_edits / set_way_button_mark", () => {
  it("引数をそのまま relay へ渡す", async () => {
    const edits = setup({ operation_no: NO, edits: [] });
    expect(await getWayButtonEditsTool.execute(edits.env, { operation_no: NO })).toEqual({ operation_no: NO, edits: [] });
    expect(edits.sent()).toEqual(["/kintai-relay/net780-ways/edits", { operation_no: NO }]);

    const roads = setup({ version: null, roads: [] });
    expect(await getWayButtonRoadsTool.execute(roads.env, { road: "国道7号" })).toEqual({ version: null, roads: [] });
    expect(roads.sent()).toEqual(["/kintai-relay/net780-ways/roads", { road: "国道7号" }]);

    const decide = setup({ road: null });
    const decision = { road: "国道7号", status: "out" as const, marks: [{ operation_no: NO, button: "専用" as const, start: "2026-01-05 09:00:00" }] };
    expect(await decideWayButtonRoadTool.execute(decide.env, decision)).toEqual({ road: null });
    expect(decide.sent()).toEqual(["/kintai-relay/net780-ways/decide", decision]);
    expect(decideWayButtonRoadTool.inputSchema.safeParse({ ...decision, marks: [] }).success).toBe(false);

    const mark = setup({ review: null });
    const args = { operation_no: NO, button: "専用" as const, start: "2026-01-05 09:00:00", status: null, note: "" };
    expect(await setWayButtonMarkTool.execute(mark.env, args)).toEqual({ review: null });
    expect(mark.sent()).toEqual(["/kintai-relay/net780-ways/review", args]);
  });

  it("印は書き込み権限が要り、メモは省略できない (黙って消さないため)", () => {
    expect(setWayButtonMarkTool.requiresScope).toBe("mcp.write");
    const args = { operation_no: NO, button: "専用", start: "2026-01-05 09:00:00", status: "confirmed" };
    expect(setWayButtonMarkTool.inputSchema.safeParse(args).success).toBe(false);
    expect(setWayButtonMarkTool.inputSchema.safeParse({ ...args, note: "" }).success).toBe(true);
    expect(setWayButtonMarkTool.inputSchema.safeParse({ ...args, note: "", status: "open" }).success).toBe(false);
  });
});
