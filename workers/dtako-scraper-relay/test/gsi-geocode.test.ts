import { describe, it, expect, vi } from "vitest";
import {
  GSI_ADDRESS_SEARCH_URL,
  GSI_USER_AGENT,
  geocodeArea,
  pickGsiPoint,
  type FetchLike,
} from "../src/gsi-geocode";

// 応答の形は地理院の住所検索 API の実測 (2026-12-04): [{geometry:{coordinates:[lng,lat]}, properties:{title}}]。
// 地域名と座標は架空。
const feature = (title: string, lng: number, lat: number) => ({
  geometry: { coordinates: [lng, lat], type: "Point" },
  type: "Feature",
  properties: { addressCode: "", title },
});

describe("pickGsiPoint", () => {
  it("title が完全一致する候補を優先する", () => {
    const body = [feature("架空県甲市病院", 131.1, 34.1), feature("架空県甲市", 131, 34)];
    expect(pickGsiPoint("架空県甲市", body)).toEqual({ lat: 34, lng: 131 });
  });
  it("一致が無ければ先頭", () => {
    expect(pickGsiPoint("架空県", [feature("架空県甲市", 131, 34)])).toEqual({ lat: 34, lng: 131 });
  });
  it("空配列・配列でない・座標が壊れていれば null", () => {
    expect(pickGsiPoint("x", [])).toBeNull();
    expect(pickGsiPoint("x", { error: 1 })).toBeNull();
    expect(pickGsiPoint("x", [{ geometry: { coordinates: [1] } }])).toBeNull();
    expect(pickGsiPoint("x", [{ properties: { title: "x" } }])).toBeNull();
    expect(pickGsiPoint("x", [feature("x", 999, 999)])).toBeNull();
  });
});

describe("geocodeArea", () => {
  it("地域名を URL エンコードし User-Agent を付けて 1 回だけ引く", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => Response.json([feature("架空県甲市", 131, 34)]));
    await expect(geocodeArea(" 架空県甲市 ", fetchImpl)).resolves.toEqual({ lat: 34, lng: 131 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent("架空県甲市")}`);
    expect(init.headers).toEqual({ "User-Agent": GSI_USER_AGENT });
  });
  it("空の地域名は叩かずに null", async () => {
    const fetchImpl = vi.fn<FetchLike>();
    await expect(geocodeArea("  ", fetchImpl)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("非 2xx・例外・JSON でない本文は null (tick を落とさない)", async () => {
    await expect(geocodeArea("a", async () => new Response("x", { status: 503 }))).resolves.toBeNull();
    await expect(
      geocodeArea("a", async () => {
        throw new Error("network");
      }),
    ).resolves.toBeNull();
    await expect(geocodeArea("a", async () => new Response("<html>"))).resolves.toBeNull();
  });
});
