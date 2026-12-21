import { describe, expect, it, vi } from "vitest";
import {
  buildPrintDocBody,
  memoKey,
  pendingPrintDocs,
  PRINT_DOC_PDF_MAX_BYTES,
  PRINT_DOCS_MAX_PER_TICK,
  PRINT_DOCS_MEMO_TTL_MS,
  printDocsRanges,
  prunePrintDocsMemo,
  readAtRfc3339,
  registrationNumberOf,
  runPrintDocs,
  trimPdfTrailer,
  type PrintDocOperation,
  type PrintDocsDeps,
} from "../src/print-docs";

/** 架空の運行 (実在の車両・乗務員ではない)。 */
function op(over: Partial<PrintDocOperation> = {}): PrintDocOperation {
  return {
    operationNo: "2612210612340000009999",
    startDateTime: "2026/12/21 6:12:34",
    workEndDateTime: "2026/12/21 12:30",
    vehicleCd: "9999",
    vehicleName: "品川100あ9999",
    branchCd: "1",
    ...over,
  };
}

const enc = (s: string) => new TextEncoder().encode(s);
/** 帳票の応答 (PDF の後ろに HTML が付く形、実測)。 */
const PDF_WITH_TRAILER = enc("%PDF-1.4\nbody\n%%EOF\r\n<html>after</html>");

describe("printDocsRanges", () => {
  it("読取日は今日だけ、窓は直近 90 分 (JST)", () => {
    // 2026-12-21 13:00 JST
    expect(printDocsRanges(new Date("2026-12-21T04:00:00Z"))).toEqual({
      readDate: { from: "2026/12/21 00:00", to: "2026/12/21 23:59" },
      window: { from: "2026/12/21 11:30", to: "2026/12/21 13:00" },
    });
  });

  it("★ 0〜1 時台は読取日に昨日も入れる (窓も日付をまたぐ)", () => {
    // 2026-12-22 01:59 JST
    expect(printDocsRanges(new Date("2026-12-21T16:59:00Z"))).toEqual({
      readDate: { from: "2026/12/21 00:00", to: "2026/12/22 23:59" },
      window: { from: "2026/12/22 00:29", to: "2026/12/22 01:59" },
    });
    // 2:00 からは今日だけ
    expect(printDocsRanges(new Date("2026-12-21T17:00:00Z")).readDate.from).toBe("2026/12/22 00:00");
  });
});

describe("prunePrintDocsMemo", () => {
  const now = new Date("2026-12-21T04:00:00Z");
  it("2 日より古いもの・日時が読めないものを捨てる (未保存は空)", () => {
    const fresh = new Date(now.getTime() - PRINT_DOCS_MEMO_TTL_MS + 1000).toISOString();
    const old = new Date(now.getTime() - PRINT_DOCS_MEMO_TTL_MS).toISOString();
    expect(
      prunePrintDocsMemo(
        {
          a: { at: fresh, result: "sent" },
          b: { at: old, result: "sent" },
          c: { at: "壊れた", result: "none" },
        },
        now,
      ),
    ).toEqual({ a: { at: fresh, result: "sent" } });
    expect(prunePrintDocsMemo(undefined, now)).toEqual({});
  });
});

describe("pendingPrintDocs", () => {
  it("覚えに無い (運行, 種類) を退社日時の新しい順に。重複行は 1 回", () => {
    const older = op({ operationNo: "1".repeat(22), workEndDateTime: "2026/12/21 11:40" });
    const newer = op({ operationNo: "2".repeat(22), workEndDateTime: "2026/12/21 12:50" });
    const memo = { [memoKey(newer.operationNo, "daily")]: { at: "x", result: "sent" as const } };
    const out = pendingPrintDocs([older, newer, older], memo);
    expect(out.map((p) => [p.operation.operationNo, p.kind])).toEqual([
      [newer.operationNo, "etc"],
      [older.operationNo, "daily"],
      [older.operationNo, "etc"],
    ]);
  });
});

describe("readAtRfc3339", () => {
  it("JST の退社日時を +09:00 の RFC3339 に", () => {
    expect(readAtRfc3339("2026/12/21 06:05")).toBe("2026-12-21T06:05:00+09:00");
  });
  it("形が違えば投げる", () => {
    expect(() => readAtRfc3339("12/21 06:05")).toThrow(/退社日時の形が想定外/);
  });
});

describe("registrationNumberOf", () => {
  it("theearth の車輌名 (登録番号の形) をそのまま使う (#1191 の決定)", () => {
    expect(registrationNumberOf(op())).toBe("品川100あ9999");
    expect(registrationNumberOf(op({ vehicleName: null }))).toBeNull();
  });
});

describe("trimPdfTrailer", () => {
  it("最後の %%EOF (と改行) までに切る — 後ろの HTML を持ち込まない", () => {
    expect(new TextDecoder().decode(trimPdfTrailer(PDF_WITH_TRAILER))).toBe("%PDF-1.4\nbody\n%%EOF\r\n");
    // 増分更新で %%EOF が複数あっても最後のもの。改行が無ければそこまで
    expect(new TextDecoder().decode(trimPdfTrailer(enc("%PDF-a%%EOF\nb%%EOF")))).toBe("%PDF-a%%EOF\nb%%EOF");
    expect(new TextDecoder().decode(trimPdfTrailer(enc("%PDF-a%%EOF\nx")))).toBe("%PDF-a%%EOF\n");
  });
  it("PDF でない・%%EOF が無いものは投げる (黙って送らない)", () => {
    expect(() => trimPdfTrailer(enc("<html>"))).toThrow(/PDF ではありません/);
    expect(() => trimPdfTrailer(enc("%PDF-1.4 truncated"))).toThrow(/%%EOF がありません/);
  });
});

describe("buildPrintDocBody", () => {
  it("#1191 の約束どおりの形 (PDF は base64)", () => {
    const body = JSON.parse(buildPrintDocBody(op(), "etc", enc("%PDF-")));
    expect(body).toEqual({
      unko_no: "2612210612340000009999",
      kind: "etc",
      read_at: "2026-12-21T12:30:00+09:00",
      vehicle_cd: "9999",
      vehicle_name: "品川100あ9999",
      registration_number: "品川100あ9999",
      branch_cd: "1",
      pdf_base64: btoa("%PDF-"),
    });
  });

  it("theearth が空欄の列は空文字 (登録番号は null)", () => {
    const body = JSON.parse(
      buildPrintDocBody(op({ vehicleCd: null, vehicleName: null, branchCd: null }), "daily", enc("%PDF-")),
    );
    expect(body.vehicle_cd).toBe("");
    expect(body.vehicle_name).toBe("");
    expect(body.registration_number).toBeNull();
    expect(body.branch_cd).toBe("");
  });

  it("★ 受け口の検査に通らない値は切り詰めずに投げる", () => {
    expect(() => buildPrintDocBody(op({ operationNo: "26122106A" }), "daily", enc("%PDF-"))).toThrow(
      /数字 1〜32 桁ではありません/,
    );
    expect(() => buildPrintDocBody(op({ vehicleName: "あ".repeat(65) }), "daily", enc("%PDF-"))).toThrow(
      /vehicle_name が 64 文字を超えています/,
    );
    const big = { byteLength: PRINT_DOC_PDF_MAX_BYTES + 1 } as Uint8Array;
    expect(() => buildPrintDocBody(op(), "daily", big)).toThrow(/バイトを超えています/);
  });
});

describe("runPrintDocs", () => {
  const now = new Date("2026-12-21T04:00:00Z");

  function deps(over: Partial<PrintDocsDeps> = {}): PrintDocsDeps & { sent: string[] } {
    const sent: string[] = [];
    return {
      sent,
      fetchOperations: vi.fn(async () => [op()]),
      fetchEtcOperationNos: vi.fn(async () => new Set([op().operationNo])),
      fetchPdf: vi.fn(async () => PDF_WITH_TRAILER),
      send: vi.fn(async (body: string) => {
        sent.push(body);
      }),
      ...over,
    };
  }

  it("窓の運行の日報と ETC を送り、覚えに sent を足す (PDF の後ろの HTML は落とす)", async () => {
    const d = deps();
    const result = await runPrintDocs(d, now, undefined);
    expect(d.fetchOperations).toHaveBeenCalledWith(printDocsRanges(now));
    expect(d.sent.map((b) => JSON.parse(b).kind)).toEqual(["daily", "etc"]);
    expect(atob(JSON.parse(d.sent[0]).pdf_base64)).toBe("%PDF-1.4\nbody\n%%EOF\r\n");
    expect(result).toMatchObject({ operations: 1, pending: 2, sent: 2, none: 0, failed: 0, deferred: 0, error: null });
    expect(Object.keys(result.memo).sort()).toEqual([
      "2612210612340000009999:daily",
      "2612210612340000009999:etc",
    ]);
  });

  it("★ 覚えにあるものは取りに行かない (二度送らない)", async () => {
    const d = deps();
    const first = await runPrintDocs(d, now, undefined);
    const d2 = deps();
    const second = await runPrintDocs(d2, now, first.memo);
    expect(d2.fetchPdf).not.toHaveBeenCalled();
    expect(second).toMatchObject({ pending: 0, sent: 0 });
  });

  it("★ ETC 明細の一覧 (F-NRS1030) に無い運行は ETC 利用 0 件 — プレビューを打たず none として覚える", async () => {
    const d = deps({ fetchEtcOperationNos: vi.fn(async () => new Set<string>()) });
    const result = await runPrintDocs(d, now, undefined);
    expect(d.sent.map((b) => JSON.parse(b).kind)).toEqual(["daily"]);
    expect(d.fetchPdf).toHaveBeenCalledTimes(1);
    expect(d.fetchPdf).toHaveBeenCalledWith(expect.anything(), "daily");
    expect(result).toMatchObject({ sent: 1, none: 1 });
    expect(result.memo["2612210612340000009999:etc"]).toEqual({ at: now.toISOString(), result: "none" });
  });

  it("ETC の一覧は 1 回だけ引き (窓を渡す)、ETC の候補が無い回は引かない", async () => {
    const ops = [op({ operationNo: "1".repeat(22) }), op({ operationNo: "2".repeat(22) })];
    const d = deps({
      fetchOperations: vi.fn(async () => ops),
      fetchEtcOperationNos: vi.fn(async () => new Set(["1".repeat(22)])),
    });
    const result = await runPrintDocs(d, now, undefined);
    expect(d.fetchEtcOperationNos).toHaveBeenCalledTimes(1);
    expect(d.fetchEtcOperationNos).toHaveBeenCalledWith(printDocsRanges(now));
    expect(result).toMatchObject({ sent: 3, none: 1 });

    // 2 回目: ETC はどれも覚えにあり、日報だけ新しい運行 → 一覧は引かない
    const d2 = deps({ fetchOperations: vi.fn(async () => ops) });
    const memo = { ...result.memo }
    delete memo[memoKey("2".repeat(22), "daily")];
    await runPrintDocs(d2, now, memo);
    expect(d2.fetchEtcOperationNos).not.toHaveBeenCalled();
    expect(d2.sent.map((b) => JSON.parse(b).kind)).toEqual(["daily"]);
  });

  it("ETC の一覧が取れなければ ETC だけ失敗に数え、日報は送る (覚えない)", async () => {
    const d = deps({ fetchEtcOperationNos: vi.fn(async () => Promise.reject("theearth 500")) });
    const result = await runPrintDocs(d, now, undefined);
    expect(d.sent.map((b) => JSON.parse(b).kind)).toEqual(["daily"]);
    expect(result).toMatchObject({ sent: 1, none: 0, failed: 1 });
    expect(result.error).toBe(
      "etc の PDF を取れませんでした (2 件目): ETC 利用明細書の一覧 (F-NRS1030) を取れませんでした: theearth 500",
    );
    expect(result.memo["2612210612340000009999:etc"]).toBeUndefined();
  });

  it("一覧が取れなければ何も送らず error (覚えはそのまま)", async () => {
    const memo = { k: { at: now.toISOString(), result: "sent" as const } };
    const d = deps({ fetchOperations: vi.fn(async () => Promise.reject(new Error("theearth 500"))) });
    const result = await runPrintDocs(d, now, memo);
    expect(result).toMatchObject({ operations: null, pending: null, sent: 0 });
    expect(result.error).toBe("運行一覧 (F-DES1010) を取れませんでした: theearth 500");
    expect(result.memo).toEqual(memo);
  });

  it("1 件の取得失敗は他を止めない (覚えない = 次の tick でやり直す)", async () => {
    const d = deps({
      fetchPdf: vi.fn(async (_o, kind) => {
        if (kind === "daily") throw "not an Error";
        return PDF_WITH_TRAILER;
      }),
    });
    const result = await runPrintDocs(d, now, undefined);
    expect(result).toMatchObject({ sent: 1, failed: 1 });
    expect(result.error).toBe("daily の PDF を取れませんでした (1 件目): not an Error");
    expect(result.memo["2612210612340000009999:daily"]).toBeUndefined();
  });

  it("PDF でない応答は取得失敗に数える (送信失敗にしない = 残りは続ける)", async () => {
    const d = deps({ fetchPdf: vi.fn(async (_o, kind) => (kind === "daily" ? enc("<html>") : PDF_WITH_TRAILER)) });
    const result = await runPrintDocs(d, now, undefined);
    expect(result).toMatchObject({ sent: 1, failed: 1, deferred: 0 });
  });

  it("★ 送信に失敗したら残りは取りに行かない (deferred)。文面の運行NO は伏せる", async () => {
    const ops = [op({ operationNo: "1".repeat(22) }), op({ operationNo: "2".repeat(22) })];
    const d = deps({
      fetchOperations: vi.fn(async () => ops),
      send: vi.fn(async () => {
        throw new Error(`alc print-docs failed (404): not found ${"1".repeat(22)}`);
      }),
    });
    const result = await runPrintDocs(d, now, undefined);
    expect(d.fetchPdf).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ pending: 4, sent: 0, failed: 1, deferred: 3 });
    expect(result.error).toBe("daily の PDF を送れませんでした (1 件目): alc print-docs failed (404): not found <運行NO>");
    expect(result.memo).toEqual({});
  });

  it("1 tick の上限を超えた分は次へ回す", async () => {
    const ops = Array.from({ length: PRINT_DOCS_MAX_PER_TICK }, (_, i) =>
      op({ operationNo: String(i).padStart(22, "0") }),
    );
    const d = deps({
      fetchOperations: vi.fn(async () => ops),
      fetchEtcOperationNos: vi.fn(async () => new Set(ops.map((o) => o.operationNo))),
    });
    const result = await runPrintDocs(d, now, undefined);
    expect(result).toMatchObject({
      pending: PRINT_DOCS_MAX_PER_TICK * 2,
      sent: PRINT_DOCS_MAX_PER_TICK,
      deferred: PRINT_DOCS_MAX_PER_TICK,
    });
  });
});
