import { describe, it, expect, vi } from "vitest";
import { runLicenseExpiryMailTool } from "../src/mcp/tools";
import type { Env } from "../src/env";

/**
 * `run_license_expiry_mail` — 免許証の有効期限 (期限切れ・1 か月以内) の一覧。毎朝 7:00 のメールと同じ中身。
 * `send: true` で同期を 1 回走らせて今すぐ送る。
 *
 * ★ **write tool** — send: true で外へメールを送る。
 */

const SECRET = "internal-shared-secret";
const COMP_ID = "00000001";

function env(payload: unknown, status = 200) {
  return {
    SCRAPER_RELAY: { fetch: vi.fn(async () => new Response(JSON.stringify(payload), { status })) },
    INTERNAL_SHARED_SECRET: SECRET,
  } as unknown as Env;
}

const relayOf = (e: Env) => e.SCRAPER_RELAY as unknown as { fetch: ReturnType<typeof vi.fn> };

function sentBody(e: Env): unknown {
  return JSON.parse((relayOf(e).fetch.mock.calls[0]![1] as RequestInit).body as string);
}

describe("run_license_expiry_mail", () => {
  it("**write tool として scope を要求する**", () => {
    expect(runLicenseExpiryMailTool.requiresScope).toBe("mcp.write");
  });

  it("引数: comp_id (8 桁) は必須、send は任意、未知の引数は弾く", () => {
    const s = runLicenseExpiryMailTool.inputSchema;
    expect(s.safeParse({ comp_id: COMP_ID }).success).toBe(true);
    expect(s.safeParse({ comp_id: COMP_ID, send: true }).success).toBe(true);
    expect(s.safeParse({}).success).toBe(false);
    expect(s.safeParse({ comp_id: "1234567" }).success).toBe(false);
    expect(s.safeParse({ comp_id: COMP_ID, send: "1" }).success).toBe(false);
    expect(s.safeParse({ comp_id: COMP_ID, extra: 1 }).success).toBe(false);
  });

  it("★ 説明文が「既定は送らない」「届いたかではない」を名指しする", () => {
    expect(runLicenseExpiryMailTool.description).toMatch(/既定は.*一覧を返すだけで送らない/);
    expect(runLicenseExpiryMailTool.description).toMatch(/届いたかではない/);
  });

  it("既定は send:false で relay の /kintai-relay/license-expiry を叩き、応答をそのまま返す", async () => {
    const payload = { ok: true, comp_id: COMP_ID, mail_attempted: false, license_expiry: null };
    const e = env(payload);
    expect(await runLicenseExpiryMailTool.execute(e, { comp_id: COMP_ID })).toEqual(payload);
    const call = relayOf(e).fetch.mock.calls[0]!;
    expect(call[0]).toBe("https://relay.internal/kintai-relay/license-expiry");
    expect(((call[1] as RequestInit).headers as Record<string, string>)["X-Alc-Proxy-Secret"]).toBe(SECRET);
    expect(sentBody(e)).toEqual({ comp_id: COMP_ID, send: false });
  });

  it("until (YYYY-MM-DD) を運ぶ。形の違う until は弾く", async () => {
    const s = runLicenseExpiryMailTool.inputSchema;
    expect(s.safeParse({ comp_id: COMP_ID, until: "2027-03-31" }).success).toBe(true);
    expect(s.safeParse({ comp_id: COMP_ID, until: "2027/03/31" }).success).toBe(false);
    const e = env({ ok: true });
    await runLicenseExpiryMailTool.execute(e, { comp_id: COMP_ID, until: "2027-03-31", send: true });
    expect(sentBody(e)).toEqual({ comp_id: COMP_ID, send: true, until: "2027-03-31" });
  });

  it("refresh:true を運ぶ (メールは送らない読み直し)", async () => {
    const e = env({ ok: true });
    await runLicenseExpiryMailTool.execute(e, { comp_id: COMP_ID, refresh: true });
    expect(sentBody(e)).toEqual({ comp_id: COMP_ID, send: false, refresh: true });
    expect(runLicenseExpiryMailTool.description).toMatch(/メールは送らない/);
  });

  it("send:true をそのまま運ぶ", async () => {
    const e = env({ ok: true });
    await runLicenseExpiryMailTool.execute(e, { comp_id: COMP_ID, send: true });
    expect(sentBody(e)).toEqual({ comp_id: COMP_ID, send: true });
  });
});
