/**
 * theearth (web地球号) の**車輌マスター**の CSV を F-MOS0010 [MasterCSVmanagement] からブラウザレスで取る。
 * 中身は読み解かず、バイト列のまま社内 CakePHP の取り込み (`dtako_cars`) へ渡す。
 *
 * 実機で見たこと (2026-12-23): マスタの種類は `?para=Vehicle` で決まり、絞り込みは無い (常に全件)。出力は
 * `btnDownload` の 1 回の postback で、確認ページは出ない。同じページに取込 (`btnUpload`) と更新
 * (`btnUpdate`) のボタンがあるが、`serializeFormFields` は submit を拾わないので送らない。
 * CSV は Shift_JIS で、1 行目が見出し (`車輌CD,車輌名,…`)。
 */
import { decodeCsvBytes } from "./etc-card-register";
import {
  BASE_URL,
  DEFAULT_EXPORT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  TheearthClientError,
  assertNotLoginPage,
  fetchWithJar,
  findFormFieldById,
  postForm,
  serializeFormFields,
  type CookieJar,
  type FetchLike,
} from "./theearth-client";

export const VEHICLE_MASTER_PATH = "/F-MOS0010[MasterCSVmanagement].aspx?para=Vehicle";

const LOGIN_MESSAGE = "車輌マスター CSV のページがログイン画面を返しました — theearth セッションが切れています";

/** 車輌マスターの CSV (Shift_JIS のバイト列) を取る。theearth 側は何も書き換えない。 */
export async function fetchVehicleMasterCsv(jar: CookieJar, fetchImpl: FetchLike = fetch): Promise<ArrayBuffer> {
  const url = `${BASE_URL}${VEHICLE_MASTER_PATH}`;
  const page = await fetchWithJar(jar, url, { method: "GET" }, fetchImpl, DEFAULT_REQUEST_TIMEOUT_MS, "vehicle_master_get");
  const html = await page.text();
  assertNotLoginPage(page, html, LOGIN_MESSAGE);
  const button = findFormFieldById(html, "btnDownload");
  if (!button) throw new TheearthClientError(`車輌マスター CSV の出力ボタンがありません (HTTP ${page.status})`);

  const body = new URLSearchParams({ ...serializeFormFields(html), [button.name]: button.value });
  const res = await postForm(jar, url, body, fetchImpl, DEFAULT_EXPORT_TIMEOUT_MS, "vehicle_master_csv");
  const csv = await res.arrayBuffer();
  const text = decodeCsvBytes(new Uint8Array(csv));
  assertNotLoginPage(res, text, LOGIN_MESSAGE);
  if (!res.ok || !text.startsWith("車輌CD,")) {
    throw new TheearthClientError(`車輌マスター CSV の出力が CSV を返しませんでした (HTTP ${res.status})`);
  }
  return csv;
}
