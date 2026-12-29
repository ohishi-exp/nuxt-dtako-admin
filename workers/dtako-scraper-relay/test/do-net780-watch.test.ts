import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  analyzeNet780: vi.fn(() => ({ ways: [{ button: "専用", start: "2026-01-18 06:00:00" }], origin: [["運転", "a", "b"]], tracks: [] })),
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
const NOW = new Date("2026-01-20T00:00:00Z"); // 日本時間 1/20 09:00
const op = (n: number) => `260118050000000000010${n}`;
const item = (n: number, day: string) => ({ unko_no: `${op(n)}1`, driver_cd: 11, departure_at: "2026-01-18 05:00:00", return_at: `${day} 0${n}:00:00` });
/** 社内の一覧: 1/20 に 3、1/19 に 2、1/17 に 1 */
const LIST: Record<string, unknown[]> = { "2026-01-20": [item(3, "2026-01-20")], "2026-01-19": [item(2, "2026-01-19")], "2026-01-17": [item(1, "2026-01-17")] };

const MIGRATIONS = join(__dirname, "../../../migrations");
/** 実際の migration を当てた SQLite を D1 の形で包む。 */
function openDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS).filter((n) => /dtako_uploads|operation_no_unique|add_comp_id|operation_count|net780/.test(n)).sort()) {
    sqlite.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  }
  const prepare = (sql: string) => {
    const st = sqlite.prepare(sql);
    return {
      bind: (...v: never[]) => ({
        all: async () => ({ results: st.all(...v) }),
        first: async () => st.get(...v) ?? null,
        run: async () => st.run(...v),
      }),
    };
  };
  return { prepare, all: (sql: string) => sqlite.prepare(sql).all() as Record<string, unknown>[], exec: (sql: string) => sqlite.exec(sql) };
}

function setup(zips: Record<string, ArrayBuffer | Error | undefined>) {
  const db = openDb();
  const bucket = new Map<string, unknown>();
  const env = {
    DTAKO_DB: db,
    DTAKO_R2: {
      head: async (k: string) => bucket.get(k) ?? null,
      get: async (k: string) => (bucket.has(k) ? { arrayBuffer: async () => bucket.get(k) } : null),
      put: async (k: string, v: unknown) => void bucket.set(k, v),
      delete: async (keys: string[]) => keys.forEach((k) => bucket.delete(k)),
    },
    DTAKO_CONFIG_KV: { get: async (k: string) => (k === "dtako_accounts" ? JSON.stringify([{ comp_id: COMP, tenant_id: "t", user_name: "u", user_pass: "p" }]) : null) },
  };
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (k: string) => structuredClone(store.get(k)),
    put: async (k: string, v: unknown) => void store.set(k, structuredClone(v)),
    delete: async (k: string) => store.delete(k),
    list: async ({ prefix = "" } = {}) => new Map([...store].filter(([k]) => k.startsWith(prefix))),
    getAlarm: async () => alarm,
    setAlarm: async (t: number) => void (alarm = t),
  };
  const ctx = { setWebSocketAutoResponse: () => {}, storage, waitUntil: () => {} };
  const relay = new DtakoScraperRelayDO(ctx as never, env as never) as unknown as Record<string, any>;
  const read = vi.fn(async (path: string) => Response.json({ items: LIST[path.slice(-10)] ?? [] }));
  relay.kintaiReaderFor = async () => ({ read });
  relay.withTheearthLoginSession = async (_a: unknown, _j: unknown, job: (jar: unknown) => unknown) => job({});
  vi.mocked(downloadNet780Zip).mockImplementation(async (_jar, [target]) => {
    const z = zips[target.operationNo];
    if (z instanceof ArrayBuffer) return z;
    throw z ?? new Error("HTTP 503");
  });
  const post = (body: unknown = { comp_id: COMP }): Promise<Response> =>
    relay.fetch(new Request("https://relay.internal/cron/net780-watch", { method: "POST", body: JSON.stringify(body) }));
  /** 予約された alarm を、無くなるまで回す (回した数を返す)。 */
  const drain = async () => {
    let n = 0;
    for (; alarm !== null && n < 20; n++) {
      alarm = null;
      await relay.alarm();
    }
    return n;
  };
  const call = async (body?: unknown) => {
    vi.setSystemTime(Date.now() + 1); // 受け付けの時刻を回ごとに分ける
    const res = await post(body);
    await drain();
    return res;
  };
  const rows = () => db.all("SELECT * FROM net780_analyses ORDER BY ended_at DESC");
  const get = (month: string): Promise<Response> => relay.handleNet780Ways({ compId: COMP }, new URL(`https://x/?month=${month}`));
  const review = (body: unknown, viewerEmail = "a@example.com"): Promise<Response> =>
    relay.handleNet780WayReview({ compId: COMP, viewerEmail }, new Request("https://x/", { method: "PUT", body: JSON.stringify(body) }));
  return { relay, review, db, bucket, store, read, post, drain, call, rows, get };
}
/** 中身の違う zip (内容のハッシュが保存先になる) */
const zip = (n: number) => new Uint8Array([n]).buffer;
const downloads = () => vi.mocked(downloadNet780Zip).mock.calls.map((c) => c[1][0].operationNo);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("POST /cron/net780-watch", () => {
  it("社内の一覧は 1 日ずつ 3 日分だけ読み、新しい順に 取得 → 解析 → 保存する。検索はしない", async () => {
    const { read, call, rows, bucket, db } = setup({ [op(3)]: zip(3), [op(2)]: new ArrayBuffer(9) });
    expect((await call()).status).toBe(202);
    expect(read.mock.calls.map((c) => c[0])).toEqual(["2026-01-20", "2026-01-19", "2026-01-17"].map((d) => `/api/kintai/reading-dates?date=${d}`));
    expect(downloads()).toEqual([op(3), op(2), op(1)]);
    expect(searchNet780).not.toHaveBeenCalled();
    expect(rows()).toMatchObject([
      { operation_no: op(3), comp_id: COMP, driver_cds: '["11"]', started_at: "2026-01-18 05:00:00", ended_at: "2026-01-20 03:00:00", ways: '[{"button":"専用","start":"2026-01-18 06:00:00"}]', origin: '[["運転","a","b"]]', attempts: 1, error: null },
      { operation_no: op(2), ways: null, attempts: 1, error: "Error: 壊れた zip" },
      { operation_no: op(1), ways: null, attempts: 1, error: "Error: theearth から生データを取れませんでした" },
    ]);
    // 取った zip は 7 日の期限つきで目録に載る
    expect(db.all("SELECT operation_no, driver_cd1, expires_at FROM dtako_uploads ORDER BY operation_no DESC")).toMatchObject([
      { operation_no: op(3), driver_cd1: "11", expires_at: "2026-01-27T00:00:00.001Z" },
      { operation_no: op(2) },
    ]);
    expect(bucket.size).toBe(4);
  });

  it("次の回は残りだけを、保存済みの zip があればそれを使って進める。5 回だめなら止める", async () => {
    const zips: Record<string, ArrayBuffer> = { [op(3)]: zip(3) };
    const { call, rows } = setup(zips);
    await call();
    zips[op(2)] = zip(2);
    await call();
    expect(downloads()).toEqual([op(3), op(2), op(1), op(2), op(1)]);
    for (let i = 0; i < 5; i++) await call();
    expect(rows().map((r) => [r.operation_no, r.attempts, r.ways !== null])).toEqual([[op(3), 1, true], [op(2), 2, true], [op(1), 5, false]]);
  });

  it("線がまだ無い判定済みの運行も、新しい運行の後に入れ直す。その間も失敗しても、済んだ判定は消えない", async () => {
    const zips: Record<string, ArrayBuffer> = { [op(3)]: zip(3) };
    const { call, rows, db, bucket } = setup(zips);
    await call();
    db.exec("UPDATE net780_analyses SET tracks = NULL");
    bucket.clear();
    delete zips[op(3)];
    vi.mocked(downloadNet780Zip).mockClear();
    await call();
    expect(downloads()).toEqual([op(2), op(1), op(3)]);
    expect(rows()[0]).toMatchObject({ operation_no: op(3), ways: '[{"button":"専用","start":"2026-01-18 06:00:00"}]', tracks: null, attempts: 2 });
    zips[op(3)] = zip(3);
    await call();
    expect(rows()[0]).toMatchObject({ ways: '[{"button":"専用","start":"2026-01-18 06:00:00"}]', tracks: "[]", error: null });
  });

  it("社内の一覧が読めない日があっても、覚えている残りは進める", async () => {
    const zips: Record<string, ArrayBuffer> = {};
    const { call, read, rows } = setup(zips);
    await call();
    read.mockResolvedValue(new Response("x", { status: 502 }));
    zips[op(1)] = zip(1);
    await call();
    expect(rows().filter((r) => r.ways !== null).map((r) => r.operation_no)).toEqual([op(1)]);
    expect(vi.mocked(console.error).mock.calls.flat().join()).toContain("reading-dates が 502 を返しました");
  });

  it("別の運行の zip が返ったら保存しない", async () => {
    vi.mocked(net780ZipHasOperation).mockReturnValueOnce(false);
    const { call, rows, bucket } = setup({ [op(3)]: zip(3) });
    await call();
    expect(rows()[0]).toMatchObject({ operation_no: op(3), ways: null });
    expect(bucket.size).toBe(0);
  });

  it("ログインし直しても切れたら打ち切り、回数に数えない (続きも積まない)", async () => {
    const lost = setup({ [op(3)]: new VenusSessionExpiredError("切れました") });
    await lost.call();
    expect(lost.rows().map((r) => r.attempts)).toEqual([0, 0, 0]);

  });

  it("時間切れなら続きを積み、一覧は読み直さず、失敗した運行を繰り返さずに最後まで進む", async () => {
    const { post, drain, read, rows } = setup({});
    vi.mocked(downloadNet780Zip).mockImplementation(async (_jar, [t]) => {
      vi.setSystemTime(Date.now() + NET780_WATCH_BUDGET_MS);
      if (t.operationNo === op(2)) throw new Error("HTTP 503");
      return zip(Number(t.operationNo.at(-1)));
    });
    await post();
    expect(await drain()).toBe(3); // 1 回の alarm で 1 運行ずつ
    expect(read).toHaveBeenCalledTimes(3);
    expect(downloads()).toEqual([op(3), op(2), op(1)]);
    expect(rows().map((r) => [r.attempts, r.ways !== null])).toEqual([[1, true], [1, false], [1, true]]);
  });

  it("走行中に DO が片付けられても積み直さず、残りは次の回が拾う", async () => {
    const { store, drain, post, call, rows } = setup({ [op(3)]: zip(3) });
    await post();
    store.set("scrape-running", (store.get("scrape-queue") as unknown[])[0]);
    store.set("scrape-queue", []);
    expect(await drain()).toBe(1);
    expect(rows()).toEqual([]);
    expect((await call()).status).toBe(202);
    expect(rows()).toHaveLength(3);
  });

  it("期限の過ぎた zip だけを R2 と目録から消す。解析の結果は残す", async () => {
    const { call, db, bucket, rows } = setup({ [op(3)]: zip(3) });
    const expiry = Date.now() + 1 + 7 * 86_400_000;
    await call();
    db.exec(`INSERT INTO dtako_uploads (dataset, comp_id, operation_no, r2_key, uploaded_at, operation_count) VALUES ('net780', '${COMP}', 'kept', 'kept.zip', 't', 1)`);
    bucket.set("kept.zip", zip(0));
    vi.setSystemTime(expiry - 1); // call が 1ms 進める
    await call();
    expect(db.all("SELECT operation_no FROM dtako_uploads")).toHaveLength(2); // ちょうど 7 日はまだ消さない
    vi.setSystemTime(expiry);
    await call();
    expect(db.all("SELECT operation_no FROM dtako_uploads")).toEqual([{ operation_no: "kept" }]);
    expect([...bucket.keys()]).toEqual(["kept.zip"]);
    expect(rows().find((r) => r.operation_no === op(3))!.ways).not.toBeNull();
  });

  it("日を選ぶと、その日に帰庫した運行だけを、回数を使い切ったものも含めて調べる", async () => {
    const zips: Record<string, ArrayBuffer> = {};
    const { call, read, rows } = setup(zips);
    for (let i = 0; i < 5; i++) await call();
    vi.mocked(downloadNet780Zip).mockClear();
    read.mockClear();
    zips[op(1)] = zip(1);
    expect((await call({ comp_id: COMP, date: "2026-01-17" })).status).toBe(202);
    expect(read.mock.calls.map((c) => c[0])).toEqual(["/api/kintai/reading-dates?date=2026-01-17"]);
    expect(downloads()).toEqual([op(1)]);
    expect(rows().at(-1)).toMatchObject({ operation_no: op(1), attempts: 6, error: null });
  });

  it("待っている間も走っている間も重ねて始めない (409)。終わればまた始められる", async () => {
    const { post, drain } = setup({});
    expect((await post()).status).toBe(202);
    expect((await post()).status).toBe(409);
    let during = 0;
    vi.mocked(downloadNet780Zip).mockImplementation(async () => {
      during = (await post()).status;
      throw new Error("HTTP 503");
    });
    await drain();
    expect(during).toBe(409);
    expect((await post()).status).toBe(202);
  });

  it("知らない会社・暦にない日・先の日は 400", async () => {
    const { call } = setup({});
    for (const body of [{ comp_id: "9" }, { comp_id: COMP, date: "2026-02-30" }, { comp_id: COMP, date: "2026-01-21" }]) {
      expect((await call(body)).status).toBe(400);
    }
  });
});

describe("GET /restraint-api/net780-ways", () => {
  it("その月に出庫した運行の判定を JSON に戻して返す。月の形が違えば 400", async () => {
    const { call, get } = setup({ [op(3)]: zip(3) });
    await call();
    const body = (await (await get("2026-01")).json()) as { highway_year: number; operations: unknown[] };
    expect(body.highway_year).toBe(2025);
    expect(body.operations).toHaveLength(3);
    expect(body.operations).toContainEqual({
      operation_no: op(3), driver_cds: ["11"], started_at: "2026-01-18 05:00:00", ended_at: "2026-01-20 03:00:00", ways: [{ button: "専用", start: "2026-01-18 06:00:00" }], error: null,
    });
    expect(((await (await get("2026-02")).json()) as { operations: unknown[] }).operations).toEqual([]);
    expect((await get("2026-13")).status).toBe(400);
  });
});

describe("GET /restraint-api/net780-ways/edits", () => {
  const edits = (relay: Record<string, any>, no = op(3)): Promise<Response> =>
    relay.handleNet780WayEdits({ compId: COMP }, new URL(`https://x/?operation_no=${no}`));

  it("その運行の日だけを 1 日ずつ読み、元の記録との差を返す", async () => {
    const { relay, call, read, db } = setup({ [op(3)]: zip(3) });
    await call();
    db.exec(`UPDATE net780_analyses SET origin = '[["積み","2026-01-19 06:00:00","2026-01-19 06:10:00"]]'`);
    read.mockClear();
    read.mockImplementation(async (path: string) =>
      Response.json({ events: path.endsWith("2026-01-19") ? [{ source: "dtako_events", unko_no: `${op(3)}1`, state: "積み", datetime: "2026-01-19 06:00:00", end_datetime: "2026-01-19 06:30:00" }] : [] }),
    );
    expect(await (await edits(relay)).json()).toEqual({
      operation_no: op(3),
      edits: [{ kind: "changed", origin: ["積み", "2026-01-19 06:00:00", "2026-01-19 06:10:00"], now: ["積み", "2026-01-19 06:00:00", "2026-01-19 06:30:00"] }],
    });
    expect(read.mock.calls.map((c) => c[0])).toEqual(["18", "19", "20"].map((d) => `/api/kintai/day-events?driver=11&date=2026-01-${d}`));

    read.mockImplementation(async () => Response.json({ events: [] }));
    expect((await edits(relay)).status).toBe(404);
    read.mockImplementation(async () => new Response("x", { status: 502 }));
    expect((await edits(relay)).status).toBe(502);
  });

  it("運行NO の形が違えば 400、調べていない運行は 404", async () => {
    const { relay } = setup({});
    expect((await edits(relay, "1")).status).toBe(400);
    expect((await edits(relay)).status).toBe(404);
  });
});

describe("PUT /restraint-api/net780-ways/review", () => {
  const target = { operation_no: op(3), button: "専用", start: "2026-01-18 06:00:00" };
  const reviews = async (get: (m: string) => Promise<Response>) => ((await (await get("2026-01")).json()) as { reviews: unknown[] }).reviews;

  it("印とメモを付け、後から直し、外せる。判定をやり直しても残る", async () => {
    const { call, review, get, db } = setup({ [op(3)]: zip(3) });
    await call();
    expect(await reviews(get)).toEqual([]);

    expect((await review({ ...target, status: "false_positive", note: " 西名阪 " })).status).toBe(200);
    expect(await reviews(get)).toMatchObject([{ ...target, status: "false_positive", note: "西名阪", reviewed_by: "a@example.com" }]);

    await review({ ...target, status: "confirmed" }, "b@example.com");
    db.exec("UPDATE net780_analyses SET ways = NULL, attempts = 0");
    expect(await reviews(get)).toMatchObject([{ ...target, status: "confirmed", note: "", reviewed_by: "b@example.com" }]);

    expect(await (await review({ ...target, status: null })).json()).toEqual({ review: null });
    expect(await reviews(get)).toEqual([]);
  });

  it("制限速度を引いて、アウト・数えない・分からないに分ける。印を付けた道は別の運行にも効く", async () => {
    const { relay, call, review, get, db, bucket } = setup({ [op(3)]: zip(3), [op(2)]: zip(2), [op(1)]: zip(1) });
    await call();
    const START = "2026-01-18 06:00:00";
    const line = (lat: number) => [[0, lat, 131.1, 60], [60, lat, 131.11, 70], [120, lat, 131.12, 70]];
    const put = (n: number, points: unknown) =>
      db.exec(`UPDATE net780_analyses SET ways = '${JSON.stringify([{ button: "専用", start: START, verdict: "candidate" }])}',
        tracks = '${JSON.stringify([{ button: "専用", start: START, points }])}' WHERE operation_no = '${op(n)}'`);
    const judges = async () =>
      Object.fromEntries(((await (await get("2026-01")).json()) as any).operations.map((o: any) => [o.operation_no.slice(-1), [o.ways[0].judge, o.ways[0].unknown_roads]]));
    const road = (kmh: number, name: string, lat: number) => [kmh, 1, name, [13105000, Math.round(lat * 1e5), 10000, 0]];
    const roads = (version: string, limit: number) => {
      const file = (v: unknown) => ({ json: async () => v });
      bucket.set("road-limits/index.json", file({ version }));
      bucket.set("road-limits/262_68.json", file({ roads: [road(limit, "国道A", 34.1), road(0, "国道B", 34.2)] }));
    };
    relay.env.DTAKO_R2.get = async (k: string) => bucket.get(k) ?? null;
    put(3, line(34.1));
    put(2, line(34.2));
    put(1, line(34.2003)); // 2 と同じ道 (約 33m)
    expect(await judges()).toEqual({ 1: [undefined, undefined], 2: [undefined, undefined], 3: [undefined, undefined] }); // まだ引いていない

    roads("1", 60);
    await call();
    expect(await judges()).toEqual({ 1: ["unknown", []], 2: ["unknown", ["国道B"]], 3: ["out", []] });

    const mark = (n: number, status: string) => review({ operation_no: op(n), button: "専用", start: START, status, note: "" });
    await mark(2, "remember");
    expect(await judges()).toMatchObject({ 1: ["out", []], 2: ["unknown", ["国道B"]] }); // 自分の印では決めない
    expect(((await (await get("2026-02")).json()) as any).remembered).toEqual([
      { operation_no: op(2), button: "専用", start: START, note: "", driver_cds: ["11"], points: line(34.2) },
    ]); // 別の月でも出る

    await mark(2, "false_positive");
    await mark(3, "false_positive");
    expect(await judges()).toMatchObject({ 1: ["ok", []], 3: ["out", []] }); // 書いてある制限のほうが強い
    const mcp = async (path: string, body: object = {}) => {
      const res: Response = await relay.fetch(new Request(`https://relay.internal/cron/net780-ways${path}`, { method: "POST", body: JSON.stringify({ comp_id: COMP, ...body }) }));
      return [res.status, await res.json()] as [number, any];
    };
    const item = (n: number) => ({ operation_no: op(n), button: "専用", start: START });
    expect((await mcp("/roads"))[1]).toMatchObject({
      version: "1",
      roads: [{ road: "国道B", marks: [{ operation_no: op(2), status: "false_positive", driver_cds: ["11"], over_at: [1, 2], decision: null }] }],
    });
    const [status, detail] = await mcp("/roads", { road: "国道B" });
    expect([status, detail.shapes]).toEqual([200, [{ kmh: 0, source: 1, shape: [13105000, 3420000, 10000, 0], decided: true }]]);
    expect((await mcp("/roads", { road: "国道A" }))[0]).toBe(404); // 制限が書いてある道は決めなくてよい

    const decision = async () => (await mcp("/roads"))[1].roads[0].marks[0].decision;
    expect((await mcp("/decide", { road: "国道B", status: "x", marks: [item(2)] }))[0]).toBe(400);
    expect((await mcp("/decide", { road: "国道B", status: "ok", marks: [item(2), item(3)] }))[0]).toBe(404); // この道に無い印
    expect(await decision()).toBeNull();
    expect((await mcp("/decide", { road: "国道B", status: "ok", marks: [item(2)] }))[1].road.marks[0].decision).toMatchObject({ status: "ok", decided_by: "MCP" });
    await mcp("/decide", { road: "国道B", status: "out", marks: [item(2)] });
    expect(await decision()).toMatchObject({ status: "out" });
    expect(db.all("SELECT road, status, marks FROM net780_road_decisions")).toEqual([{ road: "国道B", status: "out", marks: JSON.stringify([item(2)]) }]); // 前の決定は残らない

    // 2 件まとめて決めた後に 1 件だけ取り消すと、残りの決定は残る
    await mark(1, "remember");
    const both = async () => (await mcp("/roads"))[1].roads.find((r: any) => r.road === "国道B").marks.map((m: any) => m.decision?.status ?? null);
    put(1, [[0, 34.2, 131.1, 60], [60, 34.2, 131.11, 70]]);
    db.exec(`UPDATE net780_analyses SET limits_version = NULL WHERE operation_no = '${op(1)}'`);
    expect(await both()).toEqual([null, "out"]); // 一覧を開くと、まだの分をその場で引く
    await mcp("/decide", { road: "国道B", status: "out", marks: [item(1), item(2)] });
    expect(await both()).toEqual(["out", "out"]);
    await mcp("/decide", { road: "国道B", status: null, marks: [item(1)] });
    expect(await both()).toEqual([null, "out"]);

    roads("2", 70); // 道路データが新しくなったら引き直す
    await call();
    expect(await judges()).toMatchObject({ 3: ["ok", []] });
  });

  it("道路データを読めなくても、取得と解析は続ける", async () => {
    const { relay, call, rows } = setup({ [op(3)]: zip(3) });
    relay.env.DTAKO_R2.get = async (k: string) => {
      if (k.startsWith("road-limits/")) throw new Error("R2 が落ちている");
      return null;
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await call();
    expect(rows()[0]).toMatchObject({ operation_no: op(3), tracks: "[]", limits: null, error: null });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("R2 が落ちている"));
    error.mockRestore();
  });

  it("その運行に無い操作 (時刻・ボタンの写し間違い) には付けない", async () => {
    const { call, review, get } = setup({ [op(3)]: zip(3) });
    await call();
    expect((await review({ ...target, start: "2026-01-18 06:00:01", status: "confirmed" })).status).toBe(404);
    expect((await review({ ...target, button: "高速", status: "confirmed" })).status).toBe(404);
    expect(await reviews(get)).toEqual([]);
  });

  it("MCP の口 (/cron/net780-ways*) は画面と同じ処理に渡す", async () => {
    const { relay, call } = setup({ [op(3)]: zip(3) });
    await call();
    const mcp = async (path: string, body: object) => {
      const res: Response = await relay.fetch(
        new Request(`https://relay.internal/cron/net780-ways${path}`, { method: "POST", body: JSON.stringify({ comp_id: COMP, ...body }) }),
      );
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect((await mcp("/review", { ...target, status: "remember", note: "" })).status).toBe(200);
    expect((await mcp("", { month: "2026-01" })).body).toMatchObject({
      month: "2026-01",
      reviews: [{ ...target, status: "remember", reviewed_by: "MCP" }],
    });
    expect((await mcp("", {})).status).toBe(400);
    expect((await mcp("/edits", { operation_no: "1" })).status).toBe(400);
    expect((await mcp("/edits", { operation_no: op(1) })).status).toBe(404);
  });

  it("調べていない運行は 404、本文が不正なら 400", async () => {
    const { review } = setup({});
    expect((await review({ ...target, status: "confirmed" })).status).toBe(404);
    expect((await review({ ...target, status: "x" })).status).toBe(400);
  });
});
