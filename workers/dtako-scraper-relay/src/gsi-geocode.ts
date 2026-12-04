/**
 * 卸地 (一番星の `着地域C → 地域N`、市区町村まで) を座標にする — 国土地理院の住所検索 API。
 *
 * 帰着予定 (`return-eta.ts`) が「最後の卸地から営業所まで」の距離を出すために使う。
 * 県の代表点に丸めると道内の運行がすべて同じ点に潰れて推定にならないため、
 * 市区町村まで引く (2026-12-04 計画の reviewer 指摘)。
 *
 * - 無料・キー不要の公開 API。送るのは地域名 (市区町村名) だけで個人情報は含まない
 * - **地域名ごとに 1 回だけ引き、呼び手が D1 にキャッシュする** (引けなかった地域も
 *   null として覚え、毎 tick 叩き直さない)
 * - Workers の fetch は User-Agent を送らないので明示する (`fetchMhlw` と同じ)
 * - 引けない / 壊れた応答は null。**例外で tick 全体を落とさない** — 1 地域が引けなくても
 *   その車両は「現在位置から推定」に落ちるだけ
 */
import { isValidLatLng } from "./depot-distance";
import type { LatLng } from "./depot-distance";

export const GSI_ADDRESS_SEARCH_URL = "https://msearch.gsi.go.jp/address-search/AddressSearch";
export const GSI_USER_AGENT = "nuxt-dtako-admin/return-eta (+https://dtako.ippoan.org)";

interface GsiFeature {
  geometry?: { coordinates?: unknown };
  properties?: { title?: unknown };
}

function toLatLng(feature: GsiFeature): LatLng | null {
  const c = feature.geometry?.coordinates;
  if (!Array.isArray(c) || c.length < 2) return null;
  const point = { lat: Number(c[1]), lng: Number(c[0]) };
  return isValidLatLng(point) ? point : null;
}

/**
 * 住所検索の応答から座標を 1 つ選ぶ。`title` が問い合わせと完全一致する候補を優先し、
 * 無ければ先頭 (地理院は行政区画を先頭に返す。施設名の部分一致が後ろに並ぶ)。
 */
export function pickGsiPoint(query: string, body: unknown): LatLng | null {
  if (!Array.isArray(body)) return null;
  const features = body as GsiFeature[];
  const exact = features.find((f) => f?.properties?.title === query);
  if (exact) return toLatLng(exact);
  return features.length > 0 ? toLatLng(features[0]) : null;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** 地域名 1 件を座標にする。空・失敗・該当なしは null。 */
export async function geocodeArea(area: string, fetchImpl: FetchLike): Promise<LatLng | null> {
  const q = area.trim();
  if (q === "") return null;
  try {
    const res = await fetchImpl(`${GSI_ADDRESS_SEARCH_URL}?q=${encodeURIComponent(q)}`, {
      headers: { "User-Agent": GSI_USER_AGENT },
    });
    if (!res.ok) return null;
    return pickGsiPoint(q, await res.json());
  } catch {
    return null;
  }
}
