import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
// 解析の中身は net780-analysis.test.ts が持つ。ここは配線 (運行の一覧 → 取得 → 解析 → 保存) だけ。
vi.mock("../src/theearth-net780-client", async (orig) => ({
  ...(await orig<typeof import("../src/theearth-net780-client")>()),
  downloadNet780Zip: vi.fn(),
  searchNet780: vi.fn(),
}));
// zip の中のフォルダ名の照合は net780-archive.test.ts が持つ
vi.mock("../src/net780-archive", async (orig) => ({
  ...(await orig<typeof import("../src/net780-archive")>()),
  net780ZipHasOperation: vi.fn(() => true),
  retryNet780Download: vi.fn((attempt: () => Promise<unknown>) => attempt()),
}));
vi.mock("../src/operation-zip", async (orig) => ({
  ...(await orig<typeof import("../src/operation-zip")>()),
  listZipEntryNames: vi.fn(() => []),
}));
vi.mock("../src/net780-analysis", async (orig) => ({
  ...(await orig<typeof import("../src/net780-analysis")>()),
  net780FilesFromZip: vi.fn(async (zip: ArrayBuffer) => {
    if (zip.byteLength === 9) throw new Error("壊れた zip");
    return {};
  }),
  analyzeNet780: vi.fn(() => ({ ways: [{ button: "専用" }], origin: [["運転", "a", "b"]] })),
}));

import { DtakoScraperRelayDO } from "../src/dtako-scraper-relay-do";
import { net780ZipHasOperation } from "../src/net780-archive";
import { NET780_WATCH_BUDGET_MS } from "../src/net780-watch";
import { downloadNet780Zip, searchNet780 } from "../src/theearth-net780-client";
import { VenusSessionExpiredError } from "../src/theearth-venus-client";

(globalThis as unknown as { WebSocketRequestResponsePair: unknown }).WebSocketRequestResponsePair = class {
  constructor(_req: string, _res: string) {}
};

const COMP = "00000001";
const NOW = new Date("2026-01-20T00:00:00Z");
const op = (n: number) => `260118050000000000010${n}`;
const items = [1, 2, 3].map((n) => ({ unko_no: `${op(n)}1`, driver_cd: 11, departure_at: "2026-01-18 05:00:00", return_at: `2026-01-19 0${n}:00:00` }));

function setup(zips: Record<string, ArrayBuffer | Error | undefined>, rows: unknown[] = [], expired: unknown[] = []) {
  const saved: unknown[][] = [];
  /** 目録 (dtako_uploads) への書き込みと R2 の操作を、起きた順に */
  const store: unknown[][] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...v: unknown[]) => ({
        all: async () => ({ results: sql.includes("dtako_uploads") ? expired : rows }),
        run: async () => {
          if (sql.includes("net780_analyses")) saved.push(v);
          else store.push([sql.trim().split(/\s/)[0], ...v]);
        },
      }),
    }),
  };
  const env = {
    DTAKO_DB: db,
    DTAKO_R2: {
      head: async () => null,
      put: async (key: string) => void store.push(["put", key.replace(/[0-9a-f]{64}/, "HASH")]),
      delete: async (keys: string[]) => void store.push(["delete", ...keys]),
    },
    DTAKO_CONFIG_KV: { get: async (k: string) => (k === "dtako_accounts" ? JSON.stringify([{ comp_id: COMP, tenant_id: "t", user_name: "u", user_pass: "p" }]) : null) },
  };
  const waits: Promise<unknown>[] = [];
  const ctx = {
    setWebSocketAutoResponse: () => {},
    storage: { get: async () => undefined, put: async () => {}, delete: async () => {} },
    waitUntil: (p: Promise<unknown>) => waits.push(p),
  };
  const relay = new DtakoScraperRelayDO(ctx as never, env as never) as unknown as Record<string, any>;
  const read = vi.fn(async (_path: string) => Response.json({ items }));
  relay.kintaiReaderFor = async () => ({ read });
  relay.archivedNet780Zip = vi.fn(async (no: string) => (no === op(3) ? new ArrayBuffer(1) : null));
  relay.withTheearthLoginSession = async (_a: unknown, _j: unknown, job: (jar: unknown) => unknown) => job({});
  vi.mocked(downloadNet780Zip).mockImplementation(async (_jar, [target]) => {
    const z = zips[target.operationNo];
    if (z instanceof ArrayBuffer) return z;
    throw z ?? new Error("HTTP 503");
  });
  const call = async (body: unknown) => {
    const res: Response = await relay.fetch(new Request("https://relay.internal/cron/net780-watch", { method: "POST", body: JSON.stringify(body) }));
    await Promise.all(waits);
    return res;
  };
  return { relay, saved, store, read, call };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("POST /cron/net780-watch", () => {
  it("新しい順に取得・解析して保存する。取れない・壊れた運行は理由を残して次へ進む", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { saved, store, read, call } = setup({ [op(2)]: new ArrayBuffer(9) });
    expect((await call({ comp_id: COMP })).status).toBe(202);
    expect(read.mock.calls.map((c) => c[0])).toEqual(["/api/kintai/reading-dates?month=2026-01"]);
    // [運行NO, 会社, 乗務員, 出庫, 帰庫, ways, origin, error, 更新]
    expect(saved.map((v) => [v[0], v[5] !== null, v[7]])).toEqual([
      [op(3), true, null],
      [op(2), false, "Error: 壊れた zip"],
      [op(1), false, "Error: theearth から生データを取れませんでした"],
    ]);
    expect(saved[0].slice(1, 7)).toEqual([COMP, '["11"]', "2026-01-18 05:00:00", "2026-01-19 03:00:00", '[{"button":"専用"}]', '[["運転","a","b"]]']);
    // アーカイブ済みは theearth に取りに行かない。検索はせず運行NO で直接取る
    expect(vi.mocked(downloadNet780Zip).mock.calls.map((c) => c[1][0])).toMatchObject([
      { operationNo: op(2), startDateTime: "2026/01/18 05:00:00", driverCd1: "11" },
      { operationNo: op(1) },
    ]);
    expect(searchNet780).not.toHaveBeenCalled();
    // 取った zip は 7 日の期限つきで目録に載る
    expect(store.map((x) => x[0])).toEqual(["put", "put", "INSERT"]);
    expect(store[2].at(-1)).toBe("2026-01-27T00:00:00.000Z");
  });

  it("ログインし直しても切れたら打ち切り、その運行を失敗に数えない", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { saved, call } = setup({ [op(2)]: new VenusSessionExpiredError("切れました") });
    await call({ comp_id: COMP });
    expect(saved.map((v) => v[0])).toEqual([op(3)]);
  });

  it("別の運行の zip が返ったら保存しない", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    vi.mocked(net780ZipHasOperation).mockReturnValueOnce(false);
    const { saved, store, call } = setup({ [op(2)]: new ArrayBuffer(1), [op(1)]: new ArrayBuffer(1) });
    await call({ comp_id: COMP });
    expect(saved.map((v) => [v[0], v[5] !== null])).toEqual([[op(3), true], [op(2), false], [op(1), true]]);
    expect(store.filter((x) => x[0] === "INSERT").map((x) => x[5])).toEqual([op(1)]);
  });

  it("期限の過ぎた zip は、本体と索引を消してから目録の行を消す", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { store, call } = setup({}, [], [{ operation_no: "9", r2_key: "net780/00000001/zips/x.zip" }]);
    await call({ comp_id: COMP });
    expect(store).toEqual([
      ["delete", "net780/00000001/zips/x.zip", `net780/${COMP}/by-operation/9.json`],
      ["DELETE", "9", NOW.toISOString()],
    ]);
  });

  it("時間を使い切ったら新しい運行に着手しない", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { relay, saved, call } = setup({ [op(2)]: new ArrayBuffer(1), [op(1)]: new ArrayBuffer(1) });
    relay.archivedNet780Zip = async () => {
      vi.setSystemTime(NOW.getTime() + NET780_WATCH_BUDGET_MS);
      return new ArrayBuffer(1);
    };
    await call({ comp_id: COMP });
    expect(saved).toHaveLength(1);
  });

  it("運行の一覧が読めなければ何も保存しない。知らない会社は 400", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { saved, read, call } = setup({});
    read.mockResolvedValue(new Response("x", { status: 502 }));
    await call({ comp_id: COMP });
    expect(saved).toEqual([]);
    expect(err.mock.calls.flat().join()).toContain("reading-dates (2026-01) が 502 を返しました");
    expect((await call({ comp_id: "9" })).status).toBe(400);
  });
});

describe("GET /restraint-api/net780-ways", () => {
  const get = (relay: Record<string, any>, month: string): Promise<Response> =>
    relay.handleNet780Ways({ compId: COMP }, new URL(`https://x/?month=${month}`));
  it("判定を JSON に戻して返す。月の形が違えば 400", async () => {
    const base = { operation_no: op(1), driver_cds: '["11"]', started_at: "s", ended_at: "e", error: null };
    const { relay } = setup({}, [{ ...base, ways: '[{"button":"専用"}]' }, { ...base, ways: null, error: "x" }]);
    const body = (await (await get(relay, "2026-01")).json()) as { highway_year: number; operations: unknown[] };
    expect(body.highway_year).toBe(2025);
    expect(body.operations).toEqual([
      { ...base, driver_cds: ["11"], ways: [{ button: "専用" }] },
      { ...base, driver_cds: ["11"], ways: null, error: "x" },
    ]);
    expect((await get(relay, "2026-13")).status).toBe(400);
  });
});
