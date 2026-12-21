import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

import { handlePrintDocsStatus, type RelayWorkerEnv } from "../src/index";

/**
 * `POST /kintai-relay/print-docs-status` — 印刷用 PDF (日報・ETC 明細) の tick の直近 1 回の結末
 * (Refs ippoan/alc-app#1191)。共通部 (secret・壊れた設定・DO の失敗) は
 * `index-vehicle-state-status.test.ts` が測るので、ここは**読む先**と**母集団**だけ。
 */

const SECRET = "internal-shared-secret";

function fakeEnv(over: Record<string, unknown> = {}) {
  const doFetch = vi.fn(async (url: string) => {
    // ★ 読む先が印刷用 PDF の結末であること (車輌動態の結末を読み違えると、止まっていても緑に見える)。
    expect(url).toBe("https://relay.internal/cron/print-docs/last");
    return new Response(JSON.stringify({ last: { comp_id: "00000001", ok: true, sent: 2 } }), { status: 200 });
  });
  const idFromName = vi.fn((name: string) => name);
  const env = {
    RELAY: { idFromName, get: vi.fn(() => ({ fetch: doFetch })) },
    INTERNAL_SHARED_SECRET: SECRET,
    DTAKO_ACCOUNTS: JSON.stringify([
      { comp_id: "00000001", user_name: "u1", user_pass: "p1", tenant_id: "t" },
      { comp_id: "00000002", user_name: "u2", user_pass: "p2", tenant_id: "t" },
    ]),
    VEHICLE_STATE_TARGETS: JSON.stringify([{ comp_id: "00000001" }]),
    ...over,
  } as unknown as RelayWorkerEnv;
  return { env, idFromName };
}

function post(body: unknown): Request {
  return new Request("https://relay.internal/kintai-relay/print-docs-status", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Alc-Proxy-Secret": SECRET },
    body: JSON.stringify(body),
  });
}

describe("handlePrintDocsStatus", () => {
  it("★ comp_id 省略時は VEHICLE_STATE_TARGETS の会社だけ (同じ tick・同じ対象に相乗り)", async () => {
    const { env, idFromName } = fakeEnv();
    const res = await handlePrintDocsStatus(post({}), env);
    expect(res.status).toBe(200);
    expect(idFromName.mock.calls.map((c) => c[0])).toEqual(["scraper-comp-00000001"]);
    expect(await res.json()).toEqual({
      results: [{ comp_id: "00000001", last: { comp_id: "00000001", ok: true, sent: 2 } }],
    });
  });

  it("VEHICLE_STATE_TARGETS 未設定なら 1 社も読まない (DTAKO_ACCOUNTS 全社に倒さない)", async () => {
    const { env, idFromName } = fakeEnv({ VEHICLE_STATE_TARGETS: undefined });
    const res = await handlePrintDocsStatus(post({}), env);
    expect(await res.json()).toEqual({ results: [] });
    expect(idFromName).not.toHaveBeenCalled();
  });
});
