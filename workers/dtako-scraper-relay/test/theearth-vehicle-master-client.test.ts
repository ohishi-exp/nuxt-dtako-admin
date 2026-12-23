import { describe, expect, it, vi } from "vitest";
import { createCookieJar, VenusSessionExpiredError } from "../src/theearth-client";
import { fetchVehicleMasterCsv } from "../src/theearth-vehicle-master-client";

/** `車輌CD,車輌名` + 改行 + `1,a` の Shift_JIS */
const SJIS = new Uint8Array([0x8e, 0xd4, 0xe7, 0x71, 0x43, 0x44, 0x2c, 0x8e, 0xd4, 0xe7, 0x71, 0x96, 0xbc, 0x0a, 0x31, 0x2c, 0x61]);
const PAGE = `<form><input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="vs" />
<input type="file" name="fupCSV" id="fupCSV" /><input type="submit" name="btnUpload" id="btnUpload" value="CSVファイル取込" />
<input type="submit" name="btnUpdate2" id="btnUpdate2" value="マスター更新" />
<input type="submit" name="btnDownload" id="btnDownload" value="CSVファイル出力" /></form>`;

function run(page: Response, csv?: Response) {
  const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => (init?.method === "POST" ? csv! : page));
  return { fetchImpl, result: fetchVehicleMasterCsv(createCookieJar(), fetchImpl as unknown as typeof fetch) };
}

describe("fetchVehicleMasterCsv", () => {
  it("出力ボタンだけを押し (取込・更新は送らない)、CSV のバイト列をそのまま返す", async () => {
    const { fetchImpl, result } = run(new Response(PAGE), new Response(SJIS));
    expect(new Uint8Array(await result)).toEqual(SJIS);
    const [url, init] = fetchImpl.mock.calls[1];
    expect(String(url)).toBe("https://theearth-np.com/F-MOS0010[MasterCSVmanagement].aspx?para=Vehicle");
    const sent = new URLSearchParams(String(init!.body));
    expect([...sent.keys()]).toEqual(["__VIEWSTATE", "btnDownload"]);
  });
  it("ログイン画面へ戻されたらセッション切れにする (ページ・CSV のどちらでも)", async () => {
    const login = () => new Response("", { status: 302, headers: { location: "/F-OES1010[Login].aspx" } });
    await expect(run(login()).result).rejects.toBeInstanceOf(VenusSessionExpiredError);
    await expect(run(new Response(PAGE), login()).result).rejects.toBeInstanceOf(VenusSessionExpiredError);
  });
  it("ボタンが無い・HTML が返る・HTTP エラーは投げる", async () => {
    await expect(run(new Response("<html></html>")).result).rejects.toThrow("出力ボタンがありません (HTTP 200)");
    await expect(run(new Response(PAGE), new Response("\n<html></html>")).result).rejects.toThrow("CSV を返しませんでした (HTTP 200)");
    await expect(run(new Response(PAGE), new Response(SJIS, { status: 503 })).result).rejects.toThrow("(HTTP 503)");
  });
});
