import { describe, expect, it, vi } from "vitest";
import {
  downloadEditedZip,
  downloadOperationCsvZip,
  addFuelRow,
  deleteFuelRow,
  extractLstFuelTextInputs,
  findEnclosingUpdatePanelId,
  getExpenseForm,
  getReviseForm,
  getReviseFormPage,
  getSecondDriver,
  getWorkForm,
  harvestDailyOperationReport,
  harvestEtcUsageReport,
  harvestDailyReport,
  parseExpenseMasters,
  recalculateExpense,
  releaseLoadedOperation,
  recalculateWork,
  recalculateWorkUnattended,
  startSystemLink,
  ReportParamError,
  TheearthEditLockedError,
  saveDriverFromPage,
  saveFuelRow,
  saveWorkRowFromPage,
  startWorkRowEdit,
  unlockOperation,
  verifyReadNoDescending,
  withDisplayNarrow,
  withVehicleNarrow,
} from "../src/theearth-report-client";
import { createCookieJar, TheearthClientError, type FetchLike } from "../src/theearth-client";
import { VenusSessionExpiredError } from "../src/theearth-venus-client";

function html(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

function status(code: number): Response {
  return new Response("error", { status: code });
}

function zipResponse(): Response {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
}

/** 呼び出し順に Response を返す fetch モック。関数を渡すと呼び出し毎に動的に生成できる。 */
function sequenceFetch(responses: (Response | (() => Response))[]): FetchLike {
  let i = 0;
  return (async () => {
    const entry = responses[i];
    i += 1;
    if (!entry) throw new Error(`unexpected extra fetch call (#${i})`);
    return typeof entry === "function" ? entry() : entry;
  }) as FetchLike;
}

const LOGIN_REDIRECT_HTML = `<html><body><form><input id="txtPass" name="txtPass" type="password" /></form></body></html>`;

// recalculateByScore (recalculateWork/recalculateExpense の共通実装) は GET の
// 前に無条件で unlockOperation (F-DES1010 一覧への GET+POST) を呼ぶ
// (ユーザー指示 2026-08-04「取得時にロック解除いるよ」、Refs #633-23)。この
// GET+POST ペアを毎回のテストの先頭に差し込むための共通 fixture/ヘルパ。
function unlockOperationListHtml(): string {
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-LIST" />
    <input type="submit" id="btnInitialize" name="ctl00$MainContent$btnInitialize" value="編集制御解除" />
    <input type="text" id="txtOperationNo" name="ctl00$MainContent$txtOperationNo" class="none" />
    <input type="text" id="txtStartDateTime" name="ctl00$MainContent$txtStartDateTime" class="none" />
    <input type="text" id="txtIndex" name="ctl00$MainContent$txtIndex" class="none" />
    <input type="text" id="txtCurrentID" name="ctl00$MainContent$txtCurrentID" class="none" />
  </form></body></html>`;
}
/** `recalculateByScore` 冒頭の無条件 `unlockOperation` (GET+POST) 応答2件。 */
function unlockResponses(): Response[] {
  return [html(unlockOperationListHtml()), html(unlockOperationListHtml())];
}

// --- F-DES1012 経費入力フォーム fixture -------------------------------------
// 実 DOM 構造 (cdp-pair 実機確認、Refs #183、2026-07-08): `MainContent_` prefix は
// 無い。表示専用行は `lstFuel_lbl<Field>_<N>` の <span>、編集ボタン押下後にだけ
// `lstFuel_etxt<Field>_<N>` の編集用 <input> + `lstFuel_btnUpdateButton_<N>` が現れる。

function fuelDisplayRowHtml(ctrlIndex: number, v: {
  category?: string;
  categoryName?: string | null;
  station?: string;
  stationName?: string;
  type?: string;
  typeName?: string;
  dateTime?: string;
  quantity?: string;
  editButton?: boolean;
  deleteButton?: boolean;
} = {}): string {
  // 表示行 span・編集ボタンとも実機準拠の `lstFuel_<suffix>_<N>` 形式。
  const id = (suffix: string) => `lstFuel_${suffix}_${ctrlIndex}`;
  return `
    ${
      v.editButton === false
        ? "" // 編集ボタン自体を欠落させる (findFormFieldById が null を返すケースの fixture)
        : `<input type="submit" id="${id("btnEditButton")}" name="lstFuel$ctrl${ctrlIndex}$btnEditButton" value="" />`
    }
    ${
      v.deleteButton === false
        ? "" // 削除ボタン欠落 (lstFuel に削除ボタンが無い可能性の fixture、Refs #280)
        : `<input type="submit" id="${id("btnDeleteButton")}" name="lstFuel$ctrl${ctrlIndex}$btnDeleteButton" value="" />`
    }
    <span id="${id("lblSupplyCategory")}">${v.category ?? "1"}</span>
    ${
      v.categoryName === null
        ? "" // 名称 span 欠落 (extractSpanTextById が null → "" にフォールバックするケース)
        : `<span id="${id("lblSupplyCategoryName")}">${v.categoryName ?? "主燃料"}</span>`
    }
    <span id="${id("lblSupplyStation")}">${v.station ?? "1"}</span>
    <span id="${id("lblSupplyStationName")}">${v.stationName ?? "自社"}</span>
    <span id="${id("lblSupplyType")}">${v.type ?? "1"}</span>
    <span id="${id("lblSupplyTypeName")}">${v.typeName ?? "軽油"}</span>
    <span id="${id("lblDateTime")}">${v.dateTime ?? "26/07/07 10:29"}</span>
    <span id="${id("lblQuantuty")}">${v.quantity ?? "100"}</span>
  `;
}

function expenseFormHtml(opts: {
  rows?: number;
  linkSysDisabled?: boolean;
  recalculated?: boolean;
  scoreButtonNoValue?: boolean;
} = {}): string {
  const rowCount = opts.rows ?? 2;
  const rows = Array.from({ length: rowCount }, (_, i) => fuelDisplayRowHtml(i, { category: String(i + 1) })).join("\n");
  const linkSysClass = opts.linkSysDisabled === false ? "ButtonCrimson" : "aspNetDisabled ButtonCrimson";
  const scoreValueAttr = opts.scoreButtonNoValue ? "" : ' value="評価点再集計"';
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
    ${rows}
    <input type="submit" id="btnScore" name="btnScore"${scoreValueAttr} />
    <input type="submit" id="btnLinkSys" name="btnLinkSys" value="システム連動開始" class="${linkSysClass}" />
    ${opts.recalculated ? "<div>再集計が終了しました。</div>" : ""}
  </form></body></html>`;
}

/** 編集ボタン postback 後の応答 (対象行だけが編集モードになった状態)。 */
function fuelEditModeHtml(ctrlIndex: number, v: {
  category?: string;
  station?: string;
  type?: string;
  dateTime?: string;
  quantity?: string | null;
  updateButton?: boolean;
} = {}): string {
  const id = (suffix: string) => `lstFuel_${suffix}_${ctrlIndex}`;
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-EDIT" />
    <input type="text" id="${id("etxtOperationNo")}" name="lstFuel$ctrl${ctrlIndex}$etxtOperationNo" value="26070605100100000040" />
    <input type="text" id="${id("etxtSubNo")}" name="lstFuel$ctrl${ctrlIndex}$etxtSubNo" value="1" />
    <input type="text" id="${id("etxtSupplyCategory")}" name="lstFuel$ctrl${ctrlIndex}$etxtSupplyCategory" value="${v.category ?? "1"}" />
    <input type="text" id="${id("etxtSupplyStation")}" name="lstFuel$ctrl${ctrlIndex}$etxtSupplyStation" value="${v.station ?? "1"}" />
    <input type="text" id="${id("etxtSupplyType")}" name="lstFuel$ctrl${ctrlIndex}$etxtSupplyType" value="${v.type ?? "10"}" />
    <input type="text" id="${id("etxtDateTime")}" name="lstFuel$ctrl${ctrlIndex}$etxtDateTime" value="${v.dateTime ?? "26/07/07 10:29"}" />
    <input type="text" id="${id("etxtOldDateTime")}" name="lstFuel$ctrl${ctrlIndex}$etxtOldDateTime" value="2026/07/07 10:29:07" />
    ${
      v.quantity === null
        ? "" // 要素そのものを欠落させる (defensive skip の fixture)
        : `<input type="text" id="${id("etxtQuantuty")}" name="lstFuel$ctrl${ctrlIndex}$etxtQuantuty" value="${v.quantity ?? "35.5"}" />`
    }
    ${
      v.updateButton === false
        ? ""
        : `<input type="submit" id="${id("btnUpdateButton")}" name="lstFuel$ctrl${ctrlIndex}$btnUpdateButton" value="" />`
    }
  </form></body></html>`;
}

const OPE_NO = "2231234567890123456789";
const START_OPE = "2026/07/07 10:00:00";

describe("getExpenseForm", () => {
  it("セッションの中身が消えた 500 (InitializeCulture) はセッション切れにする", async () => {
    const lost = new Response("ArgumentNullException ... InitializeCulture()", { status: 500 });
    await expect(getExpenseForm(createCookieJar(), OPE_NO, START_OPE, sequenceFetch([lost]))).rejects.toBeInstanceOf(VenusSessionExpiredError);
  });

  it("編集ロック中の空ページは「給油 0 件」にせず、ロックだと分かるエラーにする", async () => {
    await expect(getExpenseForm(createCookieJar(), OPE_NO, START_OPE, sequenceFetch([html(WORK_LOCKED_HTML)]))).rejects.toThrow("編集ロック中");
  });

  it("parses fuel rows from the expense edit page", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(expenseFormHtml({ rows: 2 }))]);
    const form = await getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl);
    expect(form.opeNo).toBe(OPE_NO);
    expect(form.fuelRows).toHaveLength(2);
    expect(form.fuelRows[0]).toMatchObject({
      ctrlIndex: 0,
      supplyCategory: "1",
      supplyCategoryName: "主燃料",
      supplyStationName: "自社",
      supplyTypeName: "軽油",
      quantity: "100.0", // 補給量は小数第 1 位表記に整形する
    });
  });

  it("ClientInit マスタも同じ応答から抽出して返す", async () => {
    const jar = createCookieJar();
    const pageHtml = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${fuelDisplayRowHtml(0)}
    </form>${clientInitScript(KUBUN)}</body></html>`;
    const fetchImpl = sequenceFetch([html(pageHtml)]);
    const form = await getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl);
    expect(form.masters.supplyCategory["3"]).toBe("消耗品");
    expect(form.masters.fuelType["1"]).toBe("軽油");
  });

  it("補給量を小数第 1 位に整形する (35.5 はそのまま / 非数値・空は素通し)", async () => {
    const jar = createCookieJar();
    const rows = [
      fuelDisplayRowHtml(0, { quantity: "40" }),
      fuelDisplayRowHtml(1, { quantity: "35.5" }),
      fuelDisplayRowHtml(2, { quantity: "" }),
      fuelDisplayRowHtml(3, { quantity: "不明" }),
    ].join("\n");
    const pageHtml = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${rows}
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(pageHtml)]);
    const form = await getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl);
    expect(form.fuelRows.map((r) => r.quantity)).toEqual(["40.0", "35.5", "", "不明"]);
  });

  it("rejects malformed OpeNo / StartOpe", async () => {
    const jar = createCookieJar();
    await expect(getExpenseForm(jar, "bad", START_OPE)).rejects.toThrow(ReportParamError);
    await expect(getExpenseForm(jar, OPE_NO, "bad")).rejects.toThrow(ReportParamError);
  });

  it("throws on non-ok GET", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([status(500)]);
    await expect(getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(TheearthClientError);
  });

  it("throws VenusSessionExpiredError on login redirect", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(LOGIN_REDIRECT_HTML)]);
    await expect(getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(VenusSessionExpiredError);
  });

  it("accepts zero fuel rows when __VIEWSTATE is present (no fuel this trip)", async () => {
    const jar = createCookieJar();
    const emptyHtml = `<html><body><form><input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" /></form></body></html>`;
    const fetchImpl = sequenceFetch([html(emptyHtml)]);
    const form = await getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl);
    expect(form.fuelRows).toHaveLength(0);
  });

  it("throws when the page has neither fuel rows nor __VIEWSTATE (unexpected structure)", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html("<html><body>何か違うページ</body></html>")]);
    await expect(getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(TheearthClientError);
  });

  it("defaults a missing field to an empty string instead of throwing", async () => {
    const jar = createCookieJar();
    const missingNameHtml = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${fuelDisplayRowHtml(0, { categoryName: null })}
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(missingNameHtml)]);
    const form = await getExpenseForm(jar, OPE_NO, START_OPE, fetchImpl);
    expect(form.fuelRows[0]?.supplyCategoryName).toBe("");
  });
});

// 実機 (cdp-pair, 2026-07-08) の ClientInit マスタ文字列の代表サブセット。
// 項目区切り `,`・グループ区切り `/n` (リテラル)・`-1` 見出し・給油無関係キー
// (TOLLSETUKB) をすべて含む。
const KUBUN =
  "ADDITIVCLS:-1:添加剤種別,ADDITIVCLS:0:なし,ADDITIVCLS:1:Adblue" +
  "/nFUELTYPE:-1:燃料種別,FUELTYPE:1:軽油,FUELTYPE:2:ガソリン,FUELTYPE:3:LNG,FUELTYPE:4:電気" +
  "/nSUPPLYCTGRY:-1:給油点検分類,SUPPLYCTGRY:1:主燃料,SUPPLYCTGRY:2:主添加剤,SUPPLYCTGRY:3:消耗品,SUPPLYCTGRY:4:副燃料,SUPPLYCTGRY:5:副添加剤" +
  "/nTOLLSETUKB:-1:料金精算区分,TOLLSETUKB:0:コーポレート" +
  "/nCONSUMABLE:1:オイル" +
  "/nPUTGASKB:1:自社,PUTGASKB:2:吉田石油,PUTGASKB:3:西日本F";

function clientInitScript(kubun: string): string {
  return `<script type="text/javascript">//<![CDATA[\nClientInit('', '', '${kubun}', '', '編集_削除_新規_未登録のコードです。');\n//]]></` + `script>`;
}

describe("parseExpenseMasters", () => {
  it("ClientInit の kubun を enum キー別 code→name に分解する (実機 _Enum と同じ形)", () => {
    const masters = parseExpenseMasters(`<html><body>${clientInitScript(KUBUN)}</body></html>`);
    // 分類 (SUPPLYCTGRY): -1 見出しは落とす
    expect(masters.supplyCategory).toEqual({
      "1": "主燃料",
      "2": "主添加剤",
      "3": "消耗品",
      "4": "副燃料",
      "5": "副添加剤",
    });
    // 区分 (PUTGASKB)
    expect(masters.supplyStation).toEqual({ "1": "自社", "2": "吉田石油", "3": "西日本F" });
    // 種別マスタ 3 種
    expect(masters.fuelType).toEqual({ "1": "軽油", "2": "ガソリン", "3": "LNG", "4": "電気" });
    // ADDITIVCLS は code 0 (なし) を含む 0 始まり
    expect(masters.additive).toEqual({ "0": "なし", "1": "Adblue" });
    expect(masters.consumable).toEqual({ "1": "オイル" });
  });

  it("ClientInit が無い応答 (cold GET / 給油 0 件) では全マップ空", () => {
    const masters = parseExpenseMasters("<html><body><form></form></body></html>");
    expect(masters).toEqual({
      supplyCategory: {},
      supplyStation: {},
      fuelType: {},
      additive: {},
      consumable: {},
    });
  });

  it("3 パート未満の壊れた項目は無視する (name 欠落等)", () => {
    // "SUPPLYCTGRY:9" は code のみで name が無い (2 パート) → 落とす
    const masters = parseExpenseMasters(
      `<html>${clientInitScript("SUPPLYCTGRY:9/nSUPPLYCTGRY:1:主燃料")}</html>`,
    );
    expect(masters.supplyCategory).toEqual({ "1": "主燃料" });
  });
});

describe("extractLstFuelTextInputs", () => {
  it("lstFuel の text 入力だけを name→value で抽出する (Refs #199)", () => {
    const html = `
      <input type="text" name="lstFuel$ctrl0$etxtOperationNo" value="2607060510" />
      <input type="text" name="lstFuel$ctrl0$etxtSubNo" value="1" />
      <input type="text" id="q" name="lstFuel$ctrl0$etxtQuantuty" value="100" />
      <input type="text" name="lstFuel$ctrl1$itxtQuantuty" />            <!-- value 属性なし → "" -->
      <input type="hidden" name="lstFuel$ctrl0$etxtHidden" value="x" />  <!-- text でない → 除外 -->
      <input type="submit" name="lstFuel$ctrl0$btnUpdateButton" value="" /> <!-- text でない → 除外 -->
      <input type="text" name="lstTollRoad$ctrl0$etxtFoo" value="9" />   <!-- lstFuel 以外 → 除外 -->
      <input type="text" value="noname" />                              <!-- name 無し → 除外 -->
    `;
    expect(extractLstFuelTextInputs(html)).toEqual({
      "lstFuel$ctrl0$etxtOperationNo": "2607060510",
      "lstFuel$ctrl0$etxtSubNo": "1",
      "lstFuel$ctrl0$etxtQuantuty": "100",
      "lstFuel$ctrl1$itxtQuantuty": "",
    });
  });
});

describe("saveFuelRow", () => {
  const baseParams = {
    opeNo: OPE_NO,
    startOpe: START_OPE,
    ctrlIndex: 0,
    supplyCategory: "2",
    supplyStation: "2",
    supplyType: "20",
    dateTime: "26/07/07 12:00",
    quantity: "40",
  };

  it("saves the edited row and returns the refreshed rows", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      html(expenseFormHtml({ rows: 2 })),
      html(fuelEditModeHtml(0)),
      html(expenseFormHtml({ rows: 2 })),
    ]);
    const result = await saveFuelRow(jar, baseParams, fetchImpl);
    expect(result.fuelRows).toHaveLength(2);
  });

  it("更新 POST に編集行の全 etxt (OperationNo/SubNo/OldDateTime 含む) を送り、編集値で上書きする (Refs #199)", async () => {
    const jar = createCookieJar();
    const bodies: string[] = [];
    const responses = [
      html(expenseFormHtml({ rows: 1 })),
      html(fuelEditModeHtml(0)),
      html(expenseFormHtml({ rows: 1 })),
    ];
    let call = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init?.body) bodies.push(String(init.body));
      return responses[call++]!;
    };
    await saveFuelRow(jar, baseParams, fetchImpl);
    const updateBody = new URLSearchParams(bodies[1]); // 2 回目の POST = 更新
    // 欠落していた等の全 etxt が現在値で送られる (FormatException 回避の要)
    expect(updateBody.get("lstFuel$ctrl0$etxtOperationNo")).toBe("26070605100100000040");
    expect(updateBody.get("lstFuel$ctrl0$etxtSubNo")).toBe("1");
    expect(updateBody.get("lstFuel$ctrl0$etxtOldDateTime")).toBe("2026/07/07 10:29:07");
    // 対象行の編集対象フィールドは params の新値で上書き
    expect(updateBody.get("lstFuel$ctrl0$etxtSupplyCategory")).toBe("2");
    expect(updateBody.get("lstFuel$ctrl0$etxtDateTime")).toBe("26/07/07 12:00");
    expect(updateBody.get("lstFuel$ctrl0$etxtQuantuty")).toBe("40");
  });

  it("rejects malformed OpeNo / StartOpe", async () => {
    const jar = createCookieJar();
    await expect(saveFuelRow(jar, { ...baseParams, opeNo: "bad" })).rejects.toThrow(ReportParamError);
    await expect(saveFuelRow(jar, { ...baseParams, startOpe: "bad" })).rejects.toThrow(ReportParamError);
  });

  it("throws on non-ok GET / login redirect on GET", async () => {
    const jar1 = createCookieJar();
    await expect(saveFuelRow(jar1, baseParams, sequenceFetch([status(500)]))).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      saveFuelRow(jar2, baseParams, sequenceFetch([html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("rejects an unknown ctrlIndex", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(expenseFormHtml({ rows: 1 }))]);
    await expect(saveFuelRow(jar, { ...baseParams, ctrlIndex: 9 }, fetchImpl)).rejects.toThrow(ReportParamError);
  });

  it("throws when the edit button is missing", async () => {
    const jar = createCookieJar();
    const noButtonHtml = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${fuelDisplayRowHtml(0, { editButton: false })}
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(noButtonHtml)]);
    await expect(saveFuelRow(jar, baseParams, fetchImpl)).rejects.toThrow(TheearthClientError);
  });

  it("throws on non-ok POST / login redirect on the edit-start POST", async () => {
    const jar1 = createCookieJar();
    await expect(
      saveFuelRow(jar1, baseParams, sequenceFetch([html(expenseFormHtml({ rows: 1 })), status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      saveFuelRow(jar2, baseParams, sequenceFetch([html(expenseFormHtml({ rows: 1 })), html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("500 応答の ASP.NET エラー詳細をエラーメッセージに含める (調査用、Refs #199)", async () => {
    // <title> のある ASP.NET エラーページ → title を要約に採用
    const jar1 = createCookieJar();
    const aspErr = new Response(
      "<html><head><title>Runtime Error</title></head><body>Server Error in '/' Application.</body></html>",
      { status: 500, headers: { "content-type": "text/html" } },
    );
    await expect(
      saveFuelRow(jar1, baseParams, sequenceFetch([html(expenseFormHtml({ rows: 1 })), aspErr])),
    ).rejects.toThrow(/POST が HTTP 500 を返しました — Runtime Error/);
  });

  it("500 応答の本文が空なら詳細サフィックスを付けない (調査用)", async () => {
    const jar = createCookieJar();
    const emptyErr = new Response("", { status: 500 });
    await expect(
      saveFuelRow(jar, baseParams, sequenceFetch([html(expenseFormHtml({ rows: 1 })), emptyErr])),
    ).rejects.toThrow(/^POST が HTTP 500 を返しました$/);
  });

  it("500 応答本文が title 無し・長文なら 200 字で切り詰める (調査用)", async () => {
    const jar = createCookieJar();
    const longBody = new Response("x".repeat(500), { status: 500 });
    let caught: unknown;
    await saveFuelRow(jar, baseParams, sequenceFetch([html(expenseFormHtml({ rows: 1 })), longBody])).catch(
      (e: unknown) => {
        caught = e;
      },
    );
    const message = (caught as Error).message;
    expect(message).toContain("…");
    expect(message).toContain("x".repeat(200));
    expect(message).not.toContain("x".repeat(201));
  });

  it("throws when the edit-start response indicates a concurrent-edit conflict", async () => {
    const jar = createCookieJar();
    const conflictHtml = `<html><body>他ユーザー編集中のため処理を中止しました。</body></html>`;
    const fetchImpl = sequenceFetch([html(expenseFormHtml({ rows: 1 })), html(conflictHtml)]);
    await expect(saveFuelRow(jar, baseParams, fetchImpl)).rejects.toThrow(/他ユーザー/);
  });

  it("throws when the update button is missing (edit-start postback didn't enter edit mode)", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      html(expenseFormHtml({ rows: 1 })),
      html(fuelEditModeHtml(0, { updateButton: false })),
    ]);
    await expect(saveFuelRow(jar, baseParams, fetchImpl)).rejects.toThrow(TheearthClientError);
  });

  it("skips writing a field whose element is missing from the edit response (defensive, doesn't throw)", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      html(expenseFormHtml({ rows: 1 })),
      html(fuelEditModeHtml(0, { quantity: null })),
      html(expenseFormHtml({ rows: 1 })),
    ]);
    const result = await saveFuelRow(jar, baseParams, fetchImpl);
    expect(result.fuelRows).toHaveLength(1);
  });

  it("throws on non-ok POST / login redirect on the update POST", async () => {
    const jar1 = createCookieJar();
    await expect(
      saveFuelRow(
        jar1, baseParams,
        sequenceFetch([html(expenseFormHtml({ rows: 1 })), html(fuelEditModeHtml(0)), status(500)]),
      ),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      saveFuelRow(
        jar2, baseParams,
        sequenceFetch([html(expenseFormHtml({ rows: 1 })), html(fuelEditModeHtml(0)), html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws when the update response indicates a concurrent-edit conflict", async () => {
    const jar = createCookieJar();
    const conflictHtml = `<html><body>他ユーザー編集中のため処理を中止しました。</body></html>`;
    const fetchImpl = sequenceFetch([html(expenseFormHtml({ rows: 1 })), html(fuelEditModeHtml(0)), html(conflictHtml)]);
    await expect(saveFuelRow(jar, baseParams, fetchImpl)).rejects.toThrow(/他ユーザー/);
  });
});

describe("recalculateExpense", () => {
  it("succeeds and reports linkSysEnabled=true after recalculation", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(expenseFormHtml({ rows: 1, linkSysDisabled: false, recalculated: true })),
    ]);
    const result = await recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.linkSysEnabled).toBe(true);
    expect(result.unlocked).toBe(true);
  });

  it("reports linkSysEnabled=false when the button is still disabled", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(expenseFormHtml({ rows: 1, linkSysDisabled: true, recalculated: true })),
    ]);
    const result = await recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.linkSysEnabled).toBe(false);
  });

  it("reports linkSysEnabled=false when the button tag is absent entirely", async () => {
    const jar = createCookieJar();
    const noLinkSysHtml = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      <input type="submit" id="btnScore" name="btnScore" value="評価点再集計" />
      再集計が終了しました。
    </form></body></html>`;
    const fetchImpl = sequenceFetch([...unlockResponses(), html(expenseFormHtml({ rows: 1 })), html(noLinkSysHtml)]);
    const result = await recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.linkSysEnabled).toBe(false);
  });

  it("falls back to a default label when the score button has no value attribute", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1, scoreButtonNoValue: true })),
      html(expenseFormHtml({ rows: 1, recalculated: true })),
    ]);
    const result = await recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.linkSysEnabled).toBe(false);
  });

  it("throws the unlock guidance (backstop) when the lock is still returned even after the unconditional unlock (Refs #633-23)", async () => {
    // ロック中は lstFuel を含まない空ページが返る (F-DES1013 と同型、
    // theearth-venus skill「URL 直接遷移 (F-DES1011/1012/1013 共通)」節)。
    // 無条件 unlockOperation の後もなお返るなら残骸ではなく本物の競合。
    const jar = createCookieJar();
    await expect(
      recalculateExpense(jar, OPE_NO, START_OPE, sequenceFetch([...unlockResponses(), html(WORK_LOCKED_HTML)])),
    ).rejects.toThrow(/編集ロック中|編集制御解除/);
  });

  it("rejects malformed OpeNo / StartOpe", async () => {
    const jar = createCookieJar();
    await expect(recalculateExpense(jar, "bad", START_OPE)).rejects.toThrow(ReportParamError);
    await expect(recalculateExpense(jar, OPE_NO, "bad")).rejects.toThrow(ReportParamError);
  });

  it("throws on non-ok GET / login redirect on GET", async () => {
    const jar1 = createCookieJar();
    await expect(
      recalculateExpense(jar1, OPE_NO, START_OPE, sequenceFetch([...unlockResponses(), status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      recalculateExpense(jar2, OPE_NO, START_OPE, sequenceFetch([...unlockResponses(), html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws when the score button is missing", async () => {
    const jar = createCookieJar();
    const noButtonHtml = `<html><body><form><input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" /></form></body></html>`;
    const fetchImpl = sequenceFetch([...unlockResponses(), html(noButtonHtml)]);
    await expect(recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(TheearthClientError);
  });

  it("throws on non-ok POST / login redirect on POST", async () => {
    const jar1 = createCookieJar();
    await expect(
      recalculateExpense(
        jar1, OPE_NO, START_OPE,
        sequenceFetch([...unlockResponses(), html(expenseFormHtml({ rows: 1 })), status(500)]),
      ),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      recalculateExpense(
        jar2,
        OPE_NO,
        START_OPE,
        sequenceFetch([...unlockResponses(), html(expenseFormHtml({ rows: 1 })), html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws on concurrent-edit conflict", async () => {
    const jar = createCookieJar();
    const conflictHtml = `<html><body>他ユーザー編集中のため処理を中止しました。</body></html>`;
    const fetchImpl = sequenceFetch([...unlockResponses(), html(expenseFormHtml({ rows: 1 })), html(conflictHtml)]);
    await expect(recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(/他ユーザー/);
  });

  it("throws when the completion message is missing", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(expenseFormHtml({ rows: 1 })),
    ]);
    await expect(recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(/再集計が終了しました/);
  });
});

describe("startSystemLink", () => {
  // btnLinkSys postback (連動) の応答。conflict / 成功文言有無 / btnLinkSys の value を制御。
  const linkResponseHtml = (v: { linkedMsg?: boolean; conflict?: boolean } = {}): string =>
    `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-LINK" />
      ${v.conflict ? "他ユーザー編集中のため処理を中止しました。" : ""}
      ${v.linkedMsg === false ? "" : "<div>システム連動を開始しました。</div>"}
    </form></body></html>`;
  // btnScore postback 後の応答 (再集計完了 + btnLinkSys enable、value 制御可)。
  const recalcedHtml = (v: { linkSysValue?: string } = {}): string =>
    `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-EDIT" />
      <input type="submit" id="btnScore" name="btnScore" value="評価点再集計" />
      <input type="submit" id="btnLinkSys" name="btnLinkSys" value="${v.linkSysValue ?? "システム連動開始"}" class="ButtonCrimson" />
      再集計が終了しました。
    </form></body></html>`;

  it("recalc → btnLinkSys 連鎖で連動し linked=true を返す", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(recalcedHtml()),
      html(linkResponseHtml({ linkedMsg: true })),
    ]);
    const res = await startSystemLink(jar, OPE_NO, START_OPE, fetchImpl);
    expect(res).toMatchObject({ linked: true, recalcConfirmed: true, linkSysWasEnabled: true });
  });

  it("連動応答に成功文言が無ければ linked=false + message を返す", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(recalcedHtml({ linkSysValue: "" })), // btnLinkSys value 空 → ラベル fallback を通す
      html(linkResponseHtml({ linkedMsg: false })),
    ]);
    const res = await startSystemLink(jar, OPE_NO, START_OPE, fetchImpl);
    expect(res.linked).toBe(false);
  });

  it("btnScore の value 無しでもラベル fallback で連鎖する", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1, scoreButtonNoValue: true })),
      html(recalcedHtml()),
      html(linkResponseHtml({ linkedMsg: true })),
    ]);
    const res = await startSystemLink(jar, OPE_NO, START_OPE, fetchImpl);
    expect(res.linked).toBe(true);
  });

  it("rejects malformed OpeNo / StartOpe", async () => {
    const jar = createCookieJar();
    await expect(startSystemLink(jar, "bad", START_OPE)).rejects.toThrow(ReportParamError);
    await expect(startSystemLink(jar, OPE_NO, "bad")).rejects.toThrow(ReportParamError);
  });

  it("throws on non-ok GET / login redirect on GET", async () => {
    const jar1 = createCookieJar();
    await expect(
      startSystemLink(jar1, OPE_NO, START_OPE, sequenceFetch([...unlockResponses(), status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      startSystemLink(jar2, OPE_NO, START_OPE, sequenceFetch([...unlockResponses(), html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws when btnScore is missing", async () => {
    const jar = createCookieJar();
    const noScoreHtml = `<html><body><form><input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" /></form></body></html>`;
    await expect(
      startSystemLink(jar, OPE_NO, START_OPE, sequenceFetch([...unlockResponses(), html(noScoreHtml)])),
    ).rejects.toThrow(TheearthClientError);
  });

  it("throws when the recalc completion message is missing (連動の前提)", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(expenseFormHtml({ rows: 1 })),
    ]);
    await expect(startSystemLink(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(/再集計/);
  });

  it("throws when btnLinkSys is absent after recalc", async () => {
    const jar = createCookieJar();
    const noLinkSysHtml = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      <input type="submit" id="btnScore" name="btnScore" value="評価点再集計" />
      再集計が終了しました。
    </form></body></html>`;
    await expect(
      startSystemLink(
        jar,
        OPE_NO,
        START_OPE,
        sequenceFetch([...unlockResponses(), html(expenseFormHtml({ rows: 1 })), html(noLinkSysHtml)]),
      ),
    ).rejects.toThrow(/btnLinkSys|見つかりません/);
  });

  it("throws when btnLinkSys is still disabled after recalc", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(expenseFormHtml({ rows: 1, linkSysDisabled: true, recalculated: true })),
    ]);
    await expect(startSystemLink(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(/有効になりませんでした/);
  });

  it("throws on concurrent-edit conflict during recalc", async () => {
    const jar = createCookieJar();
    const conflictHtml = `<html><body>他ユーザー編集中のため処理を中止しました。</body></html>`;
    await expect(
      startSystemLink(
        jar,
        OPE_NO,
        START_OPE,
        sequenceFetch([...unlockResponses(), html(expenseFormHtml({ rows: 1 })), html(conflictHtml)]),
      ),
    ).rejects.toThrow(/編集中のため/);
  });

  it("throws on concurrent-edit conflict during link postback", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(expenseFormHtml({ rows: 1 })),
      html(recalcedHtml()),
      html(linkResponseHtml({ conflict: true })),
    ]);
    await expect(startSystemLink(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(/編集中のため/);
  });
});

describe("unlockOperation", () => {
  // 実 DOM 構造 (cdp-pair 実機確認、Refs #183、2026-07-08): `MainContent_` prefix は
  // 無い。対象行が一覧に現在表示されている必要は無く、txtOperationNo/
  // txtStartDateTime に対象値を直接書いて送れば解除できる (実機確認済み)。
  function unlockListHtml(opts: {
    withButton?: boolean;
    buttonNoValue?: boolean;
    withHiddenFields?: boolean;
  } = {}): string {
    const hiddenFields = opts.withHiddenFields === false
      ? ""
      : `
        <input type="text" id="txtOperationNo" name="ctl00$MainContent$txtOperationNo" class="none" />
        <input type="text" id="txtStartDateTime" name="ctl00$MainContent$txtStartDateTime" class="none" />
        <input type="text" id="txtIndex" name="ctl00$MainContent$txtIndex" class="none" />
        <input type="text" id="txtCurrentID" name="ctl00$MainContent$txtCurrentID" class="none" />
      `;
    const buttonValueAttr = opts.buttonNoValue ? "" : ' value="編集制御解除"';
    const button = opts.withButton === false
      ? ""
      : `<input type="submit" id="btnInitialize" name="ctl00$MainContent$btnInitialize"${buttonValueAttr} />`;
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${hiddenFields}
      ${button}
    </form></body></html>`;
  }

  it("unlocks the target operation", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(unlockListHtml()), html(unlockListHtml())]);
    await expect(
      unlockOperation(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl),
    ).resolves.toBeUndefined();
  });

  it("serializes the full form so ddlRowCount is not reset by the unlock postback", async () => {
    const jar = createCookieJar();
    const pageHtml = unlockListHtml().replace(
      "</form>",
      `<select id="ddlRowCount" name="ctl00$MainContent$ddlRowCount">
        <option value="10">10</option><option value="30" selected>30</option>
      </select></form>`,
    );
    let captured = "";
    let call = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      call += 1;
      if (call === 2) captured = String(init?.body ?? "");
      return html(pageHtml);
    }) as FetchLike;
    await unlockOperation(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl);
    expect(new URLSearchParams(captured).get("ctl00$MainContent$ddlRowCount")).toBe("30");
  });

  it("falls back to a default label when the button has no value attribute", async () => {
    const jar = createCookieJar();
    const noValueHtml = unlockListHtml({ buttonNoValue: true });
    const fetchImpl = sequenceFetch([html(noValueHtml), html(noValueHtml)]);
    await expect(
      unlockOperation(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl),
    ).resolves.toBeUndefined();
  });

  it("rejects malformed OpeNo / StartOpe", async () => {
    const jar = createCookieJar();
    await expect(unlockOperation(jar, { opeNo: "bad", startOpe: START_OPE })).rejects.toThrow(ReportParamError);
    await expect(unlockOperation(jar, { opeNo: OPE_NO, startOpe: "bad" })).rejects.toThrow(ReportParamError);
  });

  it("throws on non-ok GET / login redirect on GET", async () => {
    const jar1 = createCookieJar();
    await expect(
      unlockOperation(jar1, { opeNo: OPE_NO, startOpe: START_OPE }, sequenceFetch([status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      unlockOperation(jar2, { opeNo: OPE_NO, startOpe: START_OPE }, sequenceFetch([html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws when the button is missing", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(unlockListHtml({ withButton: false }))]);
    await expect(
      unlockOperation(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl),
    ).rejects.toThrow(TheearthClientError);
  });

  it("throws when the row-selection hidden fields are missing", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(unlockListHtml({ withHiddenFields: false }))]);
    await expect(
      unlockOperation(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl),
    ).rejects.toThrow(TheearthClientError);
  });

  it("throws on non-ok POST / login redirect on POST", async () => {
    const jar1 = createCookieJar();
    await expect(
      unlockOperation(jar1, { opeNo: OPE_NO, startOpe: START_OPE }, sequenceFetch([html(unlockListHtml()), status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      unlockOperation(
        jar2, { opeNo: OPE_NO, startOpe: START_OPE },
        sequenceFetch([html(unlockListHtml()), html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });
});

describe("verifyReadNoDescending", () => {
  function configHtml(opts: { orderValue?: string; descending?: boolean; noOrderSelect?: boolean; noSelectedOption?: boolean } = {}): string {
    if (opts.noOrderSelect) {
      return `<html><body>表示条件指定 (想定外の構造)</body></html>`;
    }
    const options = opts.noSelectedOption
      ? `<option value="OperationDate">運行日</option><option value="ReadNo">読取日</option>`
      : `<option value="OperationDate">運行日</option><option value="${opts.orderValue ?? "ReadNo"}" selected>選択中</option>`;
    const radio = opts.descending === false
      ? `<input type="radio" id="MainContent_rdoUpOrder0" name="rdo0" value="Up" checked="checked" />
         <input type="radio" id="MainContent_rdoDwOrder0" name="rdo0" value="Down" />`
      : `<input type="radio" id="MainContent_rdoUpOrder0" name="rdo0" value="Up" />
         <input type="radio" id="MainContent_rdoDwOrder0" name="rdo0" value="Down" checked="checked" />`;
    return `<html><body><form>
      <select id="MainContent_ddlOrder0" name="ctl00$MainContent$ddlOrder0">${options}</select>
      ${radio}
    </form></body></html>`;
  }

  it("returns true when ReadNo + descending", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(configHtml())]);
    await expect(verifyReadNoDescending(jar, fetchImpl)).resolves.toBe(true);
  });

  it("returns false when the sort key isn't ReadNo", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(configHtml({ orderValue: "OperationDate" }))]);
    await expect(verifyReadNoDescending(jar, fetchImpl)).resolves.toBe(false);
  });

  it("returns false when sorted ascending", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(configHtml({ descending: false }))]);
    await expect(verifyReadNoDescending(jar, fetchImpl)).resolves.toBe(false);
  });

  it("returns false when the <select> itself is missing (no selected option value)", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(configHtml({ noOrderSelect: true }))]);
    await expect(verifyReadNoDescending(jar, fetchImpl)).resolves.toBe(false);
  });

  it("returns false when no <option> is marked selected", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(configHtml({ noSelectedOption: true }))]);
    await expect(verifyReadNoDescending(jar, fetchImpl)).resolves.toBe(false);
  });

  it("returns false when the selected option has no value attribute", async () => {
    const jar = createCookieJar();
    const noValueHtml = `<html><body><form>
      <select id="MainContent_ddlOrder0" name="x"><option selected>読取日</option></select>
      <input type="radio" id="MainContent_rdoDwOrder0" name="rdo0" checked="checked" />
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(noValueHtml)]);
    await expect(verifyReadNoDescending(jar, fetchImpl)).resolves.toBe(false);
  });

  it("throws on non-ok GET / login redirect on GET", async () => {
    const jar1 = createCookieJar();
    await expect(verifyReadNoDescending(jar1, sequenceFetch([status(500)]))).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      verifyReadNoDescending(jar2, sequenceFetch([html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });
});

describe("withVehicleNarrow", () => {
  const range = { from: "1000", to: "1000" };

  // F-DES1010 (親一覧ページ)。btnUpdate + select (full form 直列化の検証用) を持つ。
  function operationListHtml(opts: { missingBtnUpdate?: boolean } = {}): string {
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-DES" />
      <select id="MainContent_ddlRowCount" name="ctl00$MainContent$ddlRowCount">
        <option value="10">10</option><option value="30" selected>30</option>
      </select>
      ${opts.missingBtnUpdate ? "" : `<input type="submit" id="btnUpdate" name="ctl00$MainContent$btnUpdate" value="更新" />`}
    </form></body></html>`;
  }

  function displayConfigHtml(opts: { sVehicle?: string; eVehicle?: string; missingVehicleFields?: boolean; missingBtnOK?: boolean } = {}): string {
    if (opts.missingVehicleFields) {
      return `<html><body><form>
        <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-GOS" />
      </form></body></html>`;
    }
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-GOS" />
      <input type="text" id="txtSDriver" name="txtSDriver" value="baseline-driver" />
      <input type="text" id="txtEDriver" name="txtEDriver" value="" />
      <input type="text" id="txtSVehicle" name="txtSVehicle" value="${opts.sVehicle ?? ""}" />
      <input type="text" id="txtEVehicle" name="txtEVehicle" value="${opts.eVehicle ?? ""}" />
      <select id="ddlOrder0" name="ddlOrder0"><option value="ReadNo" selected>読取日</option><option value="OperationDate">運行日</option></select>
      ${opts.missingBtnOK ? "" : `<input type="submit" id="btnOK" name="btnOK" value="適用" />`}
    </form></body></html>`;
  }

  /** 成功系の標準 fetch モック: GET DES → GET GOS → POST 適用 → POST btnUpdate →
   * POST 復元 の順で応答し、POST body を capture する。 */
  function narrowFetchMock(opts: { gosHtml?: string; desHtml?: string; firstPage?: string } = {}) {
    const bodies: string[] = [];
    let call = 0;
    const fetchImpl = (async (_url, init) => {
      call += 1;
      if (call === 1) return html(opts.desHtml ?? operationListHtml());
      if (call === 2) return html(opts.gosHtml ?? displayConfigHtml());
      bodies.push(String(init?.body ?? ""));
      if (call === 4) return html(opts.firstPage ?? "first-page-html");
      return html("applied");
    }) as FetchLike;
    return { fetchImpl, bodies };
  }

  it("applies a driver CD range via txtSDriver/txtEDriver and restores the originals", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock({});
    await withDisplayNarrow(jar, { driver: { from: "1732", to: "1732" } }, async () => undefined, fetchImpl);
    const applyBody = new URLSearchParams(bodies[0]);
    expect(applyBody.get("txtSDriver")).toBe("1732");
    expect(applyBody.get("txtEDriver")).toBe("1732");
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("txtSDriver")).toBe("baseline-driver");
    expect(restoreBody.get("txtEDriver")).toBe("");
  });

  it("rejects a non-numeric driver CD before making any request", async () => {
    const jar = createCookieJar();
    await expect(
      withDisplayNarrow(jar, { driver: { from: "abc", to: "1732" } }, async () => "x", sequenceFetch([])),
    ).rejects.toThrow(ReportParamError);
    await expect(
      withDisplayNarrow(jar, { driver: { from: "1732", to: "123456789" } }, async () => "x", sequenceFetch([])),
    ).rejects.toThrow(ReportParamError);
  });

  it("loud-fails when the driver narrow fields are missing from the config page", async () => {
    const jar = createCookieJar();
    const { fetchImpl } = narrowFetchMock({ gosHtml: displayConfigHtml({ missingVehicleFields: true }) });
    await expect(
      withDisplayNarrow(jar, { driver: { from: "1732", to: "1732" } }, async () => "x", fetchImpl),
    ).rejects.toThrow("txtSDriver");
  });

  it("bumps ddlRowCount to 30 in the btnUpdate postback when a 30 option exists", async () => {
    const jar = createCookieJar();
    const des = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-DES" />
      <select id="MainContent_ddlRowCount" name="ctl00$MainContent$ddlRowCount">
        <option value="10" selected>10</option><option value="30">30</option>
      </select>
      <input type="submit" id="btnUpdate" name="ctl00$MainContent$btnUpdate" value="更新" />
    </form></body></html>`;
    const { fetchImpl, bodies } = narrowFetchMock({ desHtml: des });
    await withVehicleNarrow(jar, range, async () => undefined, fetchImpl);
    // 部分 POST 事故で 10 に落ちて残留した表示件数を、btnUpdate のついでに 30 へ復旧する
    const updateBody = new URLSearchParams(bodies[1]);
    expect(updateBody.get("ctl00$MainContent$ddlRowCount")).toBe("30");
  });

  it("leaves ddlRowCount untouched when the page has no 30 option", async () => {
    const jar = createCookieJar();
    const des = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-DES" />
      <select id="MainContent_ddlRowCount" name="ctl00$MainContent$ddlRowCount">
        <option value="10" selected>10</option><option value="20">20</option>
      </select>
      <input type="submit" id="btnUpdate" name="ctl00$MainContent$btnUpdate" value="更新" />
    </form></body></html>`;
    const { fetchImpl, bodies } = narrowFetchMock({ desHtml: des });
    await withVehicleNarrow(jar, range, async () => undefined, fetchImpl);
    const updateBody = new URLSearchParams(bodies[1]);
    expect(updateBody.get("ctl00$MainContent$ddlRowCount")).toBe("10");
  });

  it("ignores a row-count select without a name attribute", async () => {
    const jar = createCookieJar();
    const des = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-DES" />
      <select id="MainContent_ddlRowCount"><option value="10" selected>10</option><option value="30">30</option></select>
      <input type="submit" id="btnUpdate" name="ctl00$MainContent$btnUpdate" value="更新" />
    </form></body></html>`;
    const { fetchImpl, bodies } = narrowFetchMock({ desHtml: des });
    await withVehicleNarrow(jar, range, async () => undefined, fetchImpl);
    const updateBody = new URLSearchParams(bodies[1]);
    expect([...updateBody.keys()].some(k => k.includes("ddlRowCount"))).toBe(false);
  });

  it("rejects a non-numeric or over-length vehicle CD before making any request", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([]);
    await expect(
      withVehicleNarrow(jar, { from: "abc", to: "1000" }, async () => "ok", fetchImpl),
    ).rejects.toThrow(ReportParamError);
    await expect(
      withVehicleNarrow(jar, { from: "1000", to: "123456789" }, async () => "ok", fetchImpl),
    ).rejects.toThrow(ReportParamError);
  });

  it("applies via btnOK, refreshes via full-form btnUpdate, passes the filtered first page to fn, then restores", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock({ firstPage: "<html>filtered-first-page</html>" });

    const seen: { jar?: unknown; firstPageHtml?: string } = {};
    const result = await withVehicleNarrow(
      jar,
      range,
      async (innerJar, firstPageHtml) => {
        seen.jar = innerJar;
        seen.firstPageHtml = firstPageHtml;
        return "fn-result";
      },
      fetchImpl,
    );

    expect(result).toBe("fn-result");
    expect(seen.jar).toBe(jar);
    // fn は btnUpdate 応答 (絞込反映済み 1 ページ目) を受け取る
    expect(seen.firstPageHtml).toBe("<html>filtered-first-page</html>");
    expect(bodies).toHaveLength(3);

    // 適用 POST: GOS の full form + 車輌CD range + btnOK (lnkSaveCategory ではない)
    const applyBody = new URLSearchParams(bodies[0]);
    expect(applyBody.get("txtSVehicle")).toBe("1000");
    expect(applyBody.get("txtEVehicle")).toBe("1000");
    expect(applyBody.get("txtSDriver")).toBe("baseline-driver");
    expect(applyBody.get("__VIEWSTATE")).toBe("VS-GOS");
    expect(applyBody.get("btnOK")).toBe("適用");
    expect(applyBody.get("__EVENTTARGET")).toBeNull();

    // btnUpdate POST: DES の full form (select 含む) + btnUpdate
    const updateBody = new URLSearchParams(bodies[1]);
    expect(updateBody.get("__VIEWSTATE")).toBe("VS-DES");
    expect(updateBody.get("ctl00$MainContent$ddlRowCount")).toBe("30");
    expect(updateBody.get("ctl00$MainContent$btnUpdate")).toBe("更新");

    // 復元 POST: 元値 (空) を btnOK で適用し直す
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("txtSVehicle")).toBe("");
    expect(restoreBody.get("txtEVehicle")).toBe("");
    expect(restoreBody.get("btnOK")).toBe("適用");
  });

  it("restores a pre-existing non-empty vehicle range instead of blanking it", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock({ gosHtml: displayConfigHtml({ sVehicle: "500", eVehicle: "600" }) });

    await withVehicleNarrow(jar, range, async () => undefined, fetchImpl);
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("txtSVehicle")).toBe("500");
    expect(restoreBody.get("txtEVehicle")).toBe("600");
  });

  it("falls back to default button captions when btnOK/btnUpdate have no value attribute", async () => {
    const jar = createCookieJar();
    const desNoValue = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-DES" />
      <input type="submit" id="btnUpdate" name="ctl00$MainContent$btnUpdate" />
    </form></body></html>`;
    const gosNoValue = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-GOS" />
      <input type="text" id="txtSVehicle" name="txtSVehicle" value="" />
      <input type="text" id="txtEVehicle" name="txtEVehicle" value="" />
      <input type="submit" id="btnOK" name="btnOK" />
    </form></body></html>`;
    const { fetchImpl, bodies } = narrowFetchMock({ desHtml: desNoValue, gosHtml: gosNoValue });

    await withVehicleNarrow(jar, range, async () => undefined, fetchImpl);
    expect(new URLSearchParams(bodies[0]).get("btnOK")).toBe("適用");
    expect(new URLSearchParams(bodies[1]).get("ctl00$MainContent$btnUpdate")).toBe("更新");
  });

  it("restores the original range even when fn throws, then rethrows fn's error", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock();
    await expect(
      withVehicleNarrow(
        jar,
        range,
        async () => {
          throw new Error("boom");
        },
        fetchImpl,
      ),
    ).rejects.toThrow("boom");
    expect(bodies).toHaveLength(3); // 適用 + btnUpdate + 復元
  });

  it("propagates a non-ok GET / login redirect of the operation list page without touching the config", async () => {
    const jar1 = createCookieJar();
    await expect(
      withVehicleNarrow(jar1, range, async () => "x", sequenceFetch([status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      withVehicleNarrow(jar2, range, async () => "x", sequenceFetch([html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws when btnUpdate is missing, before touching the shared config", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([html(operationListHtml({ missingBtnUpdate: true }))]);
    await expect(withVehicleNarrow(jar, range, async () => "x", fetchImpl)).rejects.toThrow("btnUpdate");
  });

  it("propagates a non-ok GET / login redirect of the display config page", async () => {
    const jar1 = createCookieJar();
    await expect(
      withVehicleNarrow(jar1, range, async () => "x", sequenceFetch([html(operationListHtml()), status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      withVehicleNarrow(
        jar2, range, async () => "x", sequenceFetch([html(operationListHtml()), html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws when the vehicle narrow fields are missing from the config page", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      html(operationListHtml()),
      html(displayConfigHtml({ missingVehicleFields: true })),
    ]);
    await expect(withVehicleNarrow(jar, range, async () => "x", fetchImpl)).rejects.toThrow(
      "txtSVehicle/txtEVehicle",
    );
  });

  it("throws when the btnOK apply button is missing from the config page", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      html(operationListHtml()),
      html(displayConfigHtml({ missingBtnOK: true })),
    ]);
    await expect(withVehicleNarrow(jar, range, async () => "x", fetchImpl)).rejects.toThrow("btnOK");
  });

  it("defaults the captured original range to an empty string when serializeFormFields omits the field", async () => {
    // findFormFieldById (id 検索、type 無関係) は見つけるが serializeFormFields
    // (submit 系 type を除外) は拾わない、という食い違いを意図的に作る fixture。
    // 実ページでは起こらない想定だが、baseline[name] が undefined になる防御分岐
    // (`?? ""`) をテストするための contrived fixture。
    const jar = createCookieJar();
    const oddGos = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-GOS" />
      <input type="submit" id="txtSVehicle" name="txtSVehicle" value="999" />
      <input type="submit" id="txtEVehicle" name="txtEVehicle" value="999" />
      <input type="submit" id="btnOK" name="btnOK" value="適用" />
    </form></body></html>`;
    const { fetchImpl, bodies } = narrowFetchMock({ gosHtml: oddGos });

    await withVehicleNarrow(jar, range, async () => undefined, fetchImpl);
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("txtSVehicle")).toBe("");
    expect(restoreBody.get("txtEVehicle")).toBe("");
  });

  it("propagates a non-ok apply POST without invoking fn (config presumed unchanged)", async () => {
    const jar = createCookieJar();
    let fnCalled = false;
    const fetchImpl = sequenceFetch([html(operationListHtml()), html(displayConfigHtml()), status(500)]);
    await expect(
      withVehicleNarrow(
        jar,
        range,
        async () => {
          fnCalled = true;
          return "x";
        },
        fetchImpl,
      ),
    ).rejects.toThrow(TheearthClientError);
    expect(fnCalled).toBe(false);
  });

  it("propagates a login redirect on the apply POST", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      html(operationListHtml()),
      html(displayConfigHtml()),
      html(LOGIN_REDIRECT_HTML),
    ]);
    await expect(withVehicleNarrow(jar, range, async () => "x", fetchImpl)).rejects.toThrow(
      VenusSessionExpiredError,
    );
  });

  it("restores the config when the btnUpdate refresh fails (non-ok), then rethrows", async () => {
    const jar = createCookieJar();
    const bodies: string[] = [];
    let call = 0;
    let fnCalled = false;
    const fetchImpl = (async (_url, init) => {
      call += 1;
      if (call === 1) return html(operationListHtml());
      if (call === 2) return html(displayConfigHtml());
      bodies.push(String(init?.body ?? ""));
      if (call === 4) return status(500); // btnUpdate が失敗
      return html("applied");
    }) as FetchLike;
    await expect(
      withVehicleNarrow(
        jar,
        range,
        async () => {
          fnCalled = true;
          return "x";
        },
        fetchImpl,
      ),
    ).rejects.toThrow(/btnUpdate.*HTTP 500/);
    expect(fnCalled).toBe(false);
    // 適用済みの絞込は必ず復元される
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("txtSVehicle")).toBe("");
  });

  it("maps a login redirect on the btnUpdate refresh to VenusSessionExpiredError (after restore)", async () => {
    const jar = createCookieJar();
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return html(operationListHtml());
      if (call === 2) return html(displayConfigHtml());
      if (call === 4) return html(LOGIN_REDIRECT_HTML); // btnUpdate 応答がログイン画面
      return html("applied");
    }) as FetchLike;
    await expect(withVehicleNarrow(jar, range, async () => "x", fetchImpl)).rejects.toThrow(
      VenusSessionExpiredError,
    );
  });

  it("throws a restore-failure error (no fn-failure note) when restore fails but fn succeeded", async () => {
    const jar = createCookieJar();
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return html(operationListHtml());
      if (call === 2) return html(displayConfigHtml());
      if (call === 5) return status(500); // 復元 POST が失敗
      return html("ok");
    }) as FetchLike;
    let caught: unknown;
    try {
      await withVehicleNarrow(jar, range, async () => "ok", fetchImpl);
    }
    catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TheearthClientError);
    expect((caught as Error).message).toMatch(/戻せませんでした/);
    expect((caught as Error).message).not.toMatch(/元の処理も失敗/);
  });

  it("throws a combined restore+fn failure message when both fail", async () => {
    const jar = createCookieJar();
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return html(operationListHtml());
      if (call === 2) return html(displayConfigHtml());
      if (call === 5) return status(500); // 復元 POST が失敗
      return html("ok");
    }) as FetchLike;
    let caught: unknown;
    try {
      await withVehicleNarrow(
        jar,
        range,
        async () => {
          throw new Error("fn-boom");
        },
        fetchImpl,
      );
    }
    catch (e) {
      caught = e;
    }
    expect((caught as Error).message).toMatch(/元の処理も失敗していました: fn-boom/);
  });

  it("stringifies a non-Error thrown fn value in the combined failure message", async () => {
    const jar = createCookieJar();
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return html(operationListHtml());
      if (call === 2) return html(displayConfigHtml());
      if (call === 5) return status(500); // 復元 POST が失敗
      return html("ok");
    }) as FetchLike;
    let caught: unknown;
    try {
      await withVehicleNarrow(
        jar,
        range,
        async () => {
          // eslint-disable-next-line @typescript-eslint/no-throw-literal
          throw "plain-string-error";
        },
        fetchImpl,
      );
    }
    catch (e) {
      caught = e;
    }
    expect((caught as Error).message).toMatch(/元の処理も失敗していました: plain-string-error/);
  });

  it("stringifies a non-Error restore failure", async () => {
    const jar = createCookieJar();
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return html(operationListHtml());
      if (call === 2) return html(displayConfigHtml());
      if (call === 5) {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw "raw-restore-failure";
      }
      return html("ok");
    }) as FetchLike;
    let caught: unknown;
    try {
      await withVehicleNarrow(jar, range, async () => "ok", fetchImpl);
    }
    catch (e) {
      caught = e;
    }
    expect((caught as Error).message).toMatch(/戻せませんでした: raw-restore-failure/);
  });
});

describe("withDisplayNarrow (readDate)", () => {
  const readDate = { from: "2026/02/01 12:34", to: "2026/03/29 23:59" };

  function listHtml(): string {
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-DES" />
      <input type="submit" id="btnUpdate" name="ctl00$MainContent$btnUpdate" value="更新" />
    </form></body></html>`;
  }

  /** F-GOS0030 fixture: 条件日 2 行 (ddlSortDay1/2 + ucStartDate/ucEndDate) を持つ。
   * 実 DOM (2026-07-29 実機確認) と同じく id は `ucStartDate2_txtYear`、name は
   * `ucStartDate2$txtYear` 形式。 */
  function readDateConfigHtml(opts: {
    row1?: string;
    row2?: string;
    omitDdlSortDay2?: boolean;
    omitFieldId?: string;
    eraChecked?: boolean;
    omitEra?: boolean;
    withVehicleFields?: boolean;
  } = {}): string {
    const row1 = opts.row1 ?? "OperationDate";
    const row2 = opts.row2 ?? "ReadNo";
    const sortDay = (n: number, selected: string): string => opts.omitDdlSortDay2 && n === 2
      ? ""
      : `<select id="ddlSortDay${n}" name="ddlSortDay${n}">
          <option value="OperationDate"${selected === "OperationDate" ? " selected" : ""}>運行日</option>
          <option value="ReadNo"${selected === "ReadNo" ? " selected" : ""}>読取日</option>
        </select>`;
    const dateFields = (prefix: string, y: string, m: string, d: string): string =>
      ["txtYear", "txtMonth", "txtDay"].map((suffix, i) => opts.omitFieldId === `${prefix}_${suffix}`
        ? ""
        : `<input type="text" id="${prefix}_${suffix}" name="${prefix}$${suffix}" value="${[y, m, d][i]}" />`).join("\n")
      + (opts.omitEra
        ? ""
        : `<input type="checkbox" id="${prefix}_chkUseEra" name="${prefix}$chkUseEra"${opts.eraChecked ? ' checked="checked"' : ""} />`);
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-GOS" />
      ${sortDay(1, row1)}
      ${dateFields("ucStartDate1", "", "", "")}
      ${dateFields("ucEndDate1", "", "", "")}
      ${sortDay(2, row2)}
      ${dateFields("ucStartDate2", "26", "4", "29")}
      ${dateFields("ucEndDate2", "", "", "")}
      ${opts.withVehicleFields ? `<input type="text" id="txtSVehicle" name="txtSVehicle" value="" /><input type="text" id="txtEVehicle" name="txtEVehicle" value="" />` : ""}
      <input type="submit" id="btnOK" name="btnOK" value="適用" />
    </form></body></html>`;
  }

  /** GET DES → GET GOS → POST 適用 → POST btnUpdate → POST 復元 の応答列 +
   * POST body capture。 */
  function narrowFetchMock(gosHtml: string) {
    const bodies: string[] = [];
    let call = 0;
    const fetchImpl = (async (_url, init) => {
      call += 1;
      if (call === 1) return html(listHtml());
      if (call === 2) return html(gosHtml);
      bodies.push(String(init?.body ?? ""));
      if (call === 4) return html("first-page");
      return html("applied");
    }) as FetchLike;
    return { fetchImpl, bodies };
  }

  it("rejects when neither vehicle nor readDate is provided", async () => {
    const jar = createCookieJar();
    await expect(withDisplayNarrow(jar, {}, async () => "x", sequenceFetch([]))).rejects.toThrow(
      ReportParamError,
    );
  });

  it("rejects a malformed read-date bound before any request", async () => {
    const jar = createCookieJar();
    await expect(
      withDisplayNarrow(jar, { readDate: { from: "2026/2/1 12:34", to: readDate.to } }, async () => "x", sequenceFetch([])),
    ).rejects.toThrow(ReportParamError);
    await expect(
      withDisplayNarrow(jar, { readDate: { from: readDate.from, to: "bogus" } }, async () => "x", sequenceFetch([])),
    ).rejects.toThrow(ReportParamError);
  });

  it("overwrites the ReadNo row (row 2) with two-digit year / non-padded month+day, then restores the leftover values", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock(readDateConfigHtml());

    const result = await withDisplayNarrow(jar, { readDate }, async (_j, firstPageHtml) => firstPageHtml, fetchImpl);
    expect(result).toBe("first-page");

    const applyBody = new URLSearchParams(bodies[0]);
    expect(applyBody.get("ucStartDate2$txtYear")).toBe("26");
    expect(applyBody.get("ucStartDate2$txtMonth")).toBe("2");
    expect(applyBody.get("ucStartDate2$txtDay")).toBe("1");
    expect(applyBody.get("ucEndDate2$txtYear")).toBe("26");
    expect(applyBody.get("ucEndDate2$txtMonth")).toBe("3");
    expect(applyBody.get("ucEndDate2$txtDay")).toBe("29");
    // 和暦チェックは unchecked として送らない
    expect(applyBody.has("ucStartDate2$chkUseEra")).toBe(false);
    expect(applyBody.has("ucEndDate2$chkUseEra")).toBe(false);
    // ReadNo 行が既にあるので ddl は触らない
    expect(applyBody.get("ddlSortDay2")).toBe("ReadNo");
    expect(applyBody.get("btnOK")).toBe("適用");

    // 復元: 残留していた "26/4/29〜(空)" が書き戻される
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("ucStartDate2$txtYear")).toBe("26");
    expect(restoreBody.get("ucStartDate2$txtMonth")).toBe("4");
    expect(restoreBody.get("ucStartDate2$txtDay")).toBe("29");
    expect(restoreBody.get("ucEndDate2$txtYear")).toBe("");
    expect(restoreBody.has("ucStartDate2$chkUseEra")).toBe(false);
  });

  it("uses row 1 when ddlSortDay1 is ReadNo (row without era checkboxes)", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock(readDateConfigHtml({ row1: "ReadNo", row2: "OperationDate", omitEra: true }));

    await withDisplayNarrow(jar, { readDate }, async () => undefined, fetchImpl);
    const applyBody = new URLSearchParams(bodies[0]);
    expect(applyBody.get("ucStartDate1$txtYear")).toBe("26");
    expect(applyBody.get("ucStartDate1$txtMonth")).toBe("2");
    // 2 行目は触らない (残留値のまま送る)
    expect(applyBody.get("ucStartDate2$txtMonth")).toBe("4");
  });

  it("switches ddlSortDay2 to ReadNo when neither row is ReadNo, and restores the original selection", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock(readDateConfigHtml({ row1: "OperationDate", row2: "OperationDate" }));

    await withDisplayNarrow(jar, { readDate }, async () => undefined, fetchImpl);
    const applyBody = new URLSearchParams(bodies[0]);
    expect(applyBody.get("ddlSortDay2")).toBe("ReadNo");
    expect(applyBody.get("ucStartDate2$txtMonth")).toBe("2");
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("ddlSortDay2")).toBe("OperationDate");
  });

  it("loud-fails when no row is ReadNo and ddlSortDay2 is missing", async () => {
    const jar = createCookieJar();
    const { fetchImpl } = narrowFetchMock(readDateConfigHtml({ row1: "OperationDate", row2: "OperationDate", omitDdlSortDay2: true }));
    await expect(withDisplayNarrow(jar, { readDate }, async () => "x", fetchImpl)).rejects.toThrow(
      "ddlSortDay2",
    );
  });

  it("loud-fails when a read-date field is missing", async () => {
    const jar = createCookieJar();
    const { fetchImpl } = narrowFetchMock(readDateConfigHtml({ omitFieldId: "ucEndDate2_txtDay" }));
    await expect(withDisplayNarrow(jar, { readDate }, async () => "x", fetchImpl)).rejects.toThrow(
      "ucEndDate2_txtDay",
    );
  });

  it("unchecks a checked era checkbox for the apply and restores it as checked", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock(readDateConfigHtml({ eraChecked: true }));

    await withDisplayNarrow(jar, { readDate }, async () => undefined, fetchImpl);
    const applyBody = new URLSearchParams(bodies[0]);
    expect(applyBody.has("ucStartDate2$chkUseEra")).toBe(false);
    expect(applyBody.has("ucEndDate2$chkUseEra")).toBe(false);
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("ucStartDate2$chkUseEra")).toBe("on");
    expect(restoreBody.get("ucEndDate2$chkUseEra")).toBe("on");
  });

  it("stringifies null originals (unchecked era) in the restore-failure message", async () => {
    const jar = createCookieJar();
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return html(listHtml());
      if (call === 2) return html(readDateConfigHtml());
      if (call === 5) return status(500); // 復元 POST が失敗
      return html("ok");
    }) as FetchLike;
    let caught: unknown;
    try {
      await withDisplayNarrow(jar, { readDate }, async () => "ok", fetchImpl);
    }
    catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TheearthClientError);
    expect((caught as Error).message).toMatch(/戻せませんでした/);
    expect((caught as Error).message).toMatch(/ucStartDate2\$chkUseEra=""/);
  });

  it("combines vehicle and read-date narrowing in a single apply postback", async () => {
    const jar = createCookieJar();
    const { fetchImpl, bodies } = narrowFetchMock(readDateConfigHtml({ withVehicleFields: true }));

    await withDisplayNarrow(
      jar,
      { vehicle: { from: "6572", to: "6572" }, readDate },
      async () => undefined,
      fetchImpl,
    );
    const applyBody = new URLSearchParams(bodies[0]);
    expect(applyBody.get("txtSVehicle")).toBe("6572");
    expect(applyBody.get("txtEVehicle")).toBe("6572");
    expect(applyBody.get("ucStartDate2$txtYear")).toBe("26");
    const restoreBody = new URLSearchParams(bodies[2]);
    expect(restoreBody.get("txtSVehicle")).toBe("");
    expect(restoreBody.get("ucStartDate2$txtMonth")).toBe("4");
  });
});

// --- F-NOS3010 運行データ選択モード (単一運行 zip) fixture ---------------------
// 実 DOM 構造 (cdp-pair 実機確認、2026-07-09、Refs #203): 選択状態は CSS 非表示の
// text input (`ucDataSelect$txtOperationNo` / `txtStartDateTime`)。stage 2 で
// `ddlSystem` (連動出力形式) 等のフィールドを落とすと 22 バイトの空 ZIP が返る。

function csvSelectPageHtml(opts: {
  omit?: "rdoSelect0" | "txtOperationNo" | "txtStartDateTime" | "btnCsvSvr" | "ddlSystem";
  stage1ButtonValue?: string;
} = {}): string {
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-CSV" />
    ${opts.omit === "rdoSelect0" ? "" : `<input type="radio" id="rdoSelect0" name="ctl00$MainContent$SelectM" value="rdoSelect0" checked="checked" />`}
    <input type="radio" id="rdoSelect1" name="ctl00$MainContent$SelectM" value="rdoSelect1" />
    ${opts.omit === "txtOperationNo" ? "" : `<input type="text" id="txtOperationNo" name="ctl00$MainContent$ucDataSelect$txtOperationNo" value="" />`}
    ${opts.omit === "txtStartDateTime" ? "" : `<input type="text" id="txtStartDateTime" name="ctl00$MainContent$ucDataSelect$txtStartDateTime" value="" />`}
    ${opts.omit === "ddlSystem" ? "" : `<select name="ctl00$MainContent$ddlSystem"><option value="0">連動出力形式</option><option value="1" selected="selected">形式1</option></select>`}
    ${opts.omit === "btnCsvSvr" ? "" : `<input type="submit" id="btnCsvSvr" name="ctl00$MainContent$btnCsvSvr" value="${opts.stage1ButtonValue ?? "ダウンロード"}" />`}
  </form></body></html>`;
}

function csvConfirmPageHtml(opts: {
  omitOutput?: boolean;
  outputButtonValue?: string;
  /** 確認ページの「連動出力形式」の value (既定 "0")。null なら select ごと無い。 */
  systemValue?: string | null;
} = {}): string {
  const systemValue = opts.systemValue === undefined ? "0" : opts.systemValue;
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-CONFIRM" />
    <input type="radio" id="rdoSelect0" name="ctl00$MainContent$SelectM" value="rdoSelect0" checked="checked" />
    <input type="text" id="txtOperationNo" name="ctl00$MainContent$ucDataSelect$txtOperationNo" value="server-echo" />
    <input type="text" id="txtStartDateTime" name="ctl00$MainContent$ucDataSelect$txtStartDateTime" value="server-echo" />
    ${systemValue === null ? "" : `<select name="ctl00$MainContent$ddlSystem"><option value="${systemValue}">連動出力形式</option><option value="1" selected="selected">形式1</option></select>`}
    ${opts.omitOutput ? "" : `<input type="submit" id="btnCsvSvrOutput" name="ctl00$MainContent$btnCsvSvrOutput" value="${opts.outputButtonValue ?? "ダウンロード"}" />`}
  </form></body></html>`;
}

/** EOCD (`PK\x05\x06`) だけの 22 バイト空 ZIP (F-NOS3010 の「該当 0 件」応答の実測形)。 */
function emptyZipResponse(): Response {
  const bytes = new Uint8Array(22);
  bytes.set([0x50, 0x4b, 0x05, 0x06], 0);
  return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
}

function binaryResponse(bytes: number[], contentType: string): Response {
  return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": contentType } });
}

describe("downloadOperationCsvZip", () => {
  it("runs the 2-stage postback with full form fields and returns the zip bytes", async () => {
    const jar = createCookieJar();
    const bodies: string[] = [];
    const responses = [html(csvSelectPageHtml()), html(csvConfirmPageHtml()), zipResponse()];
    let call = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init?.body) bodies.push(String(init.body));
      return responses[call++]!;
    };
    const buf = await downloadOperationCsvZip(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl);
    expect(new Uint8Array(buf).slice(0, 4)).toEqual(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));

    const stage1 = new URLSearchParams(bodies[0]);
    expect(stage1.get("ctl00$MainContent$SelectM")).toBe("rdoSelect0"); // 運行データ選択モード
    expect(stage1.get("ctl00$MainContent$ucDataSelect$txtOperationNo")).toBe(OPE_NO);
    expect(stage1.get("ctl00$MainContent$ucDataSelect$txtStartDateTime")).toBe(START_OPE);
    expect(stage1.get("ctl00$MainContent$btnCsvSvr")).toBe("ダウンロード");
    // ★ 出力ファイル形式は select の今の値 (形式1 = "1") ではなく「連動出力形式」の value を送る
    // (Refs #1287 — 今の値のままだと zip に KUDGSIR.csv が入らない)
    expect(stage1.get("ctl00$MainContent$ddlSystem")).toBe("0");

    // stage 2: 確認ページの全フィールド (ddlSystem 含む) + 選択フィールドの明示上書き。
    // これを落とすと空 ZIP が返る (2026-07-09 実測、Refs #203)
    const stage2 = new URLSearchParams(bodies[1]);
    expect(stage2.get("ctl00$MainContent$ddlSystem")).toBe("0");
    expect(stage2.get("__VIEWSTATE")).toBe("VS-CONFIRM");
    expect(stage2.get("ctl00$MainContent$ucDataSelect$txtOperationNo")).toBe(OPE_NO); // server-echo を上書き
    expect(stage2.get("ctl00$MainContent$ucDataSelect$txtStartDateTime")).toBe(START_OPE);
    expect(stage2.get("ctl00$MainContent$btnCsvSvrOutput")).toBe("ダウンロード");
  });

  it("確認ページの「連動出力形式」の value は確認ページから拾い直す。確認ページに無ければ stage1 の値で warn 1 行", async () => {
    const run = async (confirm: string) => {
      const bodies: string[] = [];
      const responses = [html(csvSelectPageHtml()), html(confirm), zipResponse()];
      let call = 0;
      const fetchImpl: FetchLike = async (_url, init) => {
        if (init?.body) bodies.push(String(init.body));
        return responses[call++]!;
      };
      await downloadOperationCsvZip(createCookieJar(), { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl);
      return new URLSearchParams(bodies[1]).get("ctl00$MainContent$ddlSystem");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await run(csvConfirmPageHtml({ systemValue: "9" }))).toBe("9");
      expect(warn).not.toHaveBeenCalled();
      expect(await run(csvConfirmPageHtml({ systemValue: null }))).toBe("0");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({
        csv_request: "operation",
        status: "confirm_page_without_csv_system",
        value: "0",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("GET のページに「連動出力形式」の選択肢が無ければ POST せずに throw (黙って別の形式で取らない)", async () => {
    const bodies: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init?.body) bodies.push(String(init.body));
      return html(csvSelectPageHtml({ omit: "ddlSystem" }));
    };
    await expect(downloadOperationCsvZip(createCookieJar(), { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl)).rejects.toThrow(
      new TheearthClientError("CSV ダウンロードページに出力ファイル形式「連動出力形式」の選択肢 (name=ctl00$MainContent$ddlSystem) が見つかりません"),
    );
    expect(bodies).toEqual([]);
  });

  it("ログイン画面への 302 (GET / stage1) は VenusSessionExpiredError (張り直しの対象)", async () => {
    const toLogin = () => new Response(null, { status: 302, headers: { location: "/F-OES1010[Login].aspx?mode=timeout" } });
    const params = { opeNo: OPE_NO, startOpe: START_OPE };
    await expect(downloadOperationCsvZip(createCookieJar(), params, sequenceFetch([toLogin()]))).rejects.toThrow(
      VenusSessionExpiredError,
    );
    await expect(
      downloadOperationCsvZip(createCookieJar(), params, sequenceFetch([html(csvSelectPageHtml()), toLogin()])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("rejects malformed OpeNo / StartOpe", async () => {
    const jar = createCookieJar();
    await expect(downloadOperationCsvZip(jar, { opeNo: "bad", startOpe: START_OPE })).rejects.toThrow(ReportParamError);
    await expect(downloadOperationCsvZip(jar, { opeNo: OPE_NO, startOpe: "bad" })).rejects.toThrow(ReportParamError);
  });

  it("throws VenusSessionExpiredError when the GET returns the login page", async () => {
    const jar = createCookieJar();
    await expect(
      downloadOperationCsvZip(jar, { opeNo: OPE_NO, startOpe: START_OPE }, sequenceFetch([html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it.each(["rdoSelect0", "txtOperationNo", "txtStartDateTime", "btnCsvSvr"] as const)(
    "throws when the form element %s is missing",
    async (omit) => {
      const jar = createCookieJar();
      await expect(
        downloadOperationCsvZip(jar, { opeNo: OPE_NO, startOpe: START_OPE }, sequenceFetch([html(csvSelectPageHtml({ omit }))])),
      ).rejects.toThrow(/CSV フォームの要素/);
    },
  );

  it("returns the zip directly when stage 1 responds with binary (and falls back to a default button label)", async () => {
    const jar = createCookieJar();
    const bodies: string[] = [];
    const responses = [html(csvSelectPageHtml({ stage1ButtonValue: "" })), binaryResponse([0x50, 0x4b, 0x03, 0x04, 9], "application/zip")];
    let call = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init?.body) bodies.push(String(init.body));
      return responses[call++]!;
    };
    const buf = await downloadOperationCsvZip(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl, {
      requestTimeoutMs: 1000,
      exportTimeoutMs: 2000,
    });
    expect(buf.byteLength).toBe(5);
    expect(new URLSearchParams(bodies[0]).get("ctl00$MainContent$btnCsvSvr")).toBe("ダウンロード"); // value="" の fallback
  });

  it("fails loudly when stage 1 directly returns the empty (0 件) zip", async () => {
    const jar = createCookieJar();
    await expect(
      downloadOperationCsvZip(
        jar,
        { opeNo: OPE_NO, startOpe: START_OPE },
        sequenceFetch([html(csvSelectPageHtml()), emptyZipResponse()]),
      ),
    ).rejects.toThrow(/該当 0 件/);
  });

  it("throws VenusSessionExpiredError when the confirmation page is the login page", async () => {
    const jar = createCookieJar();
    await expect(
      downloadOperationCsvZip(
        jar,
        { opeNo: OPE_NO, startOpe: START_OPE },
        sequenceFetch([html(csvSelectPageHtml()), html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws when the confirmation page has no output button", async () => {
    const jar = createCookieJar();
    await expect(
      downloadOperationCsvZip(
        jar,
        { opeNo: OPE_NO, startOpe: START_OPE },
        sequenceFetch([html(csvSelectPageHtml()), html(csvConfirmPageHtml({ omitOutput: true }))]),
      ),
    ).rejects.toThrow(/btnCsvSvrOutput/);
  });

  it("fails loudly when stage 2 returns the empty (0 件) zip, with a fallback output button label", async () => {
    const jar = createCookieJar();
    const bodies: string[] = [];
    const responses = [html(csvSelectPageHtml()), html(csvConfirmPageHtml({ outputButtonValue: "" })), emptyZipResponse()];
    let call = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      if (init?.body) bodies.push(String(init.body));
      return responses[call++]!;
    };
    await expect(downloadOperationCsvZip(jar, { opeNo: OPE_NO, startOpe: START_OPE }, fetchImpl)).rejects.toThrow(
      /該当 0 件/,
    );
    expect(new URLSearchParams(bodies[1]).get("ctl00$MainContent$btnCsvSvrOutput")).toBe("ダウンロード");
  });

  it("tolerates responses without a content-type header (defensive ?? fallback)", async () => {
    const jar = createCookieJar();
    // Response に文字列 body を渡すと text/plain が自動付与されるため、header 無しを
    // 再現するには Uint8Array body を使う (ArrayBufferView は content-type を付けない)。
    const noCtHtml = new Response(new TextEncoder().encode(csvConfirmPageHtml()), { status: 200 });
    const noCtZip = new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 7]), { status: 200 });
    const buf = await downloadOperationCsvZip(
      jar,
      { opeNo: OPE_NO, startOpe: START_OPE },
      sequenceFetch([html(csvSelectPageHtml()), noCtHtml, noCtZip]),
    );
    expect(buf.byteLength).toBe(5);
  });

  it("throws TheearthClientError when stage 2 returns non-zip bytes (magic mismatch, incl. <4 bytes)", async () => {
    const jar = createCookieJar();
    await expect(
      downloadOperationCsvZip(
        jar,
        { opeNo: OPE_NO, startOpe: START_OPE },
        sequenceFetch([html(csvSelectPageHtml()), html(csvConfirmPageHtml()), binaryResponse([0x50, 0x4b], "application/octet-stream")]),
      ),
    ).rejects.toThrow(TheearthClientError);
  });
});

describe("downloadEditedZip", () => {
  it("delegates to downloadCsvZip and returns the zip bytes", async () => {
    const jar = createCookieJar();
    const csvPageHtml = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      <input type="radio" id="rdoSelect1" name="rdoSelect1" value="1" />
      <input type="radio" id="rdoDate1" name="rdoDate1" value="1" />
      <input type="text" id="MainContent_ucStartDate_txtYear" name="startY" value="" />
      <input type="text" id="MainContent_ucStartDate_txtMonth" name="startM" value="" />
      <input type="text" id="MainContent_ucStartDate_txtDay" name="startD" value="" />
      <input type="text" id="MainContent_ucEndDate_txtYear" name="endY" value="" />
      <input type="text" id="MainContent_ucEndDate_txtMonth" name="endM" value="" />
      <input type="text" id="MainContent_ucEndDate_txtDay" name="endD" value="" />
      <input type="submit" id="btnCsvSvr" name="btnCsvSvr" value="ダウンロード" />
      <select name="ctl00$MainContent$ddlSystem"><option value="1" selected="selected">連動出力形式</option></select>
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(csvPageHtml), zipResponse()]);
    const buf = await downloadEditedZip(jar, { startDate: "2026-07-01", endDate: "2026-07-07" }, fetchImpl);
    expect(new Uint8Array(buf).slice(0, 4)).toEqual(new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
  });
});

// --- F-DES1010 運行データ入力(一覧) fixture -----------------------------------

function reportRowHtml(row: number, v: {
  operationNo?: string;
  startDateTime?: string;
  workEndDateTime?: string;
} = {}): string {
  const id = (field: string) => `MainContent_lstOperation_${field}_${row}`;
  return `
    <span id="${id("lblOperationNo")}">${v.operationNo ?? `OPE${row}`}</span>
    <span id="${id("lblStartDateTime")}">${v.startDateTime ?? "2026/07/01 8:00:00"}</span>
    <span id="${id("lblExclusionFlag")}">0</span>
    <span id="${id("lblOperationDate")}">26/07/01</span>
    <span id="${id("lblBranchCD")}">8</span>
    <span id="${id("lblDisplayName")}">佐賀大石運輸㈱</span>
    <span id="${id("lblVehicleCD")}">6572</span>
    <span id="${id("lblVehicleName")}">佐賀100あ6572</span>
    <span id="${id("lblDriverCD1")}">1405</span>
    <span id="${id("lblDriverName1")}">丙野　三郎</span>
    <span id="${id("lblWorkStartDateTime")}">07/01 07:50</span>
    <span id="${id("lblWorkEndDateTime")}">${v.workEndDateTime ?? "07/01 18:00"}</span>
    <span id="${id("lblOperationStartDateTime")}">07/01 08:00</span>
    <span id="${id("lblOperationEndDateTime")}">07/01 18:00</span>
    <span id="${id("lblTotalRunningDist")}">120</span>
    <span id="${id("lblSalesFlag")}">済</span>
    <span id="${id("lblExpenseFlag")}">未</span>
  `;
}

function pagerLink(target: string, argument: string, text: string): string {
  return `<a href="javascript:__doPostBack('${target}','${argument}')">${text}</a>`;
}

/** `reportPageHtml({ links: [...] })` に渡す `{target, argument, text}` を作る。 */
function link(target: string, argument: string, text: string): { target: string; argument: string; text: string } {
  return { target, argument, text };
}

/** ページャの「最初」ボタン (`<input type="submit">`)。1ページ目は disabled。 */
function firstButtonHtml(opts: { disabled?: boolean } = {}): string {
  const disabledAttr = opts.disabled ? ' disabled="disabled" class="aspNetDisabled Buttonglay"' : ' class="Buttonglay"';
  return `<input type="submit" name="ctl00$MainContent$dpOperation$ctl00$ctl00" value="最初"${disabledAttr} />`;
}

function reportPageHtml(opts: {
  rows: { operationNo: string; startDateTime: string; workEndDateTime: string }[];
  currentPage: number;
  links: { target: string; argument: string; text: string }[];
  firstButton?: { disabled?: boolean };
}): string {
  const rowsHtml = opts.rows
    .map((r, i) => reportRowHtml(i, { operationNo: r.operationNo, startDateTime: r.startDateTime, workEndDateTime: r.workEndDateTime }))
    .join("\n");
  const linksHtml = opts.links.map((l) => pagerLink(l.target, l.argument, l.text)).join("\n");
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-${opts.currentPage}" />
    ${opts.firstButton ? firstButtonHtml(opts.firstButton) : ""}
    ${rowsHtml}
    <span class="gCurrentPage">${opts.currentPage}</span>
    ${linksHtml}
  </form></body></html>`;
}

describe("harvestDailyReport", () => {
  it("passes through an unparseable workEndDateTime/startDateTime as-is (defensive fallback)", async () => {
    const jar = createCookieJar();
    const page = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "不正な形式", workEndDateTime: "不正な形式" }],
      currentPage: 1,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    // 範囲比較・単調性検証のどちらにも合致しないため、結果としては除外される
    // (パース不能値をでっち上げの日付にせず、そのまま弾かれる形にしてある)。
    expect(rows).toEqual([]);
  });

  it("rejects a malformed range", async () => {
    const jar = createCookieJar();
    await expect(harvestDailyReport(jar, { from: "bad", to: "2026/07/07 00:00" })).rejects.toThrow(
      ReportParamError,
    );
  });

  it("starts from initialHtml without any GET (vehicle-narrow first page)", async () => {
    // 車輌絞込は btnUpdate 応答にしか反映されず plain GET では消えるため、
    // withVehicleNarrow が渡す 1 ページ目 HTML をそのまま使えることを固定する。
    // sequenceFetch([]) は fetch されると throw するので「GET していない」ことの
    // 証明になる。
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [],
      firstButton: { disabled: true },
    });
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      sequenceFetch([]),
      undefined,
      page1,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("follows pager links whose href is entity-encoded or single-quoted (postback-rendered page)", async () => {
    const jar = createCookieJar();
    const page1Base = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [],
    });
    // btnUpdate 等の postback 応答は href が `&#39;` に entity encode され得る。
    // 属性のシングルクォート・href 無し・__doPostBack でない <a> の無視も併せて固定。
    const page1 = page1Base.replace(
      "</form>",
      `<a>no-href</a><a href="other.html">plain</a>`
        + `<a href='javascript:__doPostBack(&#39;pager&#39;,&#39;2&#39;)'>2</a></form>`,
    );
    const page2 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/04 08:00:00", workEndDateTime: "07/04 18:00" }],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page2)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
  });

  it("warns with the pager-area markup when page 1 has rows but no next link", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const jar = createCookieJar();
      const page = reportPageHtml({
        rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
        currentPage: 1,
        links: [],
      });
      await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, sequenceFetch([html(page)]));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("gCurrentPage"));
    }
    finally {
      warnSpy.mockRestore();
    }
  });

  it("warns with a placeholder when the page has no gCurrentPage marker", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const jar = createCookieJar();
      const page = reportPageHtml({
        rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
        currentPage: 1,
        links: [],
      }).replace(/<span class="gCurrentPage">1<\/span>/, "");
      await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, sequenceFetch([html(page)]));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("gCurrentPage 無し"));
    }
    finally {
      warnSpy.mockRestore();
    }
  });

  it("maps the ASP.NET null-key 500 (session invalidated) to VenusSessionExpiredError", async () => {
    const jar = createCookieJar();
    const nullKeyErrorPage = new Response(
      "<html><body><h1>キーを Null にすることはできません。 パラメーター名:key</h1></body></html>",
      { status: 500, headers: { "content-type": "text/html" } },
    );
    await expect(
      harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, sequenceFetch([nullKeyErrorPage])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("throws on non-ok GET / login redirect on the initial GET", async () => {
    const jar1 = createCookieJar();
    await expect(
      harvestDailyReport(jar1, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, sequenceFetch([status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      harvestDailyReport(
        jar2,
        { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
        sequenceFetch([html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("resets to the first page via the 最初 submit button, then early-breaks once below `from`", async () => {
    const jar = createCookieJar();
    const pageWithFirstButton = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 2,
      links: [link("ctl01$ctl02", "", "3")],
      firstButton: { disabled: false },
    });
    const afterFirst = reportPageHtml({
      rows: [
        { operationNo: "B", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" },
        { operationNo: "C", startDateTime: "2026/06/29 08:00:00", workEndDateTime: "06/29 18:00" }, // range.from 未満
      ],
      currentPage: 1,
      links: [link("ctl01$ctl02", "", "2")],
      firstButton: { disabled: true },
    });
    const fetchImpl = sequenceFetch([html(pageWithFirstButton), html(afterFirst)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["B"]);
  });

  it("throws on non-ok POST / login redirect on POST while resetting via the 最初 button", async () => {
    const jar1 = createCookieJar();
    const pageWithFirstButton = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 2,
      links: [],
      firstButton: { disabled: false },
    });
    await expect(
      harvestDailyReport(
        jar1,
        { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
        sequenceFetch([html(pageWithFirstButton), status(500)]),
      ),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      harvestDailyReport(
        jar2,
        { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
        sequenceFetch([html(pageWithFirstButton), html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("skips the 最初 reset when the button is disabled (already on page 1)", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [],
      firstButton: { disabled: true },
    });
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("skips a submit button with no value attribute when scanning for 最初 (defensive)", async () => {
    const jar = createCookieJar();
    const page1 = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      <input type="submit" name="ctl00$MainContent$btnOther" class="Buttonglay" />
      ${reportRowHtml(0, { operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" })}
      <span class="gCurrentPage">1</span>
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("treats a matching 最初 button with no name attribute as not found (defensive)", async () => {
    const jar = createCookieJar();
    const page1 = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      <input type="submit" value="最初" class="Buttonglay" />
      ${reportRowHtml(0, { operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" })}
      <span class="gCurrentPage">1</span>
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("walks to the next numbered page when the current page doesn't reach `from`", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("ctl01$ctl02", "", "2")],
    });
    const page2 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/06/20 08:00:00", workEndDateTime: "06/20 18:00" }],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page2)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("follows a ... link to cross a pager window, then finds the target page", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("ctl01$more", "", "...")],
    });
    const windowJump = reportPageHtml({
      rows: [],
      currentPage: 1,
      links: [link("ctl02$ctl02", "", "2")],
    });
    const page2 = reportPageHtml({
      // B は A より新しくないが範囲内 (07/01〜07/07)。C は範囲下限未満で早期打ち切りを誘発する。
      rows: [
        { operationNo: "B", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" },
        { operationNo: "C", startDateTime: "2026/06/20 08:00:00", workEndDateTime: "06/20 18:00" },
      ],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(windowJump), html(page2)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
  });

  it("continues collecting when a ... link jumps directly to the next page (NumericPager)", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("ctl01$more", "", "...")],
    });
    // 「...」の応答が次ページ本体 (gCurrentPage=2 + 行あり)。旧実装はここで
    // 「2」のリンクを探して見つからず break し、この行を取りこぼしていた。
    const page2 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" }],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page2)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
  });

  it("uses the last ... link (forward) when both backward and forward ellipses exist", async () => {
    const jar = createCookieJar();
    const posted: string[] = [];
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 4,
      links: [link("pager$back", "", "…"), link("pager$fwd", "", "…")],
    });
    const page5 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" }],
      currentPage: 5,
      links: [],
    });
    let call = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      call += 1;
      if (call === 1) return html(page1);
      posted.push(String(init?.body ?? ""));
      return html(page5);
    }) as FetchLike;
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
    expect(new URLSearchParams(posted[0]).get("__EVENTTARGET")).toBe("pager$fwd");
  });

  it("breaks safely when the ... response has no gCurrentPage and no next link", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("ctl01$more", "", "...")],
    });
    const oddResponse = reportPageHtml({ rows: [], currentPage: 9, links: [] })
      .replace(/<span class="gCurrentPage">9<\/span>/, "");
    const fetchImpl = sequenceFetch([html(page1), html(oddResponse)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("stops silently (no warn) when the final page has no rows", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const jar = createCookieJar();
      const page = reportPageHtml({ rows: [], currentPage: 1, links: [] });
      const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, sequenceFetch([html(page)]));
      expect(rows).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    }
    finally {
      warnSpy.mockRestore();
    }
  });

  it("advances via the 次 pager submit button when no numeric link or ellipsis exists", async () => {
    const jar = createCookieJar();
    const nextButton = `<input type="submit" name="ctl00$MainContent$dpOperation$ctl03$ctl00" value="次" />`;
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [],
    }).replace("</form>", `${nextButton}</form>`);
    const page2 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" }],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page2)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
  });

  it("also accepts the 次へ label for the next pager button", async () => {
    const jar = createCookieJar();
    const nextButton = `<input type="submit" name="ctl00$MainContent$dpOperation$ctl03$ctl00" value="次へ" />`;
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [],
    }).replace("</form>", `${nextButton}</form>`);
    const page2 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" }],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page2)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
  });

  it("stops when the 次 button does not advance the page, and logs the pager button inventory", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const jar = createCookieJar();
      const buttons =
        `<input type="submit" name="ctl00$MainContent$dpOperation$ctl00$ctl00" value="最初" disabled="disabled" />`
        + `<input type="submit" name="ctl00$MainContent$dpOperation$ctl03$ctl00" value="次" />`
        + `<input type="submit" name="ctl00$MainContent$dpOperation$ctl04$ctl00" />`
        + `<input type="submit" name="ctl00$MainContent$btnUpdate" value="更新" />`;
      const page1 = reportPageHtml({
        rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
        currentPage: 1,
        links: [],
      }).replace("</form>", `${buttons}</form>`);
      // 次 button postback がページを進めない (同じ page 1 を返す) → 打ち切り
      const fetchImpl = sequenceFetch([html(page1), html(page1)]);
      const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
      expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
      const message = warnSpy.mock.calls.map((c) => String(c[0])).find((s) => s.includes("打ち切り"));
      // dpOperation 配下だけを列挙 (btnUpdate は含まない)、disabled マーカーと value 無しも表現
      expect(message).toContain("buttons=[最初(disabled),次,]");
    }
    finally {
      warnSpy.mockRestore();
    }
  });

  it("sends the full form (ddlRowCount preserved) on pager link postbacks", async () => {
    const jar = createCookieJar();
    const rowCountSelect =
      `<select id="MainContent_ddlRowCount" name="ctl00$MainContent$ddlRowCount">`
      + `<option value="10">10</option><option value="30" selected>30</option></select>`;
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("pager$page2", "", "2")],
    }).replace("</form>", `${rowCountSelect}</form>`);
    const page2 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" }],
      currentPage: 2,
      links: [],
    });
    const posted: string[] = [];
    let call = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      call += 1;
      if (call === 1) return html(page1);
      posted.push(String(init?.body ?? ""));
      return html(page2);
    }) as FetchLike;
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
    const body = new URLSearchParams(posted[0]);
    expect(body.get("__EVENTTARGET")).toBe("pager$page2");
    // 部分 POST だと毎ページ表示件数が保存値へ戻る — full form で 30 を維持する
    expect(body.get("ctl00$MainContent$ddlRowCount")).toBe("30");
  });

  it("resyncs currentPage from gCurrentPage after each pager navigation", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("pager$p2", "", "2")],
    });
    // 「2」リンクの遷移先が実は 5 ページ目 (番号ズレの再現)。+1 推測のままだと
    // nextText=3 を探して打ち切るが、gCurrentPage 再同期後は「6」を辿れる。
    const page5 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/04 08:00:00", workEndDateTime: "07/04 18:00" }],
      currentPage: 5,
      links: [link("pager$p6", "", "6")],
    });
    const page6 = reportPageHtml({
      rows: [{ operationNo: "C", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" }],
      currentPage: 6,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page5), html(page6)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B", "C"]);
  });

  it("falls back to +1 when a pager response lacks the gCurrentPage marker", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("pager$p2", "", "2")],
    });
    const page2NoMarker = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/07/04 08:00:00", workEndDateTime: "07/04 18:00" }],
      currentPage: 2,
      links: [link("pager$p3", "", "3")],
    }).replace(/<span class="gCurrentPage">2<\/span>/, "");
    const page3 = reportPageHtml({
      rows: [{ operationNo: "C", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" }],
      currentPage: 3,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page2NoMarker), html(page3)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B", "C"]);
  });

  it("deduplicates rows that appear on two pages (same operationNo + startDateTime)", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [
        { operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" },
        { operationNo: "B", startDateTime: "2026/07/04 08:00:00", workEndDateTime: "07/04 18:00" },
      ],
      currentPage: 1,
      links: [link("ctl02$ctl02", "", "2")],
    });
    const page2 = reportPageHtml({
      rows: [
        // B がページ跨ぎで再登場 (同一運行)。C は新規。
        { operationNo: "B", startDateTime: "2026/07/04 08:00:00", workEndDateTime: "07/04 18:00" },
        { operationNo: "C", startDateTime: "2026/07/03 08:00:00", workEndDateTime: "07/03 18:00" },
      ],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(page2)]);
    const rows = await harvestDailyReport(jar, { from: "2026/07/01 00:00", to: "2026/07/07 00:00" }, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B", "C"]);
  });

  it("stops when no next page link can be found at all (last page)", async () => {
    const jar = createCookieJar();
    const onlyPage = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(onlyPage)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("falls back to a full scan when a workEndDateTime increase (non-descending) is detected", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [
        { operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" },
        // 前行より新しい (増加) = 降順が崩れている
        { operationNo: "B", startDateTime: "2026/07/06 08:00:00", workEndDateTime: "07/06 18:00" },
      ],
      currentPage: 1,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
  });

  it("carries the workEndDateTime into the following year when it wraps around (Dec -> Jan)", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/12/31 20:00:00", workEndDateTime: "01/02 08:00" }],
      currentPage: 1,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/12/01 00:00", to: "2027/01/31 00:00" },
      fetchImpl,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.workEndDateTime).toBe("2027/01/02 08:00");
  });

  it("normalizes an empty-content cell to null instead of an empty string", async () => {
    const jar = createCookieJar();
    const page1 = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${reportRowHtml(0, { operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" })
        .replace(/<span id="MainContent_lstOperation_lblBranchCD_0">8<\/span>/, '<span id="MainContent_lstOperation_lblBranchCD_0"></span>')}
      <span class="gCurrentPage">1</span>
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows[0]?.branchCd).toBeNull();
  });

  it("defaults missing grid cells to null/empty instead of throwing", async () => {
    const jar = createCookieJar();
    // lblStartDateTime / lblWorkEndDateTime のセルが (仕様変更等で) 欠落しているケース。
    const partialRowHtml = `
      <span id="MainContent_lstOperation_lblOperationNo_0">A</span>
    `;
    const page1 = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${partialRowHtml}
      <span class="gCurrentPage">1</span>
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    // workEndDateTime が空文字になり範囲比較で弾かれるため、収集元データとしては
    // 空配列になる (黙って別行として混入させない)。
    expect(rows).toEqual([]);
  });

  it("defaults lblOperationNo itself to an empty string when unparseable (id present, no matching </span>)", async () => {
    const jar = createCookieJar();
    // 行の存在検出 (id 属性の有無) と内容抽出 (閉じ </span> 必須) は別ロジックなので、
    // 自己終端タグは「行としては見つかるが内容は取れない」を再現できる。
    const page1 = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      <span id="MainContent_lstOperation_lblOperationNo_0" />
      <div class="gCurrentPage">1</div>
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(page1)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows).toEqual([]);
  });

  it("falls back to page 1 when no gCurrentPage marker is present on the first page", async () => {
    const jar = createCookieJar();
    const page1NoCurrentPageMarker = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS1" />
      ${reportRowHtml(0, { operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" })}
    </form></body></html>`;
    const fetchImpl = sequenceFetch([html(page1NoCurrentPageMarker)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("falls back to the previous currentPage when the ... jump target has no gCurrentPage marker", async () => {
    const jar = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("ctl01$more", "", "...")],
    });
    const windowJumpNoMarker = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-jump" />
      ${pagerLink("ctl02$ctl02", "", "2")}
    </form></body></html>`;
    const page2 = reportPageHtml({
      rows: [{ operationNo: "B", startDateTime: "2026/06/20 08:00:00", workEndDateTime: "06/20 18:00" }],
      currentPage: 2,
      links: [],
    });
    const fetchImpl = sequenceFetch([html(page1), html(windowJumpNoMarker), html(page2)]);
    const rows = await harvestDailyReport(
      jar,
      { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
      fetchImpl,
    );
    expect(rows.map((r) => r.operationNo)).toEqual(["A"]);
  });

  it("throws on non-ok POST / login redirect while paging", async () => {
    const jar1 = createCookieJar();
    const page1 = reportPageHtml({
      rows: [{ operationNo: "A", startDateTime: "2026/07/05 08:00:00", workEndDateTime: "07/05 18:00" }],
      currentPage: 1,
      links: [link("ctl01$ctl02", "", "2")],
    });
    await expect(
      harvestDailyReport(
        jar1,
        { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
        sequenceFetch([html(page1), status(500)]),
      ),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      harvestDailyReport(
        jar2,
        { from: "2026/07/01 00:00", to: "2026/07/07 00:00" },
        sequenceFetch([html(page1), html(LOGIN_REDIRECT_HTML)]),
      ),
    ).rejects.toThrow(VenusSessionExpiredError);
  });
});

// --- F-DES1013 作業入力フォーム fixture --------------------------------------
// 実 DOM 構造 (cdp-pair 実機確認、2026-07-10、lstFuel と同型):
// 表示行 = `lstWork_lbl<Field>_<N>` span + `lstWork_btnEditButton_<N>`、
// 編集モード = btnEditButton postback 後の `lstWork_etxt<Field>_<N>` +
// `lstWork_eddlEventName_<N>` (select) + `btnUpdateButton`。最下段に新規行
// テンプレート (`iddlEventName` / `itxt*`) が常駐する。

function workDisplayRowHtml(i: number, v: {
  eventCd?: string;
  eventName?: string;
  start?: string;
  end?: string;
  editButton?: boolean;
} = {}): string {
  const id = (suffix: string) => `lstWork_${suffix}_${i}`;
  return `
    ${v.editButton === false ? "" : `<input type="submit" id="${id("btnEditButton")}" name="lstWork$ctrl${i}$btnEditButton" value="" />`}
    <span id="${id("lblEventCD")}">${v.eventCd ?? "301"}</span>
    <span id="${id("lblEventName")}">${v.eventName ?? "休憩"}</span>
    <span id="${id("lblStartDateTime")}">${v.start ?? "26/07/03 10:47"}</span>
    <span id="${id("lblEndDateTime")}">${v.end ?? "26/07/03 11:04"}</span>
    <span id="${id("lblEventMin")}">0:17</span>
    <span id="${id("lblDriverType")}">1</span>
    <span id="${id("lblStartPlaceCD")}">30001774</span>
    <span id="${id("lblStartPlaceName")}">ＵＤトラックス</span>
    <span id="${id("lblStartCityCD")}">0000041201</span>
    <span id="${id("lblStartCityName")}">佐賀県佐賀市</span>
    <span id="${id("lblEndPlaceCD")}">30001775</span>
    <span id="${id("lblEndPlaceName")}">佐賀大石運輸</span>
    <span id="${id("lblEndCityCD")}">0000041202</span>
    <span id="${id("lblEndCityName")}">佐賀県小城市</span>
  `;
}

/** 新規行テンプレート (常駐、旧実装が「1 行」と誤認していたもの)。 */
function workTemplateRowHtml(i: number): string {
  return `
    <select id="lstWork_iddlEventName_${i}" name="lstWork$ctrl${i}$iddlEventName">
      <option value="202">積み</option>
      <option value="203">降し</option>
      <option value="301" selected="selected">休憩</option>
    </select>
    <input type="text" id="lstWork_itxtStartDateTime_${i}" name="lstWork$ctrl${i}$itxtStartDateTime" value="" />
  `;
}

function workFormHtml(opts: {
  rows?: string[];
  template?: boolean;
  scoreButton?: boolean;
  recalculated?: boolean;
  linkSysDisabled?: boolean;
} = {}): string {
  const rows = opts.rows ?? [workDisplayRowHtml(0), workDisplayRowHtml(1, { eventCd: "202", eventName: "積み" })];
  const linkSysClass = opts.linkSysDisabled === false ? "ButtonCrimson" : "aspNetDisabled ButtonCrimson";
  // lstWork は UpdatePanel1 内 (findEnclosingUpdatePanelId が UniqueID を拾えるように)。
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-WORK" />
    <input type="hidden" id="__EVENTVALIDATION" name="__EVENTVALIDATION" value="EV-WORK" />
    <div id="UpdatePanel1">
    ${rows.join("\n")}
    ${opts.template === false ? "" : workTemplateRowHtml(rows.length)}
    </div>
    ${opts.scoreButton === false ? "" : '<input type="submit" id="btnScore" name="btnScore" value="作業時間再集計" />'}
    <input type="submit" id="btnLinkSys" name="btnLinkSys" value="システム連動開始" class="${linkSysClass}" />
    ${opts.recalculated ? "<div>再集計が終了しました。</div>" : ""}
  </form></body></html>`;
}

/** HTML を MS AJAX delta 応答形式にラップする (async postback のモック応答用)。
 * updatePanel セグメント + hidden field セグメントを含める。 */
function workDelta(panelHtml: string, hidden: Record<string, string> = { __VIEWSTATE: "VS-EDIT", __EVENTVALIDATION: "EV-EDIT" }): string {
  const hiddenSegs = Object.entries(hidden).map(([k, v]) => `${v.length}|hiddenField|${k}|${v}|`).join("");
  return `${panelHtml.length}|updatePanel|UpdatePanel1|${panelHtml}|${hiddenSegs}`;
}

/** 編集モード delta (対象行が編集モードの updatePanel HTML)。 */
function workEditDelta(i: number, v: Parameters<typeof workEditModeHtml>[1] = {}): string {
  return workDelta(workEditModeHtml(i, v));
}

/** ロック中運行への GET 応答 (lstWork 無しの空ページ + CloseMsg、実機確認 2026-07-10)。 */
const WORK_LOCKED_HTML = `<html><body><form>
  <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-LOCKED" />
</form><script>CloseMsg('他のユーザーが前回の編集を完了していないため、編集できません。')</script></body></html>`;

/** btnEditButton postback 後の応答 (対象行だけが編集モードになった状態)。 */
function workEditModeHtml(i: number, v: {
  updateButton?: boolean;
  eventCd?: string;
  noEventSelect?: boolean;
  checkbox?: "checked" | "unchecked" | "none";
  noDriverType?: boolean;
} = {}): string {
  const id = (suffix: string) => `lstWork_${suffix}_${i}`;
  const name = (suffix: string) => `lstWork$ctrl${i}$${suffix}`;
  const checkbox = v.checkbox ?? "unchecked";
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-EDIT" />
    <input type="text" id="txtCourse_1" name="txtCourse_1" value="" />
    <select id="ddlCourse_1" name="ddlCourse_1"></select>
    ${v.updateButton === false ? "" : `<input type="submit" id="${id("btnUpdateButton")}" name="${name("btnUpdateButton")}" value="" />`}
    <input type="text" id="${id("etxtOperationNo")}" name="${name("etxtOperationNo")}" value="2607031038500000003037" />
    <input type="text" id="${id("etxtEventCD")}" name="${name("etxtEventCD")}" value="${v.eventCd ?? "301"}" />
    ${
      v.noEventSelect
        ? ""
        : `<select id="${id("eddlEventName")}" name="${name("eddlEventName")}">
      <option value="202"${v.eventCd === "202" ? " selected" : ""}>積み</option>
      <option value="301"${(v.eventCd ?? "301") === "301" ? " selected" : ""}>休憩</option>
    </select>`
    }
    ${
      checkbox === "none"
        ? ""
        : `<input type="checkbox" id="${id("enchkDestination")}" name="${name("enchkDestination")}"${checkbox === "checked" ? ' value="on" checked' : ""} />`
    }
    <input type="text" id="${id("etxtStartDateTime")}" name="${name("etxtStartDateTime")}" value="2026/07/03 10:47:46" />
    <input type="text" id="${id("etxtEndDateTime")}" name="${name("etxtEndDateTime")}" value="2026/07/03 11:04:25" />
    ${v.noDriverType ? "" : `<input type="text" id="${id("etxtDriverType")}" name="${name("etxtDriverType")}" value="1" />`}
    <input type="text" id="${id("etxtStartPlaceCD")}" name="${name("etxtStartPlaceCD")}" value="30001774" />
    <input type="text" id="${id("etxtStartPlaceName")}" name="${name("etxtStartPlaceName")}" value="ＵＤトラックス" />
    <input type="text" id="${id("etxtStartCityCD")}" name="${name("etxtStartCityCD")}" value="0000041201" />
    <input type="text" id="${id("etxtStartCityName")}" name="${name("etxtStartCityName")}" value="佐賀県佐賀市" />
    <input type="text" id="${id("etxtEndPlaceCD")}" name="${name("etxtEndPlaceCD")}" value="30001775" />
    <input type="text" id="${id("etxtEndPlaceName")}" name="${name("etxtEndPlaceName")}" value="佐賀大石運輸" />
    <input type="text" id="${id("etxtEndCityCD")}" name="${name("etxtEndCityCD")}" value="0000041202" />
    <input type="text" id="${id("etxtEndCityName")}" name="${name("etxtEndCityName")}" value="佐賀県小城市" />
  </form></body></html>`;
}

/** postback body を記録する fetch モック (URLSearchParams を文字列で保存)。 */
function recordingFetch(responses: (Response | (() => Response))[], bodies: string[]): FetchLike {
  let i = 0;
  return (async (_input: unknown, init?: { body?: unknown }) => {
    bodies.push(init && init.body !== undefined && init.body !== null ? String(init.body) : "");
    const entry = responses[i];
    i += 1;
    if (!entry) throw new Error(`unexpected extra fetch call (#${i})`);
    return typeof entry === "function" ? entry() : entry;
  }) as FetchLike;
}

describe("releaseLoadedOperation", () => {
  function listWithRelece(opts: { idPrefix?: string; withValue?: boolean; omit?: boolean } = {}): string {
    const id = `${opts.idPrefix ?? ""}btnRelece`;
    const valueAttr = opts.withValue ? ' value="解放"' : "";
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-DES" />
      <select id="MainContent_ddlRowCount" name="ctl00$MainContent$ddlRowCount">
        <option value="10">10</option><option value="30" selected>30</option>
      </select>
      ${opts.omit ? "" : `<input type="submit" id="${id}" name="ctl00$MainContent$btnRelece"${valueAttr} />`}
    </form></body></html>`;
  }

  it("posts btnRelece with the full form (selects preserved)", async () => {
    const jar = createCookieJar();
    const posted: string[] = [];
    let call = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      call += 1;
      if (call === 1) return html(listWithRelece({ withValue: true }));
      posted.push(String(init?.body ?? ""));
      return html("released");
    }) as FetchLike;
    await releaseLoadedOperation(jar, fetchImpl);
    const body = new URLSearchParams(posted[0]);
    expect(body.get("ctl00$MainContent$btnRelece")).toBe("解放");
    // 部分 POST だと ddlRowCount が既定へ落ちる罠 — full form で現在値を保つ
    expect(body.get("ctl00$MainContent$ddlRowCount")).toBe("30");
  });

  it("finds the button by the MainContent_ prefixed id and defaults the value", async () => {
    const jar = createCookieJar();
    const posted: string[] = [];
    let call = 0;
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      call += 1;
      if (call === 1) return html(listWithRelece({ idPrefix: "MainContent_" }));
      posted.push(String(init?.body ?? ""));
      return html("released");
    }) as FetchLike;
    await releaseLoadedOperation(jar, fetchImpl);
    expect(new URLSearchParams(posted[0]).get("ctl00$MainContent$btnRelece")).toBe("解放");
  });

  it("warns and skips (no POST) when btnRelece is missing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const jar = createCookieJar();
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        return html(listWithRelece({ omit: true }));
      }) as FetchLike;
      await releaseLoadedOperation(jar, fetchImpl);
      expect(calls).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("btnRelece"));
    }
    finally {
      warnSpy.mockRestore();
    }
  });

  it("throws on a non-ok release POST / login redirect", async () => {
    const jar1 = createCookieJar();
    await expect(
      releaseLoadedOperation(jar1, sequenceFetch([html(listWithRelece({ withValue: true })), status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      releaseLoadedOperation(jar2, sequenceFetch([html(listWithRelece({ withValue: true })), html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });

  it("maps a 302 to the login page on the release POST to VenusSessionExpiredError (not the generic !ok error)", async () => {
    const toLogin = new Response(null, { status: 302, headers: { location: "/F-OES1010[Login].aspx?mode=timeout" } });
    await expect(
      releaseLoadedOperation(createCookieJar(), sequenceFetch([html(listWithRelece({ withValue: true })), toLogin])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });
});

describe("getWorkForm", () => {
  it("accepts a page whose form action echoes the requested OpeNo", async () => {
    const jar = createCookieJar();
    const page = workFormHtml().replace(
      "<form>",
      `<form action="./F-DES1013[OperationWorkEdit].aspx?OpeNo=${OPE_NO}&amp;StartOpe=x">`,
    );
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.workRows).toHaveLength(2);
  });

  it("skips the check leniently when the form action has no OpeNo", async () => {
    const jar = createCookieJar();
    const page = workFormHtml().replace("<form>", `<form action="./F-DES1013[OperationWorkEdit].aspx">`);
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.workRows).toHaveLength(2);
  });

  it("loud-fails when the page echoes a different OpeNo (previous operation still loaded)", async () => {
    const jar = createCookieJar();
    const other = "2299999999999999999999";
    const page = workFormHtml().replace(
      "<form>",
      `<form action="./F-DES1013[OperationWorkEdit].aspx?OpeNo=${other}&amp;StartOpe=x">`,
    );
    await expect(
      getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)])),
    ).rejects.toThrow(/異なる運行/);
  });

  it("parses work display rows and event options from the work edit page", async () => {
    const jar = createCookieJar();
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(workFormHtml())]));
    expect(form.workRows).toHaveLength(2);
    expect(form.workRows[0]).toMatchObject({
      ctrlIndex: 0,
      eventCd: "301",
      eventName: "休憩",
      startDateTime: "26/07/03 10:47",
      endDateTime: "26/07/03 11:04",
      eventMin: "0:17",
      driverType: "1",
      startPlaceCd: "30001774",
      startPlaceName: "ＵＤトラックス",
      startCityCd: "0000041201",
      startCityName: "佐賀県佐賀市",
      endPlaceCd: "30001775",
      endPlaceName: "佐賀大石運輸",
      endCityCd: "0000041202",
      endCityName: "佐賀県小城市",
    });
    expect(form.workRows[1].eventCd).toBe("202");
    expect(form.workRows[1].eventName).toBe("積み");
    // 作業種別マスタは新規行テンプレートの iddlEventName から抽出される
    expect(form.eventOptions).toEqual([
      { value: "202", label: "積み" },
      { value: "203", label: "降し" },
      { value: "301", label: "休憩" },
    ]);
  });

  it("throws the unlock guidance when the operation is locked by another session", async () => {
    const jar = createCookieJar();
    await expect(getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(WORK_LOCKED_HTML)]))).rejects.toThrow(
      /編集ロック中|編集制御解除/,
    );
  });

  it("returns empty rows for a page with only the template row (作業 0 件)", async () => {
    const page = workFormHtml({ rows: [] });
    const jar = createCookieJar();
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.workRows).toEqual([]);
    expect(form.eventOptions).toHaveLength(3);
  });

  it("returns empty event options when no event select exists", async () => {
    const page = workFormHtml({ rows: [], template: false });
    const jar = createCookieJar();
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.eventOptions).toEqual([]);
  });

  it("returns empty event options when the matched id is not actually a select", async () => {
    const page = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS" />
      <input type="text" id="lstWork_iddlEventName_0" name="lstWork$ctrl0$iddlEventName" value="" />
    </form></body></html>`;
    const jar = createCookieJar();
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.eventOptions).toEqual([]);
  });

  it("handles selects without selected/value attributes (先頭 option / 空 value)", async () => {
    const page = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS" />
      <select id="lstWork_iddlEventName_0" name="lstWork$ctrl0$iddlEventName">
        <option value="202">積み</option>
        <option>ラベルのみ</option>
      </select>
    </form></body></html>`;
    const jar = createCookieJar();
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.eventOptions).toEqual([
      { value: "202", label: "積み" },
      { value: "", label: "ラベルのみ" },
    ]);
  });

  it("throws when the page is not the work edit page (no __VIEWSTATE)", async () => {
    const jar = createCookieJar();
    await expect(
      getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html("<html><body>別のページ</body></html>")])),
    ).rejects.toThrow(/__VIEWSTATE/);
  });

  it("throws when display spans exist but no row index is detectable", async () => {
    const page = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS" />
      <span id="lstWork_lblEventName_0">休憩</span>
    </form></body></html>`;
    const jar = createCookieJar();
    await expect(getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]))).rejects.toThrow(
      /行 index を検出できません/,
    );
  });

  it("rejects invalid opeNo / startOpe and maps GET failures", async () => {
    const jar = createCookieJar();
    await expect(getWorkForm(jar, "123", START_OPE, sequenceFetch([]))).rejects.toThrow(ReportParamError);
    await expect(getWorkForm(jar, OPE_NO, "2026-07-03", sequenceFetch([]))).rejects.toThrow(ReportParamError);
    const jar1 = createCookieJar();
    await expect(getWorkForm(jar1, OPE_NO, START_OPE, sequenceFetch([status(500)]))).rejects.toThrow(
      TheearthClientError,
    );
    const jar2 = createCookieJar();
    await expect(getWorkForm(jar2, OPE_NO, START_OPE, sequenceFetch([html(LOGIN_REDIRECT_HTML)]))).rejects.toThrow(
      VenusSessionExpiredError,
    );
  });
});

/** startWorkRowEdit が返す envelope (JSON) を直接組み立てる (saveWorkRowFromPage 用)。 */
function workEnvelope(i: number, v: Parameters<typeof workEditModeHtml>[1] = {}, hidden: Record<string, string> = { __VIEWSTATE: "VS-EDIT", __EVENTVALIDATION: "EV-EDIT" }): string {
  return JSON.stringify({ v: 2, panelId: "UpdatePanel1", hidden, delta: workDelta(workEditModeHtml(i, v)) });
}

describe("startWorkRowEdit", () => {
  const baseParams = { opeNo: OPE_NO, startOpe: START_OPE, ctrlIndex: 0 };

  it("async-posts btnEditButton and returns the edit-mode row values + envelope", async () => {
    const fetchImpl = sequenceFetch([html(workFormHtml()), html(workEditDelta(0, { checkbox: "checked" }))]);
    const jar = createCookieJar();
    const { row, editHtml } = await startWorkRowEdit(jar, baseParams, fetchImpl);
    expect(row).toMatchObject({
      ctrlIndex: 0,
      eventCd: "301",
      destination: true,
      startDateTime: "2026/07/03 10:47:46",
      endDateTime: "2026/07/03 11:04:25",
      driverType: "1",
      startPlaceCd: "30001774",
      endCityName: "佐賀県小城市",
    });
    expect(row.eventOptions).toEqual([
      { value: "202", label: "積み" },
      { value: "301", label: "休憩" },
    ]);
    const env = JSON.parse(editHtml);
    expect(env.v).toBe(2);
    expect(env.panelId).toBe("UpdatePanel1");
    expect(env.hidden.__VIEWSTATE).toBe("VS-EDIT"); // delta 由来の最新 hidden
    expect(env.delta).toContain("etxtOperationNo");
  });

  it("sends btnEditButton via async postback (ScriptManager/__ASYNCPOST + all fields)", async () => {
    const bodies: string[] = [];
    const fetchImpl = recordingFetch([html(workFormHtml()), html(workEditDelta(0))], bodies);
    const jar = createCookieJar();
    await startWorkRowEdit(jar, baseParams, fetchImpl);
    // bodies[0] は GET ではなく edit postback (GET は body 無し)。edit は 2 回目の fetch。
    const editBody = new URLSearchParams(bodies[1]);
    expect(editBody.get("ScriptManager")).toBe("UpdatePanel1|lstWork$ctrl0$btnEditButton");
    expect(editBody.get("__ASYNCPOST")).toBe("true");
    expect(editBody.get("lstWork$ctrl0$btnEditButton")).toBe("");
  });

  it("reports destination=false for an unchecked checkbox and falls back to etxtEventCD without the select", async () => {
    const fetchImpl = sequenceFetch([
      html(workFormHtml()),
      html(workEditDelta(0, { noEventSelect: true, checkbox: "unchecked" })),
    ]);
    const jar = createCookieJar();
    const { row } = await startWorkRowEdit(jar, baseParams, fetchImpl);
    expect(row.eventCd).toBe("301"); // etxtEventCD fallback
    expect(row.eventOptions).toEqual([]);
    expect(row.destination).toBe(false);
  });

  it("reports destination=false when the checkbox is missing and empty values for missing fields", async () => {
    const fetchImpl = sequenceFetch([
      html(workFormHtml()),
      html(workEditDelta(0, { checkbox: "none", noDriverType: true })),
    ]);
    const jar = createCookieJar();
    const { row } = await startWorkRowEdit(jar, baseParams, fetchImpl);
    expect(row.destination).toBe(false);
    expect(row.driverType).toBe("");
  });

  it("throws when locked / target row missing / edit button missing / UpdatePanel missing", async () => {
    const jar1 = createCookieJar();
    await expect(startWorkRowEdit(jar1, baseParams, sequenceFetch([html(WORK_LOCKED_HTML)]))).rejects.toThrow(
      /編集ロック中/,
    );
    const jar2 = createCookieJar();
    await expect(
      startWorkRowEdit(jar2, { ...baseParams, ctrlIndex: 9 }, sequenceFetch([html(workFormHtml())])),
    ).rejects.toThrow(/ctrlIndex=9/);
    const jar3 = createCookieJar();
    const noEditButton = workFormHtml({ rows: [workDisplayRowHtml(0, { editButton: false })] });
    await expect(startWorkRowEdit(jar3, baseParams, sequenceFetch([html(noEditButton)]))).rejects.toThrow(
      /btnEditButton/,
    );
    // UpdatePanel が無いページ (div 無し) — 行だけ裸で置く
    const jar4 = createCookieJar();
    const noPanel = `<html><body><form><input type="hidden" name="__VIEWSTATE" value="V" />${workDisplayRowHtml(0)}</form></body></html>`;
    await expect(startWorkRowEdit(jar4, baseParams, sequenceFetch([html(noPanel)]))).rejects.toThrow(
      /UpdatePanel/,
    );
  });

  it("throws when the update button does not appear after the edit postback", async () => {
    const fetchImpl = sequenceFetch([html(workFormHtml()), html(workEditDelta(0, { updateButton: false }))]);
    const jar = createCookieJar();
    await expect(startWorkRowEdit(jar, baseParams, fetchImpl)).rejects.toThrow(/btnUpdateButton/);
  });

  it("logs a diag warning when the async postback response content-length header mismatches the actual body (Refs ohishi-exp/nuxt-dtako-admin#224)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const editBody = workEditDelta(0, { checkbox: "checked" });
    const mismatchedResponse = new Response(editBody, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "content-length": String(editBody.length + 500) },
    });
    const fetchImpl = sequenceFetch([html(workFormHtml()), mismatchedResponse]);
    const jar = createCookieJar();
    await startWorkRowEdit(jar, baseParams, fetchImpl);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("content-length mismatch"));
    errorSpy.mockRestore();
  });

  it("diag log picks up other rows' update button indexes when the target row's is missing (Refs ohishi-exp/nuxt-dtako-admin#224)", async () => {
    // 対象行 (ctrl0) の btnUpdateButton は無いが、他行 (ctrl5) のものは delta に含まれる —
    // 診断ログの foundUpdateButtonIndexes 抽出ロジック (matchAll コールバック) を実行させる。
    const deltaWithOtherRow = workDelta(
      `${workEditModeHtml(0, { updateButton: false })}<input type="submit" id="lstWork_btnUpdateButton_5" name="lstWork$ctrl5$btnUpdateButton" value="" />`,
    );
    const fetchImpl = sequenceFetch([html(workFormHtml()), html(deltaWithOtherRow)]);
    const jar = createCookieJar();
    await expect(startWorkRowEdit(jar, baseParams, fetchImpl)).rejects.toThrow(/btnUpdateButton_0/);
  });

  it("throws on the other-user-editing conflict message and rejects invalid params", async () => {
    const conflictDelta = workDelta("<div>他ユーザー編集中のため処理を中止しました。</div>");
    const jar = createCookieJar();
    await expect(
      startWorkRowEdit(jar, baseParams, sequenceFetch([html(workFormHtml()), html(conflictDelta)])),
    ).rejects.toThrow(/他ユーザー/);
    await expect(startWorkRowEdit(jar, { ...baseParams, opeNo: "x" }, sequenceFetch([]))).rejects.toThrow(
      ReportParamError,
    );
  });
});

describe("saveWorkRowFromPage", () => {
  const baseParams = { opeNo: OPE_NO, startOpe: START_OPE, ctrlIndex: 0 };

  it("async-posts the full form (disabled incl) with eddl new / etxt original", async () => {
    const bodies: string[] = [];
    const updated = workFormHtml({ rows: [workDisplayRowHtml(0, { eventCd: "202", eventName: "積み" })] });
    // 1) async update delta, 2) fresh GET (reread)
    const fetchImpl = recordingFetch([html(workEditDelta(0)), html(updated)], bodies);
    const jar = createCookieJar();
    const result = await saveWorkRowFromPage(
      jar,
      workEnvelope(0),
      { ...baseParams, eventCd: "202", startDateTime: "2026/07/03 09:00:00", destination: true },
      fetchImpl,
    );
    expect(result.workRows).toHaveLength(1);
    expect(result.workRows[0].eventCd).toBe("202");
    const sent = new URLSearchParams(bodies[0]); // update postback
    // 非同期 postback のマーカー
    expect(sent.get("ScriptManager")).toBe("UpdatePanel1|lstWork$ctrl0$btnUpdateButton");
    expect(sent.get("__ASYNCPOST")).toBe("true");
    expect(sent.get("lstWork$ctrl0$btnUpdateButton")).toBe("");
    // 作業種別: eddl は新値、etxtEventCD は元値のまま (変更検知の基準)
    expect(sent.get("lstWork$ctrl0$eddlEventName")).toBe("202");
    expect(sent.get("lstWork$ctrl0$etxtEventCD")).toBe("301");
    expect(sent.get("lstWork$ctrl0$etxtStartDateTime")).toBe("2026/07/03 09:00:00");
    expect(sent.get("lstWork$ctrl0$etxtEndDateTime")).toBe("2026/07/03 11:04:25"); // 未変更は現在値
    expect(sent.get("lstWork$ctrl0$enchkDestination")).toBe("on");
    expect(sent.get("__VIEWSTATE")).toBe("VS-EDIT"); // envelope の hidden
    // disabled な運行欄 (txtCourse) も送る。空 select (ddlCourse) だけ除外。
    expect(sent.get("txtCourse_1")).toBe("");
    expect(sent.get("ddlCourse_1")).toBeNull();
  });

  it("keeps the checked checkbox value and can also uncheck it", async () => {
    const bodies1: string[] = [];
    const jar1 = createCookieJar();
    await saveWorkRowFromPage(
      jar1,
      workEnvelope(0, { checkbox: "checked" }),
      { ...baseParams, destination: true },
      recordingFetch([html(workEditDelta(0)), html(workFormHtml())], bodies1),
    );
    expect(new URLSearchParams(bodies1[0]).get("lstWork$ctrl0$enchkDestination")).toBe("on");

    const bodies2: string[] = [];
    const jar2 = createCookieJar();
    await saveWorkRowFromPage(
      jar2,
      workEnvelope(0, { checkbox: "checked" }),
      { ...baseParams, destination: false },
      recordingFetch([html(workEditDelta(0)), html(workFormHtml())], bodies2),
    );
    expect(new URLSearchParams(bodies2[0]).get("lstWork$ctrl0$enchkDestination")).toBeNull();
  });

  it("ignores the destination flag when the checkbox is missing from the edit delta", async () => {
    const jar = createCookieJar();
    const result = await saveWorkRowFromPage(
      jar,
      workEnvelope(0, { checkbox: "none" }),
      { ...baseParams, destination: true },
      sequenceFetch([html(workEditDelta(0, { checkbox: "none" })), html(workFormHtml())]),
    );
    expect(result.workRows.length).toBeGreaterThan(0);
  });

  it("throws when the reread GET reports the lock", async () => {
    const fetchImpl = sequenceFetch([html(workEditDelta(0)), html(WORK_LOCKED_HTML)]);
    const jar = createCookieJar();
    await expect(saveWorkRowFromPage(jar, workEnvelope(0), baseParams, fetchImpl)).rejects.toThrow(/編集ロック中/);
  });

  it("throws when an edited field / the update button is missing from the edit delta", async () => {
    const jar1 = createCookieJar();
    await expect(
      saveWorkRowFromPage(jar1, workEnvelope(0, { noDriverType: true }), { ...baseParams, driverType: "2" }, sequenceFetch([])),
    ).rejects.toThrow(/etxtDriverType/);
    const jar2 = createCookieJar();
    await expect(
      saveWorkRowFromPage(jar2, workEnvelope(0, { updateButton: false }), baseParams, sequenceFetch([])),
    ).rejects.toThrow(/btnUpdateButton/);
  });

  it("throws when the event select is missing but eventCd is edited", async () => {
    const jar = createCookieJar();
    await expect(
      saveWorkRowFromPage(jar, workEnvelope(0, { noEventSelect: true }), { ...baseParams, eventCd: "202" }, sequenceFetch([])),
    ).rejects.toThrow(/eddlEventName/);
  });

  it("throws on the other-user-editing conflict message and rejects invalid params / bad envelope", async () => {
    const conflictDelta = workDelta("<div>他ユーザー編集中のため処理を中止しました。</div>");
    const jar = createCookieJar();
    await expect(
      saveWorkRowFromPage(jar, workEnvelope(0), baseParams, sequenceFetch([html(conflictDelta)])),
    ).rejects.toThrow(/他ユーザー/);
    await expect(
      saveWorkRowFromPage(jar, workEnvelope(0), { ...baseParams, opeNo: "x" }, sequenceFetch([])),
    ).rejects.toThrow(ReportParamError);
    // 壊れた/古い envelope
    await expect(saveWorkRowFromPage(jar, "not-json", baseParams, sequenceFetch([]))).rejects.toThrow(/編集情報が壊れて/);
    await expect(
      saveWorkRowFromPage(jar, JSON.stringify({ v: 1 }), baseParams, sequenceFetch([])),
    ).rejects.toThrow(/形式が想定と異なります/);
  });

  it("throws on non-ok POST / login redirect after the async update", async () => {
    const jar1 = createCookieJar();
    await expect(
      saveWorkRowFromPage(jar1, workEnvelope(0), baseParams, sequenceFetch([status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      saveWorkRowFromPage(jar2, workEnvelope(0), baseParams, sequenceFetch([html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });
});

describe("recalculateWork", () => {
  it("posts btnScore on the work edit page and reports linkSys enablement", async () => {
    const fetchImpl = sequenceFetch([
      ...unlockResponses(),
      html(workFormHtml()),
      html(workFormHtml({ recalculated: true, linkSysDisabled: false })),
    ]);
    const jar = createCookieJar();
    const result = await recalculateWork(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.linkSysEnabled).toBe(true);
    expect(result.unlocked).toBe(true);
  });

  it("rejects invalid opeNo", async () => {
    const jar = createCookieJar();
    await expect(recalculateWork(jar, "x", START_OPE, sequenceFetch([]))).rejects.toThrow(ReportParamError);
  });

  it("throws when the completion message is missing", async () => {
    const fetchImpl = sequenceFetch([...unlockResponses(), html(workFormHtml()), html(workFormHtml())]);
    const jar = createCookieJar();
    await expect(recalculateWork(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(/再集計が終了しました/);
  });

  it("throws when btnScore is missing", async () => {
    const jar = createCookieJar();
    await expect(
      recalculateWork(
        jar, OPE_NO, START_OPE,
        sequenceFetch([...unlockResponses(), html(workFormHtml({ scoreButton: false }))]),
      ),
    ).rejects.toThrow(/btnScore/);
  });

  it("throws the unlock guidance (backstop) when the lock is still returned even after the unconditional unlock (Refs #633-23)", async () => {
    // ロック残留のまま btnScore を postback すると theearth 側が
    // NullReferenceException で HTTP 500 を返す (2026-08-04 実観測、Refs #633-23)。
    // 空ページで btnScore が見つからず「ページ仕様変更の可能性があります」という
    // 確かめていない原因を返していた旧挙動を、ロック検知で先に loud fail させる。
    // 無条件 unlockOperation の後もなお返るなら残骸ではなく本物の競合。
    const jar = createCookieJar();
    await expect(
      recalculateWork(jar, OPE_NO, START_OPE, sequenceFetch([...unlockResponses(), html(WORK_LOCKED_HTML)])),
    ).rejects.toThrow(/編集ロック中|編集制御解除/);
  });
});

// --- Refs #633-23: セッションに読み込み済みの運行が解放されるまで F-DES1013 の
// URL の OpeNo は無視される (theearth-venus skill「運行はセッションに1件だけ…」節、
// 2026-07-29 実機確定)。cron 経路 (runOperationZip/runDtakoReimportJob/
// runDtakoAlcUploadJob) が recalculateWork の前後で releaseLoadedOperation を
// 呼ばないまま運行 A → 運行 B と続けて処理すると、B の再集計が実際には A の
// ページに対して行われる。この節は fake fetch でその sticky 挙動を再現し、
// release を挟まない場合に壊れる/挟めば直ることを両方確認する。
describe("recalculateWork across two operations without releasing (Refs #633-23)", () => {
  const OPE_A = "2231234567890123456781";
  const START_A = "2026/07/07 10:00:00";
  const OPE_B = "2231234567890123456782";
  const START_B = "2026/07/08 11:00:00";

  function stickyWorkFormHtml(op: "A" | "B", opts: { recalculated?: boolean } = {}): string {
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-WORK-${op}" />
      <input type="submit" id="btnScore" name="btnScore" value="作業時間再集計" />
      ${opts.recalculated ? "<div>再集計が終了しました。</div>" : ""}
    </form></body></html>`;
  }

  /** theearth 実機の sticky セッション ("運行はセッションに1件だけ読み込み済みに
   * なり、解放するまで URL の OpeNo は無視される") を模した fake fetch。
   * `loaded` が null でない限り、F-DES1013 への GET は要求 OpeNo に関係なく
   * `loaded` の運行のページを返す。F-DES1010 一覧への `btnRelece` POST だけが
   * `loaded` を解放する。btnScore postback が実際にどの運行のページに対して
   * 行われたかは、POST body に載った __VIEWSTATE (`VS-WORK-A`/`VS-WORK-B`) で
   * 判別できる — theearth 実機の「form action は要求 OpeNo をエコーするので
   * action だけでは検出不能」と同じ理由で、URL ではなく POST body を見る。 */
  function stickySessionFetch(): { fetchImpl: FetchLike; recalculatedViewStates: string[] } {
    let loaded: "A" | "B" | null = null;
    const recalculatedViewStates: string[] = [];
    const fetchImpl = (async (input: unknown, init?: { body?: unknown }) => {
      const url = String(input);
      const bodyStr = init?.body !== undefined && init.body !== null ? String(init.body) : "";
      const params = new URLSearchParams(bodyStr);

      if (url.includes("F-DES1010")) {
        // 運行データ入力(一覧) — releaseLoadedOperation (btnRelece) と
        // recalculateWork 冒頭の無条件 unlockOperation (btnInitialize) の両方が
        // この URL を叩く (Refs #633-23)。このテストは「セッションに1件だけ
        // 読み込み済み」のバグ (loaded pointer) だけを見るので、btnInitialize
        // 側 (ExclusionFlag) の POST は状態に影響させない — 見つかりさえすれば
        // unlockOperation 自体は素通りさせてよい。
        if (params.get("ctl00$MainContent$btnRelece") !== null) {
          loaded = null;
        }
        return html(`<html><body><form>
          <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-LIST" />
          <input type="submit" id="btnRelece" name="ctl00$MainContent$btnRelece" value="解放" />
          <input type="submit" id="btnInitialize" name="ctl00$MainContent$btnInitialize" value="編集制御解除" />
          <input type="text" id="txtOperationNo" name="ctl00$MainContent$txtOperationNo" class="none" />
          <input type="text" id="txtStartDateTime" name="ctl00$MainContent$txtStartDateTime" class="none" />
          <input type="text" id="txtIndex" name="ctl00$MainContent$txtIndex" class="none" />
          <input type="text" id="txtCurrentID" name="ctl00$MainContent$txtCurrentID" class="none" />
        </form></body></html>`);
      }

      // F-DES1013 (作業入力ページ)
      if (params.has("btnScore")) {
        // btnScore postback は「今セッションに読み込まれている運行」に対して行われる
        // (要求 URL の OpeNo は見ない) — sticky 挙動そのもの。
        recalculatedViewStates.push(params.get("__VIEWSTATE") ?? "");
        return html(stickyWorkFormHtml(loaded ?? "A", { recalculated: true }));
      }
      // GET (fetchEditPageHtml)。既に別の運行が読み込み済みならそれを返す
      // (要求 OpeNo は無視、実機確定 2026-07-29)。
      const requestedOp: "A" | "B" = url.includes(OPE_A) ? "A" : "B";
      if (loaded === null) loaded = requestedOp;
      return html(stickyWorkFormHtml(loaded));
    }) as FetchLike;
    return { fetchImpl, recalculatedViewStates };
  }

  it("silently recalculates the stale operation A when B is processed without releasing first (reproduces the bug)", async () => {
    const jar = createCookieJar();
    const { fetchImpl, recalculatedViewStates } = stickySessionFetch();

    await recalculateWork(jar, OPE_A, START_A, fetchImpl);
    // release を挟まずに B を処理する — cron 経路 (修正前) と同じ手順。
    const resultB = await recalculateWork(jar, OPE_B, START_B, fetchImpl);

    // ok:true が返る (エラーにならない) が、実際に再集計されたのは両方とも A。
    expect(resultB).toBeTruthy();
    expect(recalculatedViewStates).toEqual(["VS-WORK-A", "VS-WORK-A"]);
  });

  it("recalculates the correct operation when releaseLoadedOperation runs between the two (the fix)", async () => {
    const jar = createCookieJar();
    const { fetchImpl, recalculatedViewStates } = stickySessionFetch();

    await recalculateWork(jar, OPE_A, START_A, fetchImpl);
    await releaseLoadedOperation(jar, fetchImpl);
    await recalculateWork(jar, OPE_B, START_B, fetchImpl);

    expect(recalculatedViewStates).toEqual(["VS-WORK-A", "VS-WORK-B"]);
  });
});

// Refs #633-23 (#647 の続き): 1697 を実機で叩いた結果、生の HTTP 500 が
// 「編集ロック中のため...」の文言に変わり、ExclusionFlag ロックが真因と確定した。
// cron 経路は「セッションに1件だけ読み込み済み」問題 (releaseLoadedOperation) だけ
// でなく、ExclusionFlag そのもの (unlockOperation/btnInitialize) にも対処が要る。
// recalculateByScore 自体が GET の前に無条件で unlockOperation を呼ぶ設計に
// なった (ユーザー指示 2026-08-04「取得時にロック解除いるよ」→「recalculateByScore
// 本体に入れて」)。recalculateWork/recalculateExpense のどちらもこれを通る。
describe("recalculateByScore unconditional unlock (Refs #633-23)", () => {
  it("recalculateWork always unlocks before GET, even when there was no stuck lock", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(), // unlockOperation (無条件、前)
      html(workFormHtml()), html(workFormHtml({ recalculated: true, linkSysDisabled: false })), // GET+POST btnScore
    ]);
    const result = await recalculateWork(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.linkSysEnabled).toBe(true);
    expect(result.unlocked).toBe(true);
  });

  it("recalculateExpense also unlocks before GET (shares recalculateByScore)", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(), // unlockOperation (無条件、前)
      html(expenseFormHtml({ rows: 1 })), html(expenseFormHtml({ rows: 1, recalculated: true })), // GET+POST btnScore
    ]);
    const result = await recalculateExpense(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.unlocked).toBe(true);
  });

  it("still throws TheearthEditLockedError as a backstop if the lock is returned even after unlocking (real conflict, not a stale lock)", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(), // unlockOperation (無条件、前) — 効かなかった
      html(WORK_LOCKED_HTML), // GET — それでもロック中の空ページ (backstop が検知)
      // これ以降 fetch が呼ばれたら sequenceFetch が "unexpected extra fetch call" で
      // 検知する — リトライしないことの証明 (検知 → 解除 → やり直し、の分岐は無い)。
    ]);
    await expect(recalculateWork(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(TheearthEditLockedError);
  });
});

// releaseLoadedOperation (セッションの読み込み済みポインタ解放、Refs #645) の
// 前後呼び出しは DO 側 (runOperationZip 等) に残したまま触っていない
// (ユーザー指示「無駄に差分を増やさない」) — この関数が持つのは
// recalculateWork (→ recalculateByScore の無条件 unlockOperation) + 成功後の
// 自己解放 (selfUnlocked) だけ。
describe("recalculateWorkUnattended (Refs #633-23)", () => {
  it("unlocks unconditionally before recalculating, then self-unlocks the lock it just took", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(), // recalculateWork → recalculateByScore の unlockOperation (無条件、前)
      html(workFormHtml()), html(workFormHtml({ recalculated: true, linkSysDisabled: false })), // GET+POST btnScore
      ...unlockResponses(), // unlockOperation (自分のロックの後始末)
    ]);
    const result = await recalculateWorkUnattended(jar, OPE_NO, START_OPE, fetchImpl);
    expect(result.linkSysEnabled).toBe(true);
    expect(result.unlocked).toBe(true);
    expect(result.selfUnlocked).toBe(true);
  });

  it("propagates TheearthEditLockedError (real conflict) without self-unlocking", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(), // recalculateByScore の unlockOperation (無条件、前) — 効かなかった
      html(WORK_LOCKED_HTML), // GET — それでもロック中 (本物の競合、backstop)
      // これ以降 fetch が呼ばれたら sequenceFetch が "unexpected extra fetch call" で
      // 検知する — 失敗時は self-unlock を一切行わないことの証明。
    ]);
    await expect(recalculateWorkUnattended(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(TheearthEditLockedError);
  });

  it("propagates other errors (btnScore missing) without self-unlocking", async () => {
    const jar = createCookieJar();
    const fetchImpl = sequenceFetch([
      ...unlockResponses(), // recalculateByScore の unlockOperation (無条件、前)
      html(workFormHtml({ scoreButton: false })), // GET — ロックではない別のエラー
      // これ以降 fetch が呼ばれたら sequenceFetch が "unexpected extra fetch call" で
      // 検知する — self-unlock が一切走らないことの証明。
    ]);
    await expect(recalculateWorkUnattended(jar, OPE_NO, START_OPE, fetchImpl)).rejects.toThrow(/btnScore/);
  });
});

// --- F-DES1011 運行データ修正フォーム fixture --------------------------------

function reviseFormHtml(opts: {
  driver1?: string | null;
  vehicle?: string | null;
  branch?: string | null;
  dist?: string;
  regButton?: boolean;
} = {}): string {
  return `<html><body><form>
    <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-REVISE" />
    ${opts.driver1 === null ? "" : `<input type="text" id="txtDriver1" name="txtDriver1" value="${opts.driver1 ?? "1405"}" />`}
    ${opts.vehicle === null ? "" : `<input type="text" id="txtVehicle" name="txtVehicle" value="${opts.vehicle ?? "6572"}" />`}
    ${opts.branch === null ? "" : `<input type="text" id="txtBranch" name="txtBranch" value="${opts.branch ?? "8"}" />`}
    <input type="text" id="txtDist" name="txtDist" value="${opts.dist ?? "1890.2"}" />
    ${opts.regButton === false ? "" : '<input type="submit" id="btnReg" name="btnReg" value="登録" />'}
  </form></body></html>`;
}

describe("getSecondDriver", () => {
  const page = (input: string, select = "", action = "") =>
    html(`<html><body><form${action}>${input}${select}</form></body></html>`);
  const input = (attrs: string) => `<input name="x" type="text" id="txtDriver2" ${attrs}/>`;
  const select = (options: string) => `<select name="y" id="ddl2Man"><option value=""></option>${options}</select>`;
  const get = (res: Response) => getSecondDriver(createCookieJar(), OPE_NO, START_OPE, sequenceFetch([res]));

  it("2マン運行は 2 人目の CD と名前を返す", async () => {
    const options = '<option value="0000001405">丙野　三郎</option><option selected="selected" value="0000001406">丁野 &amp; 四郎</option>';
    expect(await get(page(input('value="1406"'), select(options)))).toEqual({ cd: "1406", name: "丁野 & 四郎" });
  });

  it("1 人乗務 (value が空 / 無い) は null", async () => {
    expect(await get(page(input('value=""'), select("")))).toBeNull();
    expect(await get(page(input(""), select("")))).toBeNull();
  });

  it("名前が選択肢から取れなくても CD は返す", async () => {
    expect(await get(page(input('value="1406"')))).toEqual({ cd: "1406", name: null });
    expect(await get(page(input('value="1406"'), select("")))).toEqual({ cd: "1406", name: null });
    expect(await get(page(input('value="1406"'), select('<option selected="selected" value=""> </option>')))).toEqual({
      cd: "1406",
      name: null,
    });
  });

  it("欄が無いページ・別の運行のページは 1 人乗務と扱わず失敗にする", async () => {
    await expect(get(page(""))).rejects.toThrow(/txtDriver2/);
    const other = ' action="./F-DES1040.aspx?OpeNo=9999999999999999999999"';
    await expect(get(page(input('value="1406"'), "", other))).rejects.toThrow(/異なる運行/);
  });
});

describe("getReviseForm", () => {
  it("parses driver / vehicle / branch and detects a filled form", async () => {
    const jar = createCookieJar();
    const form = await getReviseForm(jar, OPE_NO, START_OPE, sequenceFetch([html(reviseFormHtml())]));
    expect(form).toMatchObject({
      opeNo: OPE_NO,
      startOpe: START_OPE,
      driver1: "1405",
      vehicle: "6572",
      branch: "8",
      formFilled: true,
    });
  });

  it("reports formFilled=false when probe fields are all empty (JS PageLoad 依存の未充填フォーム)", async () => {
    const jar = createCookieJar();
    const page = reviseFormHtml({ driver1: "", vehicle: "", branch: "", dist: "" });
    const form = await getReviseForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.formFilled).toBe(false);
    expect(form.driver1).toBe("");
  });

  it("falls back to empty strings when vehicle / branch fields are absent", async () => {
    const jar = createCookieJar();
    const page = reviseFormHtml({ vehicle: null, branch: null });
    const form = await getReviseForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.vehicle).toBe("");
    expect(form.branch).toBe("");
    expect(form.formFilled).toBe(true); // txtDist が非空
  });

  it("throws when txtDriver1 is missing", async () => {
    const jar = createCookieJar();
    await expect(
      getReviseForm(jar, OPE_NO, START_OPE, sequenceFetch([html(reviseFormHtml({ driver1: null }))])),
    ).rejects.toThrow(/txtDriver1/);
  });

  it("rejects invalid params and maps GET failures", async () => {
    const jar = createCookieJar();
    await expect(getReviseForm(jar, "123", START_OPE, sequenceFetch([]))).rejects.toThrow(ReportParamError);
    await expect(getReviseForm(jar, OPE_NO, "bad", sequenceFetch([]))).rejects.toThrow(ReportParamError);
    const jar1 = createCookieJar();
    await expect(getReviseForm(jar1, OPE_NO, START_OPE, sequenceFetch([status(500)]))).rejects.toThrow(
      TheearthClientError,
    );
    const jar2 = createCookieJar();
    await expect(getReviseForm(jar2, OPE_NO, START_OPE, sequenceFetch([html(LOGIN_REDIRECT_HTML)]))).rejects.toThrow(
      VenusSessionExpiredError,
    );
  });
});

describe("saveDriverFromPage", () => {
  const baseParams = { opeNo: OPE_NO, startOpe: START_OPE, driver1: "2001" };

  it("posts the full serialized form (from the fetched page) with the new driver CD", async () => {
    const bodies: string[] = [];
    const fetchImpl = recordingFetch([html(reviseFormHtml({ driver1: "2001" }))], bodies);
    const jar = createCookieJar();
    const result = await saveDriverFromPage(jar, reviseFormHtml(), baseParams, fetchImpl);
    expect(result.driver1After).toBe("2001");
    // fetch は postback の 1 回だけ (登録前の fresh GET はしない — 2 回目の GET は
    // 初期値が空で返る実機挙動のため、取得時ページをそのまま使う)
    expect(bodies).toHaveLength(1);
    const sent = new URLSearchParams(bodies[0]);
    expect(sent.get("txtDriver1")).toBe("2001");
    expect(sent.get("txtVehicle")).toBe("6572"); // 変更しないフィールドも丸ごと送る
    expect(sent.get("btnReg")).toBe("登録");
    expect(sent.get("__VIEWSTATE")).toBe("VS-REVISE"); // 取得時ページの viewstate
  });

  it("returns null when the response is not the revise page anymore", async () => {
    const fetchImpl = sequenceFetch([html("<html><body>登録後の別画面</body></html>")]);
    const jar = createCookieJar();
    const result = await saveDriverFromPage(jar, reviseFormHtml(), baseParams, fetchImpl);
    expect(result.driver1After).toBeNull();
  });

  it("throws when the response echoes a different driver CD (theearth 側で拒否)", async () => {
    const fetchImpl = sequenceFetch([html(reviseFormHtml({ driver1: "1405" }))]);
    const jar = createCookieJar();
    await expect(saveDriverFromPage(jar, reviseFormHtml(), baseParams, fetchImpl)).rejects.toThrow(
      /反映されませんでした/,
    );
  });

  it("refuses to save when the page is not filled (既存データを空で上書きしない)", async () => {
    const page = reviseFormHtml({ driver1: "", vehicle: "", branch: "", dist: "" });
    const jar = createCookieJar();
    await expect(saveDriverFromPage(jar, page, baseParams, sequenceFetch([]))).rejects.toThrow(/初期値が空/);
  });

  it("rejects an invalid driver CD", async () => {
    const jar = createCookieJar();
    await expect(
      saveDriverFromPage(jar, reviseFormHtml(), { ...baseParams, driver1: "abc" }, sequenceFetch([])),
    ).rejects.toThrow(ReportParamError);
    await expect(
      saveDriverFromPage(jar, reviseFormHtml(), { ...baseParams, driver1: "123456789" }, sequenceFetch([])),
    ).rejects.toThrow(ReportParamError);
  });

  it("throws when txtDriver1 / btnReg are missing from the page", async () => {
    const jar1 = createCookieJar();
    await expect(
      saveDriverFromPage(jar1, reviseFormHtml({ driver1: null }), baseParams, sequenceFetch([])),
    ).rejects.toThrow(/txtDriver1/);
    const jar2 = createCookieJar();
    await expect(
      saveDriverFromPage(jar2, reviseFormHtml({ regButton: false }), baseParams, sequenceFetch([])),
    ).rejects.toThrow(/btnReg/);
  });

  it("throws on the other-user-editing conflict message", async () => {
    const conflictHtml = "<html><body>他ユーザー編集中のため処理を中止しました。</body></html>";
    const jar = createCookieJar();
    await expect(
      saveDriverFromPage(jar, reviseFormHtml(), baseParams, sequenceFetch([html(conflictHtml)])),
    ).rejects.toThrow(/他ユーザー/);
  });

  it("falls back to the 登録 label when btnReg has no value attribute", async () => {
    const page = reviseFormHtml().replace('name="btnReg" value="登録"', 'name="btnReg"');
    const bodies: string[] = [];
    const fetchImpl = recordingFetch([html(reviseFormHtml({ driver1: "2001" }))], bodies);
    const jar = createCookieJar();
    await saveDriverFromPage(jar, page, baseParams, fetchImpl);
    expect(new URLSearchParams(bodies[0]).get("btnReg")).toBe("登録");
  });

  it("throws on non-ok POST / login redirect after POST", async () => {
    const jar1 = createCookieJar();
    await expect(
      saveDriverFromPage(jar1, reviseFormHtml(), baseParams, sequenceFetch([status(500)])),
    ).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(
      saveDriverFromPage(jar2, reviseFormHtml(), baseParams, sequenceFetch([html(LOGIN_REDIRECT_HTML)])),
    ).rejects.toThrow(VenusSessionExpiredError);
  });
});

describe("getReviseFormPage", () => {
  it("returns the form together with the fetched page html for postback reuse", async () => {
    const page = reviseFormHtml();
    const jar = createCookieJar();
    const result = await getReviseFormPage(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(result.form.driver1).toBe("1405");
    expect(result.pageHtml).toBe(page);
  });
});

describe("throwGetError (GET 失敗時の ASP.NET エラー要約)", () => {
  it("maps a 302 to the login page to VenusSessionExpiredError before reading the body", async () => {
    const toLogin = new Response(null, { status: 302, headers: { location: "/F-OES1010[Login].aspx?mode=timeout" } });
    await expect(verifyReadNoDescending(createCookieJar(), sequenceFetch([toLogin]))).rejects.toThrow(
      new VenusSessionExpiredError("表示条件指定ページがログイン画面へ転送されました — theearth セッションが切れています"),
    );
  });

  it("keeps a 302 elsewhere as the generic HTTP error", async () => {
    const elsewhere = new Response(null, { status: 302, headers: { location: "/F-GOS0030[DataDisplayConfig].aspx" } });
    await expect(verifyReadNoDescending(createCookieJar(), sequenceFetch([elsewhere]))).rejects.toThrow(
      /HTTP 302 を返しました$/,
    );
  });

  it("appends the error snippet from the response body", async () => {
    const res = new Response("<html><head><title>Runtime Error</title></head><body>x</body></html>", { status: 500 });
    const jar = createCookieJar();
    await expect(verifyReadNoDescending(jar, sequenceFetch([res]))).rejects.toThrow(
      /HTTP 500 を返しました — Runtime Error/,
    );
  });

  it("throws with the status alone when the body is empty", async () => {
    const jar = createCookieJar();
    await expect(
      verifyReadNoDescending(jar, sequenceFetch([new Response("", { status: 500 })])),
    ).rejects.toThrow(/HTTP 500 を返しました$/);
  });

  it("throws with the status alone when the body cannot be read", async () => {
    const broken = {
      ok: false,
      status: 502,
      headers: new Headers(),
      text: () => Promise.reject(new Error("boom")),
    } as unknown as Response;
    const jar = createCookieJar();
    await expect(verifyReadNoDescending(jar, sequenceFetch([broken]))).rejects.toThrow(
      /HTTP 502 を返しました$/,
    );
  });
});

describe("findSelectNameById 経由の eventCd 上書き (select に name が無いケース)", () => {
  it("throws when the event select has no name attribute", async () => {
    // 更新ボタンはあるが eddlEventName select に name 属性が無い delta
    const delta = workDelta(`
      <input type="submit" id="lstWork_btnUpdateButton_0" name="lstWork$ctrl0$btnUpdateButton" value="" />
      <select id="lstWork_eddlEventName_0"><option value="301">休憩</option></select>
    `);
    const envelope = JSON.stringify({ v: 2, panelId: "UpdatePanel1", hidden: {}, delta });
    const jar = createCookieJar();
    await expect(
      saveWorkRowFromPage(
        jar,
        envelope,
        { opeNo: OPE_NO, startOpe: START_OPE, ctrlIndex: 0, eventCd: "202" },
        sequenceFetch([]),
      ),
    ).rejects.toThrow(/eddlEventName/);
  });
});

describe("work parse edge cases", () => {
  it("falls back to empty strings for missing display spans and empty selects", async () => {
    const page = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS" />
      <span id="lstWork_lblEventCD_0">301</span>
      <select id="lstWork_iddlEventName_1" name="lstWork$ctrl1$iddlEventName"></select>
    </form></body></html>`;
    const jar = createCookieJar();
    const form = await getWorkForm(jar, OPE_NO, START_OPE, sequenceFetch([html(page)]));
    expect(form.workRows).toHaveLength(1);
    expect(form.workRows[0].eventCd).toBe("301");
    expect(form.workRows[0].eventName).toBe(""); // span 欠落は "" にフォールバック
    expect(form.eventOptions).toEqual([]); // option 0 件の select
  });
});

// --- F-DES1012 給油 新規行テンプレート fixture ---------------------------------

function fuelTemplateRowHtml(ctrlIndex: number | null, v: { insertButton?: boolean; noQuantity?: boolean } = {}): string {
  const name = (field: string) => (ctrlIndex === null ? `lstFuel$${field}` : `lstFuel$ctrl${ctrlIndex}$${field}`);
  return `
    ${v.insertButton === false ? "" : `<input type="submit" name="${name("btnInsertButton")}" value="" />`}
    <input type="text" name="${name("itxtSupplyCategory")}" value="" />
    <input type="text" name="${name("itxtSupplyStation")}" value="" />
    <input type="text" name="${name("itxtSupplyType")}" value="" />
    <input type="text" name="${name("itxtDateTime")}" value="" />
    ${v.noQuantity ? "" : `<input type="text" name="${name("itxtQuantuty")}" value="" />`}
  `;
}

describe("addFuelRow", () => {
  const baseParams = {
    opeNo: OPE_NO,
    startOpe: START_OPE,
    supplyCategory: "1",
    supplyStation: "1",
    supplyType: "1",
    dateTime: "26/07/07 10:29",
    quantity: "100.0",
  };

  function pageWithTemplate(rows: number, tpl: string): string {
    const rowHtml = Array.from({ length: rows }, (_, i) => fuelDisplayRowHtml(i)).join("\n");
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-FUEL" />
      ${rowHtml}
      ${tpl}
    </form></body></html>`;
  }

  it("編集ロック中は「新規行ボタンが見つかりません」ではなくロックのエラーにする", async () => {
    await expect(addFuelRow(createCookieJar(), baseParams, sequenceFetch([html(WORK_LOCKED_HTML)]))).rejects.toThrow("編集ロック中");
  });

  it("posts the template fields with btnInsertButton (ctrl-indexed name form)", async () => {
    const bodies: string[] = [];
    const page = pageWithTemplate(0, fuelTemplateRowHtml(2));
    const fetchImpl = recordingFetch([html(page), html(pageWithTemplate(1, fuelTemplateRowHtml(2)))], bodies);
    const jar = createCookieJar();
    const result = await addFuelRow(jar, baseParams, fetchImpl);
    expect(result.fuelRows).toHaveLength(1);
    const sent = new URLSearchParams(bodies[1]);
    expect(sent.get("lstFuel$ctrl2$itxtSupplyCategory")).toBe("1");
    expect(sent.get("lstFuel$ctrl2$itxtDateTime")).toBe("26/07/07 10:29");
    expect(sent.get("lstFuel$ctrl2$itxtQuantuty")).toBe("100.0");
    expect(sent.get("lstFuel$ctrl2$btnInsertButton")).toBe("");
    expect(sent.get("__VIEWSTATE")).toBe("VS-FUEL");
  });

  it("accepts the index-less template name form", async () => {
    const bodies: string[] = [];
    const page = pageWithTemplate(0, fuelTemplateRowHtml(null));
    const fetchImpl = recordingFetch([html(page), html(pageWithTemplate(1, fuelTemplateRowHtml(null)))], bodies);
    const jar = createCookieJar();
    await addFuelRow(jar, baseParams, fetchImpl);
    expect(new URLSearchParams(bodies[1]).get("lstFuel$itxtSupplyCategory")).toBe("1");
  });

  it("re-reads the page when the insert response has no fuel rows and fails loudly when still empty", async () => {
    const page = pageWithTemplate(0, fuelTemplateRowHtml(0));
    const jar1 = createCookieJar();
    const result = await addFuelRow(
      jar1,
      baseParams,
      sequenceFetch([html(page), html(page), html(pageWithTemplate(1, fuelTemplateRowHtml(1)))]),
    );
    expect(result.fuelRows).toHaveLength(1);
    const jar2 = createCookieJar();
    await expect(
      addFuelRow(jar2, baseParams, sequenceFetch([html(page), html(page), html(page)])),
    ).rejects.toThrow(/追加後も給油行を確認できませんでした/);
  });

  it("throws when the insert button / a template field is missing", async () => {
    const jar1 = createCookieJar();
    await expect(
      addFuelRow(jar1, baseParams, sequenceFetch([html(pageWithTemplate(0, fuelTemplateRowHtml(0, { insertButton: false })))])),
    ).rejects.toThrow(/btnInsertButton/);
    const jar2 = createCookieJar();
    await expect(
      addFuelRow(jar2, baseParams, sequenceFetch([html(pageWithTemplate(0, fuelTemplateRowHtml(0, { noQuantity: true })))])),
    ).rejects.toThrow(/itxtQuantuty/);
  });

  it("throws on the other-user-editing conflict message and rejects invalid params", async () => {
    const conflictHtml = "<html><body>他ユーザー編集中のため処理を中止しました。</body></html>";
    const jar = createCookieJar();
    await expect(
      addFuelRow(jar, baseParams, sequenceFetch([html(pageWithTemplate(0, fuelTemplateRowHtml(0))), html(conflictHtml)])),
    ).rejects.toThrow(/他ユーザー/);
    await expect(addFuelRow(jar, { ...baseParams, opeNo: "x" }, sequenceFetch([]))).rejects.toThrow(ReportParamError);
  });

  it("throws on non-ok GET / login redirect", async () => {
    const jar1 = createCookieJar();
    await expect(addFuelRow(jar1, baseParams, sequenceFetch([status(500)]))).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(addFuelRow(jar2, baseParams, sequenceFetch([html(LOGIN_REDIRECT_HTML)]))).rejects.toThrow(
      VenusSessionExpiredError,
    );
  });
});

describe("deleteFuelRow", () => {
  const baseParams = { opeNo: OPE_NO, startOpe: START_OPE, ctrlIndex: 0 };

  function fuelPage(rows: number, opts: { deleteButton?: boolean } = {}): string {
    const rowHtml = Array.from({ length: rows }, (_, i) => fuelDisplayRowHtml(i, { deleteButton: opts.deleteButton })).join("\n");
    return `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-FUEL" />
      ${rowHtml}
      ${fuelTemplateRowHtml(rows)}
    </form></body></html>`;
  }

  it("posts btnDeleteButton with the lstFuel text inputs and returns the refreshed rows", async () => {
    const bodies: string[] = [];
    const fetchImpl = recordingFetch([html(fuelPage(2)), html(fuelPage(1))], bodies);
    const jar = createCookieJar();
    const result = await deleteFuelRow(jar, baseParams, fetchImpl);
    expect(result.fuelRows).toHaveLength(1);
    const sent = new URLSearchParams(bodies[1]);
    expect(sent.get("lstFuel$ctrl0$btnDeleteButton")).toBe("");
    expect(sent.get("__VIEWSTATE")).toBe("VS-FUEL");
    // テンプレート行 (itxt*) も body に含む (欠落フィールドの FuelCheck 500 回避、Refs #199)
    expect(sent.get("lstFuel$ctrl2$itxtQuantuty")).toBe("");
  });

  it("re-reads the page when the delete response doesn't re-render, and fails loudly when the count didn't decrease", async () => {
    // 再 GET で減っているケース → 成功
    const jar1 = createCookieJar();
    const result = await deleteFuelRow(
      jar1,
      baseParams,
      sequenceFetch([html(fuelPage(2)), html(fuelPage(2)), html(fuelPage(1))]),
    );
    expect(result.fuelRows).toHaveLength(1);
    // 再 GET でも減っていないケース → 無音 no-op として loud fail
    const jar2 = createCookieJar();
    await expect(
      deleteFuelRow(jar2, baseParams, sequenceFetch([html(fuelPage(2)), html(fuelPage(2)), html(fuelPage(2))])),
    ).rejects.toThrow(/行数が減っていません/);
  });

  it("rejects malformed params and an unknown ctrlIndex", async () => {
    const jar = createCookieJar();
    await expect(deleteFuelRow(jar, { ...baseParams, opeNo: "x" }, sequenceFetch([]))).rejects.toThrow(ReportParamError);
    await expect(deleteFuelRow(jar, { ...baseParams, startOpe: "x" }, sequenceFetch([]))).rejects.toThrow(ReportParamError);
    await expect(
      deleteFuelRow(jar, { ...baseParams, ctrlIndex: 5 }, sequenceFetch([html(fuelPage(2))])),
    ).rejects.toThrow(/ctrlIndex=5/);
  });

  it("throws when the delete button is missing", async () => {
    const jar = createCookieJar();
    await expect(
      deleteFuelRow(jar, baseParams, sequenceFetch([html(fuelPage(2, { deleteButton: false }))])),
    ).rejects.toThrow(/btnDeleteButton/);
  });

  it("throws on the other-user-editing conflict message", async () => {
    const conflictHtml = "<html><body>他ユーザー編集中のため処理を中止しました。</body></html>";
    const jar = createCookieJar();
    await expect(
      deleteFuelRow(jar, baseParams, sequenceFetch([html(fuelPage(2)), html(conflictHtml)])),
    ).rejects.toThrow(/他ユーザー/);
  });

  it("throws on non-ok GET / login redirect / non-ok POST", async () => {
    const jar1 = createCookieJar();
    await expect(deleteFuelRow(jar1, baseParams, sequenceFetch([status(500)]))).rejects.toThrow(TheearthClientError);
    const jar2 = createCookieJar();
    await expect(deleteFuelRow(jar2, baseParams, sequenceFetch([html(LOGIN_REDIRECT_HTML)]))).rejects.toThrow(
      VenusSessionExpiredError,
    );
    const jar3 = createCookieJar();
    await expect(
      deleteFuelRow(jar3, baseParams, sequenceFetch([html(fuelPage(2)), status(500)])),
    ).rejects.toThrow(TheearthClientError);
  });
});

describe("findEnclosingUpdatePanelId", () => {
  it("returns the last UpdatePanel appearing before the anchor", () => {
    const html = `<div id="OuterUpdatePanel"></div><div id="UpdatePanel1"><input id="btn"></div>`;
    expect(findEnclosingUpdatePanelId(html, "btn")).toBe("UpdatePanel1");
  });

  it("falls back to the first UpdatePanel when the anchor is not found", () => {
    const html = `<div id="UpdatePanel1"><input id="other"></div>`;
    // anchor 'missing' が無い → 全体走査、UpdatePanel が anchor 位置(=末尾)より前なので拾える
    expect(findEnclosingUpdatePanelId(html, "missing")).toBe("UpdatePanel1");
  });

  it("falls back to the first UpdatePanel when none precedes the anchor", () => {
    const html = `<input id="btn"><div id="UpdatePanel1"></div>`;
    expect(findEnclosingUpdatePanelId(html, "btn")).toBe("UpdatePanel1");
  });

  it("returns null when there is no UpdatePanel at all", () => {
    expect(findEnclosingUpdatePanelId(`<input id="btn">`, "btn")).toBeNull();
  });
});

// --- F-NRS1010 [運転日報] fixture --------------------------------------------
// 行 prefix は `MainContent_T1_lstOperation_` (`T1_` あり) で F-DES1010
// (`MainContent_lstOperation_`) と紛らわしいが別物 (theearth-venus skill
// 「運転日報 F-NRS1010 = 作業時間の一括取得元」節)。

function nrsRowHtml(row: number, v: {
  operationNo?: string;
  workEndDateTime?: string;
  omitDetails?: boolean;
} = {}): string {
  const id = (field: string) => `MainContent_T1_lstOperation_${field}_${row}`;
  return `
    <span id="${id("lblOperationNo")}">${v.operationNo ?? `NRS${row}`}</span>
    <span id="${id("lblStartDateTime")}">2026/07/01 8:00:00</span>
    <span id="${id("lblWorkEndDateTime")}">${v.workEndDateTime ?? "07/01 18:00"}</span>
    ${v.omitDetails ? "" : `
    <span id="${id("lblDriverState1Min")}">8:10</span>
    <span id="${id("lblDriverState2Min")}">1:20</span>
    <span id="${id("lblDriverState3Min")}">0:30</span>
    <span id="${id("lblDriverState4Min")}">0:00</span>
    <span id="${id("lblDriverState5Min")}">2:40</span>
    <span id="${id("lblIntankFuel1")}">120.5</span>
    <span id="${id("lblSSFuel1")}">30.0</span>`}
  `;
}

/** F-NRS1030 [ETC利用明細書] の行 (`ucDataSelect` 配下、値は架空)。 */
function etcRowHtml(row: number, operationNo: string, workEnd: string): string {
  const id = (field: string) => `MainContent_ucDataSelect_lstOperation_${field}_${row}`;
  return `
    <span id="${id("lblOperationNo")}">${operationNo}</span>
    <span id="${id("lblStartDateTime")}">2026/12/21 6:00:00</span>
    <span id="${id("lblWorkEndDateTime")}">${workEnd}</span>`;
}

describe("harvestEtcUsageReport (F-NRS1030)", () => {
  const range = { from: "2026/12/21 11:30", to: "2026/12/21 13:00" };

  it("reads the ucDataSelect rows of F-NRS1030 and keeps the window (他の一覧の行は拾わない)", async () => {
    const jar = createCookieJar();
    const calls: string[] = [];
    const page = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-ETC" />
      ${etcRowHtml(0, "E1", "12/21 12:50")}
      ${etcRowHtml(1, "E2", "12/21 11:40")}
      ${etcRowHtml(2, "E-OLD", "12/21 11:00")}
      ${reportRowHtml(0, { operationNo: "DES", workEndDateTime: "12/21 12:00" })}
    </form></body></html>`;
    const fetchImpl = (async (url: unknown) => {
      calls.push(String(url));
      return html(page);
    }) as FetchLike;
    const rows = await harvestEtcUsageReport(jar, range, fetchImpl);
    expect(rows.map((r) => r.operationNo)).toEqual(["E1", "E2"]);
    expect(rows[0]).toEqual({
      operationNo: "E1",
      startDateTime: "2026/12/21 6:00:00",
      workEndDateTime: "2026/12/21 12:50",
    });
    expect(calls).toEqual(["https://theearth-np.com/F-NRS1030[ETCUsageReport].aspx"]);
  });

  it("rejects a malformed range before any fetch (既定引数の分岐もここで通す)", async () => {
    const jar = createCookieJar();
    await expect(harvestEtcUsageReport(jar, { from: "bad", to: range.to })).rejects.toThrow(ReportParamError);
  });
});

describe("harvestDailyOperationReport (F-NRS1010)", () => {
  const range = { from: "2026/07/01 00:00", to: "2026/07/01 23:59" };

  it("parses T1_-prefixed rows including work times and fuel (missing spans → null)", async () => {
    const jar = createCookieJar();
    const page = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-NRS" />
      ${nrsRowHtml(0, { operationNo: "A", workEndDateTime: "07/01 18:00" })}
      ${nrsRowHtml(1, { operationNo: "B", workEndDateTime: "07/01 12:00", omitDetails: true })}
      ${nrsRowHtml(2, { operationNo: "C", workEndDateTime: "06/30 23:50" })}
    </form></body></html>`;
    const rows = await harvestDailyOperationReport(jar, range, sequenceFetch([html(page)]));
    expect(rows.map((r) => r.operationNo)).toEqual(["A", "B"]);
    expect(rows[0]).toMatchObject({
      startDateTime: "2026/07/01 8:00:00",
      workEndDateTime: "2026/07/01 18:00",
      driverState1Min: "8:10",
      driverState2Min: "1:20",
      driverState3Min: "0:30",
      driverState4Min: "0:00",
      driverState5Min: "2:40",
      intankFuel1: "120.5",
      ssFuel1: "30.0",
    });
    // span が無い列は null (「0」をでっち上げない)
    expect(rows[1].driverState1Min).toBeNull();
    expect(rows[1].driverState5Min).toBeNull();
    expect(rows[1].intankFuel1).toBeNull();
    expect(rows[1].ssFuel1).toBeNull();
  });

  it("keeps the two grids apart: DES parser ignores T1_ rows and vice versa", async () => {
    const jar = createCookieJar();
    const mixed = `<html><body><form>
      <input type="hidden" id="__VIEWSTATE" name="__VIEWSTATE" value="VS-MIX" />
      ${reportRowHtml(0, { operationNo: "DES", workEndDateTime: "07/01 18:00" })}
      ${reportRowHtml(1, { operationNo: "DES-OLD", workEndDateTime: "06/30 23:50" })}
      ${nrsRowHtml(0, { operationNo: "NRS", workEndDateTime: "07/01 17:00" })}
      ${nrsRowHtml(1, { operationNo: "NRS-OLD", workEndDateTime: "06/30 23:40" })}
    </form></body></html>`;
    const nrsRows = await harvestDailyOperationReport(jar, range, sequenceFetch([html(mixed)]));
    expect(nrsRows.map((r) => r.operationNo)).toEqual(["NRS"]);
    const desRows = await harvestDailyReport(jar, range, sequenceFetch([html(mixed)]));
    expect(desRows.map((r) => r.operationNo)).toEqual(["DES"]);
  });

  it("rejects a malformed range before any fetch (既定引数の分岐もここで通す)", async () => {
    const jar = createCookieJar();
    await expect(harvestDailyOperationReport(jar, { from: "bad", to: range.to })).rejects.toThrow(
      ReportParamError,
    );
  });
});
