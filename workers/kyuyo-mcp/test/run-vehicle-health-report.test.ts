import { describe, it, expect, vi } from "vitest";
import { runVehicleHealthReportTool } from "../src/mcp/tools";
import type { Env } from "../src/env";

/**
 * `run_vehicle_health_report` — 週 1 の車両点検メール (通信 2 か月以上なし かつ 車検切れ) と
 * 同じ一覧を今すぐ組む。`send: true` で今すぐ送る。
 *
 * ★ **write tool** — send: true で外へメールを送る。
 */

const SECRET = "internal-shared-secret";
const COMP_ID = "00000001";

function env(payload: unknown) {
  return {
    SCRAPER_RELAY: { fetch: vi.fn(async () => new Response(JSON.stringify(payload))) },
    INTERNAL_SHARED_SECRET: SECRET,
  } as unknown as Env;
}

const relayOf = (e: Env) => e.SCRAPER_RELAY as unknown as { fetch: ReturnType<typeof vi.fn> };

function sentBody(e: Env): unknown {
  return JSON.parse((relayOf(e).fetch.mock.calls[0]![1] as RequestInit).body as string);
}

describe("run_vehicle_health_report", () => {
  it("**write tool として scope を要求する**", () => {
    expect(runVehicleHealthReportTool.requiresScope).toBe("mcp.write");
  });

  it("引数: comp_id (8 桁) と send は任意、未知の引数は弾く", () => {
    const s = runVehicleHealthReportTool.inputSchema;
    expect(s.safeParse({}).success).toBe(true);
    expect(s.safeParse({ comp_id: COMP_ID, send: true }).success).toBe(true);
    expect(s.safeParse({ comp_id: "1234567" }).success).toBe(false);
    expect(s.safeParse({ send: "1" }).success).toBe(false);
    expect(s.safeParse({ extra: 1 }).success).toBe(false);
  });

  it("★ 説明文が「既定は送らない」「届いたかではない」を名指しする", () => {
    expect(runVehicleHealthReportTool.description).toMatch(/既定は一覧を返すだけで送らない/);
    expect(runVehicleHealthReportTool.description).toMatch(/届いたかではない/);
  });

  it("既定は send:false で relay の /kintai-relay/vehicle-health-report を叩き、detail の JSON を report に開く", async () => {
    const report = { ok: true, comp_id: COMP_ID, mail_attempted: false, rows: [], unjudged: [] };
    const e = env({
      results: [{ kind: "vehicle-health", target: COMP_ID, ok: true, detail: `HTTP 200: ${JSON.stringify(report)}` }],
    });
    expect(await runVehicleHealthReportTool.execute(e, {})).toEqual({
      results: [{ kind: "vehicle-health", target: COMP_ID, ok: true, detail: undefined, report }],
    });
    const call = relayOf(e).fetch.mock.calls[0]!;
    expect(call[0]).toBe("https://relay.internal/kintai-relay/vehicle-health-report");
    expect(((call[1] as RequestInit).headers as Record<string, string>)["X-Alc-Proxy-Secret"]).toBe(SECRET);
    expect(sentBody(e)).toEqual({ send: false });
  });

  it("send:true と comp_id をそのまま運ぶ", async () => {
    const e = env({ results: [] });
    await runVehicleHealthReportTool.execute(e, { comp_id: COMP_ID, send: true });
    expect(sentBody(e)).toEqual({ comp_id: COMP_ID, send: true });
  });

  it("detail が読めない行 (形が違う・JSON でない・文字列でない) はそのまま返す", async () => {
    const rows = [
      { kind: "vehicle-health", target: "*", ok: true, detail: "VEHICLE_STATE_TARGETS 未設定のため skip" },
      { kind: "vehicle-health", target: COMP_ID, ok: false, detail: "HTTP 502: not json" },
      { kind: "vehicle-health", target: COMP_ID, ok: false },
    ];
    expect(await runVehicleHealthReportTool.execute(env({ results: rows }), {})).toEqual({ results: rows });
  });

  it("results の無い応答 (relay の error 本文) はそのまま返す", async () => {
    expect(await runVehicleHealthReportTool.execute(env({ error: "x" }), {})).toEqual({ error: "x" });
  });
});
