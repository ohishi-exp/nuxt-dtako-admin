/**
 * theearth (web地球号) の **乗務員マスタ** F-MMS0320 [DriverMaintenance] を
 * ブラウザレス fetch で全ページ収集し、alc の employees へ流し込める形に畳む
 * (Refs ippoan/alc-app-s3#125)。
 *
 * ## なぜ HTML 一覧をページングするのか
 *
 * CoreS3 / alc-app のタブレットは免許証の「交付日 8 桁 + 有効期限 8 桁」= 16 桁を
 * `employees.nfc_id` として乗務員を引く。その 16 桁を全乗務員ぶん埋められる正は
 * theearth の乗務員マスタだけで、**CSV 出力 (F-MOS0010) には免許列が無い**。
 * ⇒ 一覧 HTML をポストバックでページングして読む以外に経路が無い。
 *
 * ## ★ 名寄せの正は 2 系統ある (混同しないこと)
 *
 * `employee-master.ts` / D1 の `employees` は **「給与コード × 会社」基準の別マスタ**で、
 * ここが読む theearth の「乗務員CD」とは番号体系こそ同じ (給与マスタの `driverCd` と
 * 同じ番号) だが**別の台帳**。この module は D1 側に一切触れず、名前も `driver-master`
 * 系で通す (取り違えると片方だけ直る事故になる)。
 *
 * ## 読まない列 (意図的)
 *
 * 免許証番号・住所・電話・メールは**読まない・送らない・ログに出さない**。
 * 送るのは 乗務員CD / 氏名 / nfc_id / 交付年月日 / 有効期限 だけ。
 *
 * ## ページャの罠 (F-DES1010 の harvest で実測済み。ここでも同じ形を踏襲する)
 *
 * 1. **部分 POST だと `ddlRowCount` が既定に落ちてアカウント設定として残留する。**
 *    ⇒ postback は常に `serializeFormFields` の full form に上書きする形で組む。
 * 2. **`...` は窓の前 (戻る側) と後ろ (進む側) の両方に出る。**
 *    ⇒ 数字リンクの**後ろ**にある `...` だけを次ページ候補にする (先頭 match だと後退する)。
 * 3. **`gCurrentPage` が前進したことを毎ページ検証する。**
 *    ⇒ 進まないまま回ると静かに件数が欠ける (2026-07-29 に運転日報で実害)。
 */

import {
  decodeHtmlEntities,
  describePage,
  fetchWithJar,
  hasLoginForm,
  postForm,
  serializeFormFields,
  BASE_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  TheearthClientError,
  VenusSessionExpiredError,
  type CookieJar,
  type FetchLike,
} from "./theearth-client";
import {
  extractCurrentPageNumber,
  extractPagerLinks,
  postPagerLink,
  type PagerLink,
} from "./theearth-report-client";

/** 乗務員マスタ一覧のパス。 */
export const DRIVER_MASTER_PATH = "/F-MMS0320[DriverMaintenance].aspx";

/** ページャ誤検出時に無限ループしないための安全弁 (実測 5 ページ超、余裕を取る)。 */
export const MAX_DRIVER_MASTER_PAGES = 50;

/** 1 ページに出す行数。既定 20 のまま回しても全件は取れるが、往復を減らす。 */
export const DRIVER_MASTER_ROW_COUNT = "30";

/** 行数 select の name。**初回 GET のページには存在しない** (一覧が空の間は
 * ページャごと描かれない) ので、初回の「表示」postback に載せてはいけない
 * (下記 `ROW_COUNT_BUTTON` の doc 参照)。 */
const ROW_COUNT_SELECT = "ctl00$ddlRowCount";

/** 行数を適用する「表示」ボタン (ページャ横の方。上の `ctl00$btnChange` とは別物)。
 * 実機 (2026-09-02、本番の初回実行が HTTP 500): 初回の `btnChange` postback に
 * `ctl00$ddlRowCount=30` を同送すると、その時点のページに無い項目なので ASP.NET の
 * EventValidation が「無効なポストバックまたはコールバック引数です」(500) を返す。
 * 一覧が出た後のページには select とこのボタンが在り、`ddlRowCount=30` +
 * `btnRowCount=表示` の 2 回目の postback で 30 行/ページになる (同日ブラウザで
 * 200 / 30 行を確認)。 */
const ROW_COUNT_BUTTON = "ctl00$btnRowCount";

/** 退職を表す乗務員分類4 の接頭辞。 */
const RETIRED_CLASSIFICATION_PREFIX = "999:";

/** 一覧から読む列 (header 行の列名で引く。**固定 idx では引かない** — 列追加に耐える)。 */
const COLUMN_LABELS = {
  driverCd: "乗務員CD",
  name: "乗務員名",
  retiredOn: "退職年月日",
  classification4: "乗務員分類4",
  licenseIssuedOn: "交付年月日",
  licenseExpiresOn: "有効期限",
} as const;

/** データ行を見分ける目印 (この grid のセルは `<span id="lstMain_LabelValue{col}_{row}">`)。
 * **最終行の「新規追加用 `<input type="text">` 行」はこの span を持たないので自然に落ちる。** */
const DATA_CELL_MARKER = "lstMain_LabelValue";

/** 一覧 1 行ぶん (theearth の表記のまま持つ。変換は `toUpsertItems` の責務)。 */
export interface DriverMasterRow {
  /** 乗務員CD。 */
  driverCd: string;
  /** 乗務員名。 */
  name: string;
  /** 退職年月日 (`YYYY/MM/DD`。在籍中は空文字)。 */
  retiredOn: string;
  /** 乗務員分類4 (`999:退職` のような `コード:名称` 形式)。 */
  classification4: string;
  /** 免許証の交付年月日 (`YYYY/MM/DD`。未登録は空文字)。 */
  licenseIssuedOn: string;
  /** 免許証の有効期限 (`YYYY/MM/DD`。未登録は空文字)。 */
  licenseExpiresOn: string;
}

/** `PUT /api/employees/bulk-by-code` (rust-alc-api) に送る 1 件。
 * フィールド名は alc の `employees` 列 (`code` / `name` / `nfc_id` /
 * `license_issue_date` / `license_expiry_date`) にそのまま合わせる。 */
export interface EmployeeUpsertItem {
  code: string;
  name: string;
  /** 交付日 8 桁 + 有効期限 8 桁 = 16 桁。**両方揃った時だけ**組み立てる。 */
  nfc_id: string | null;
  /** `YYYY-MM-DD`。 */
  license_issue_date: string | null;
  /** `YYYY-MM-DD`。 */
  license_expiry_date: string | null;
  /** 退職日 `YYYY-MM-DD` (在籍は null)。一番星で見つかった社員にだけ付ける (`attachRetireDates`)。
   * **付けない = alc はその社員の退職日を触らない** */
  retire_date?: string | null;
  /** 所属の部門名 (一番星の 部門C の名前)。付け方は `retire_date` と同じ */
  department?: string | null;
  /** 一番星の 部門C。付け方は `department` と同じ */
  department_code?: string | null;
}

/** `parseDriverMasterPage` の戻り。 */
export interface DriverMasterPage {
  rows: DriverMasterRow[];
  /** `gCurrentPage` の値。ページャが無い (1 ページに収まる) 一覧では 1。 */
  currentPage: number;
  /**
   * 次ページへ進む postback リンク。無ければ null (= 最終ページ)。
   *
   * **`postPagerLink` が `{target, argument}` の対を要求する**ので、target 文字列
   * だけでなくリンクそのものを返す (argument を落とすと `__EVENTARGUMENT` が
   * 送れず、引数を持つページャで静かに進まなくなる)。
   */
  nextTarget: PagerLink | null;
}

/**
 * セルの中の**コントロールが持つラベル**を拾う (`textContent` では取れないもの)。
 *
 * 実機 (2026-09-02、本番): 見出し行のセルは `<input type="submit" value="乗務員CD">`
 * のような並べ替えボタンで、タグを剥がすと**空文字になる**。実際
 * `見出し候補=[事業所]` (= 素のテキストを持つ行はフォーム側の 1 行だけ) で、
 * 30 行のデータがあるのに見出しだけ引けなかった。
 *
 * 拾うのは押せる `input` の `value` と `img` の `alt` だけ。**hidden や text の
 * `value` は拾わない** — `__VIEWSTATE` のような中身や、入力済みの値を
 * 見出しと取り違えるため。
 */
function controlLabel(html: string): string {
  for (const tag of html.match(/<input\b[^>]*>/gi) ?? []) {
    if (!/\btype\s*=\s*["']?(?:submit|button|image)["']?/i.test(tag)) continue;
    const value = tag.match(/\bvalue\s*=\s*"([^"]*)"/i)?.[1] ?? tag.match(/\bvalue\s*=\s*'([^']*)'/i)?.[1];
    if (value && value.trim() !== "") return value;
  }
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const alt = tag.match(/\balt\s*=\s*"([^"]*)"/i)?.[1] ?? tag.match(/\balt\s*=\s*'([^']*)'/i)?.[1];
    if (alt && alt.trim() !== "") return alt;
  }
  return "";
}

/** セルの内側からタグを剥がし、entity を戻して trim する (textContent 相当)。
 * **素のテキストが空のときだけ**コントロールのラベルへ落ちる (`controlLabel`)。 */
function cellText(html: string): string {
  const text = decodeHtmlEntities(html.replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ")).trim();
  return text !== "" ? text : decodeHtmlEntities(controlLabel(html)).trim();
}

/** `<tr>…</tr>` を順に取り出し、それぞれの生 HTML とセル文字列の組にして返す。 */
function splitRows(html: string): Array<{ raw: string; cells: string[] }> {
  const rows: Array<{ raw: string; cells: string[] }> = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let m: RegExpExecArray | null;
  while ((m = trRe.exec(html)) !== null) {
    const cells: string[] = [];
    const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let c: RegExpExecArray | null;
    while ((c = cellRe.exec(m[1])) !== null) cells.push(cellText(c[1]));
    rows.push({ raw: m[0], cells });
  }
  return rows;
}

/**
 * 見出しラベルの表記ゆれを畳む (比較の前に**両側**を通す)。
 *
 * 実機 (2026-09-02、本番) は一覧を 30 行描いているのに見出しが引けなかった
 * (`見出し=未検出`)。完全一致で引いていたため、**全角英数字** (`乗務員ＣＤ`)、
 * **並べ替え記号** (`乗務員CD▲`)、`&nbsp;` 由来の空白のどれか 1 つでも混ざると
 * 落ちる。NFKC で全角→半角に畳み、空白と並べ替え記号を落として比べる。
 *
 * ★ 緩めるのは**見出しの照合だけ**。データ (乗務員CD や日付) の値には掛けない —
 * 値を勝手に正規化すると alc 側のキーが静かに変わる。
 */
function normalizeLabel(label: string): string {
  return label.normalize("NFKC").replace(/[\s\u00a0\u3000▲▼△▽↑↓⇑⇓]/g, "");
}

/** header 行 (乗務員CD と 乗務員名 の両方を持つ最初の行) から 列名 → 列位置 を作る。
 * **キーは `normalizeLabel` 済み** (引く側も同じ関数を通すこと)。 */
function resolveColumnIndexes(rows: Array<{ cells: string[] }>): Map<string, number> | null {
  const wantedCd = normalizeLabel(COLUMN_LABELS.driverCd);
  const wantedName = normalizeLabel(COLUMN_LABELS.name);
  for (const row of rows) {
    const normalized = row.cells.map(normalizeLabel);
    if (!normalized.includes(wantedCd) || !normalized.includes(wantedName)) continue;
    const map = new Map<string, number>();
    normalized.forEach((label, index) => {
      if (label && !map.has(label)) map.set(label, index);
    });
    return map;
  }
  return null;
}

/**
 * 列定義 (`PageLoad` の第 2 引数) から **列名 → `lstMain_LabelValue` の番号**を作る。
 *
 * 実機 (2026-09-02) の 1 列ぶんはコロン区切りで、
 *
 * ```
 * DriverCD:1:1:int:MT00320Driver:DriverCD:DriverName::8::1:right::乗務員CD:75
 * ExpirationDate:23:0:datetime:::::10::1:left::有効期限:95
 * ```
 *
 * のように **2 番目が列番号、末尾から 2 番目が日本語の列名**。列番号は
 * データセルの `<span id="lstMain_LabelValue{番号}_{行}">` の番号と一致する
 * (乗務員CD=1 / 乗務員名=2 / 退職年月日=12 / 乗務員分類4=13 / 交付年月日=22 /
 * 有効期限=23 を実機で確認)。
 *
 * ★ **位置 (何番目のセルか) では引かない。** 列の増減で静かにずれる。番号は
 * 列そのものに付いた id なので、列が増えても既存の列は動かない。
 */
function parseSpecColumns(html: string): Map<string, number> | null {
  const m = html.match(/PageLoad\(\s*'[^']*'\s*,\s*'([^']*)'/);
  if (!m || !m[1]) return null;
  const map = new Map<string, number>();
  for (const column of m[1].split(",")) {
    const parts = column.split(":");
    if (parts.length < 3) continue;
    const index = Number(parts[1]);
    // `parts.length >= 3` を確かめた後なので必ず在る。`?? ""` を書くと到達しない
    // 分岐が増えて 100% gate が落ちるだけなので `String()` で受ける。
    const label = normalizeLabel(String(parts[parts.length - 2]));
    if (!Number.isInteger(index) || index <= 0 || label === "") continue;
    if (!map.has(label)) map.set(label, index);
  }
  return map.size === 0 ? null : map;
}

/** データ行の raw HTML から **`lstMain_LabelValue{番号}` → セルの文字列** を作る。 */
function rowValuesById(raw: string): Map<number, string> {
  const values = new Map<number, string>();
  const re = new RegExp(`<span\\b[^>]*\\bid="[^"]*${DATA_CELL_MARKER}(\\d+)_\\d+"[^>]*>([\\s\\S]*?)</span>`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const index = Number(m[1]);
    // group 2 は必ず参加する (上と同じ理由で `?? ""` は書かない)。
    if (!values.has(index)) values.set(index, cellText(String(m[2])));
  }
  return values;
}

/**
 * 乗務員マスタ一覧 (1 ページぶんの HTML) を行 + ページャ状態に畳む。
 *
 * - 列は **header 行の列名**で引く (固定 idx では引かない)。header が読めなければ 0 行。
 * - データ行は `lstMain_LabelValue` セルを持つ行だけ。**最終行の新規追加用
 *   `<input type="text">` 行はこの目印を持たないので落ちる。**
 * - 一覧に無い列 (会社ごとに列構成が違う場合) は空文字にする。
 */
export function parseDriverMasterPage(html: string): DriverMasterPage {
  const currentPage = extractCurrentPageNumber(html) ?? 1;
  const allRows = splitRows(html);
  const dataRows = allRows.filter((row) => row.raw.includes(DATA_CELL_MARKER));
  const rows: DriverMasterRow[] = [];

  // ① 列定義があればそれで引く (実機はこちら。見出しの日本語は HTML に無い)
  const spec = parseSpecColumns(html);
  if (spec) {
    for (const row of dataRows) {
      const values = rowValuesById(row.raw);
      const at = (label: string): string => {
        const index = spec.get(normalizeLabel(label));
        return index === undefined ? "" : (values.get(index) ?? "");
      };
      rows.push({
        driverCd: at(COLUMN_LABELS.driverCd),
        name: at(COLUMN_LABELS.name),
        retiredOn: at(COLUMN_LABELS.retiredOn),
        classification4: at(COLUMN_LABELS.classification4),
        licenseIssuedOn: at(COLUMN_LABELS.licenseIssuedOn),
        licenseExpiresOn: at(COLUMN_LABELS.licenseExpiresOn),
      });
    }
    return { rows, currentPage, nextTarget: pickNextPagerLink(extractPagerLinks(html), currentPage) };
  }

  // ② 列定義が無いページは見出し行の列名で引く (従来の経路)
  const columns = resolveColumnIndexes(allRows);
  if (columns) {
    const at = (cells: string[], label: string): string => {
      const index = columns.get(normalizeLabel(label));
      return index === undefined ? "" : (cells[index] ?? "");
    };
    for (const row of dataRows) {
      rows.push({
        driverCd: at(row.cells, COLUMN_LABELS.driverCd),
        name: at(row.cells, COLUMN_LABELS.name),
        retiredOn: at(row.cells, COLUMN_LABELS.retiredOn),
        classification4: at(row.cells, COLUMN_LABELS.classification4),
        licenseIssuedOn: at(row.cells, COLUMN_LABELS.licenseIssuedOn),
        licenseExpiresOn: at(row.cells, COLUMN_LABELS.licenseExpiresOn),
      });
    }
  }
  return { rows, currentPage, nextTarget: pickNextPagerLink(extractPagerLinks(html), currentPage) };
}

/**
 * 一覧 HTML の**構造だけ**を 1 行に要約する (0 行だった理由の切り分け用)。
 *
 * ★ **個人データを 1 文字も載せない。** 引用するのは「データセル
 * (`lstMain_LabelValue`) を持たない行」= 見出しやページャのラベルだけで、
 * 乗務員の行は構造 (件数) しか出さない。列名は個人データではないので、
 * **実機の見出しをそのまま出す** — `resolveColumnIndexes` は完全一致で引くため、
 * 見出しに並べ替え記号などが付いているだけで 0 行になり、その差は
 * 実物のラベルを見ないと分からない。
 */
/**
 * 見出しラベルが HTML の**どこに・どんなタグの中に**在るかを 1 件だけ示す
 * (0 行の切り分け用)。
 *
 * ★ 出すのは**囲んでいる開始タグ**だけ (`<th class="...">` 等のマークアップ)。
 * 列名は個人データではなく、開始タグに乗るのは id / class / name なので、
 * 乗務員の値は 1 文字も出ない。ラベルが HTML に無ければ `無` を返す —
 * **「セルから読めない」と「そもそも書かれていない」は原因が別**で、前者は
 * セルの読み方、後者は列構成の話になる。
 */
function locateLabel(html: string, label: string): string {
  const index = html.indexOf(label);
  if (index < 0) return `${label}=無`;
  const open = html.lastIndexOf("<", index);
  const close = open < 0 ? -1 : html.indexOf(">", open);
  const tag = open >= 0 && close > open ? html.slice(open, close + 1) : "(タグ不明)";
  return `${label}=${tag.slice(0, 80)}`;
}

/**
 * 一覧の**列定義**を取り出す (`PageLoad('MMS0320', '…')` の第 2 引数)。
 *
 * 実機 (2026-09-02): 見出しの日本語は HTML に**素のテキストとして存在しない**。
 * `<![CDATA[ PageLoad('MMS0320', 'DriverCD:1:1:int:MT00320Driver:DriverCD:…')]]>`
 * という**列定義の文字列**を JS が読んで見出しを描いている。ブラウザレス fetch
 * では JS が走らないので、列の並びを知る手がかりはこの文字列だけになる。
 *
 * ★ 返すのは**列の定義 (項目名・型・テーブル名)** であって乗務員の値ではない。
 * 念のため長さで切る。
 */
export function extractGridSpec(html: string, maxChars = 1500): string | null {
  const start = html.indexOf("PageLoad(");
  if (start < 0) return null;
  const end = html.indexOf(")", start);
  const spec = (end < 0 ? html.slice(start) : html.slice(start, end + 1)).replace(/\s+/g, " ");
  return spec.slice(0, maxChars);
}

export function describeDriverMasterStructure(html: string): string {
  const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim() || "(no title)";
  const all = splitRows(html);
  const dataRows = all.filter((row) => row.raw.includes(DATA_CELL_MARKER)).length;
  const columns = resolveColumnIndexes(all);
  const spec = parseSpecColumns(html);
  // ★ 最初に見つかった行ではなく、**非空セルが多い行から 3 本**出す。実機では
  // 先頭に「事業所」1 セルだけのフォーム行が居て、それだけを出して詰まった。
  const candidates = all
    .filter((row) => !row.raw.includes(DATA_CELL_MARKER))
    .map((row) => row.cells.filter((cell) => cell !== ""))
    .filter((cells) => cells.length > 0)
    .sort((a, b) => b.length - a.length)
    .slice(0, 3)
    .map((cells) => cells.slice(0, 12).map((cell) => cell.slice(0, 20)).join(" | "));
  const missing = Object.values(COLUMN_LABELS).filter((label) => !columns?.has(normalizeLabel(label)));
  // ★ 呼び出し元 (`driver-master-run.ts`) が本文を切り詰めるので、**切られたら
  // 一番困る順**に並べる。見出しの実物が読めれば照合の直し方が決まる。
  return (
    `列定義から引けた列=${spec ? Object.values(COLUMN_LABELS).filter((l) => spec.has(normalizeLabel(l))).length : "定義無"}/6 ` +
    `見出し=${columns ? "検出" : "未検出"} 見出し候補=[${candidates.join("] [")}] ` +
    `ラベル位置=[${[COLUMN_LABELS.driverCd, COLUMN_LABELS.name].map((l) => locateLabel(html, l)).join(" / ")}] ` +
    `1行目のセル数=${all.find((row) => row.raw.includes(DATA_CELL_MARKER))?.cells.length ?? 0} ` +
    `引けない列=[${missing.join(",")}] データ行=${dataRows} tr=${all.length} ` +
    `title="${title}" bytes=${html.length} ` +
    `行数select=${hasFormField(html, ROW_COUNT_SELECT)} 行数ボタン=${hasFormField(html, ROW_COUNT_BUTTON)} ` +
    // ★ 一番後ろに置く。切り詰められたときに最初に落ちてよい (長いので)。
    `列定義=${extractGridSpec(html) ?? "無"}`
  );
}

/**
 * 次ページへ進むリンクを選ぶ。
 *
 * 1. テキストが `currentPage + 1` の数字リンク
 * 2. 無ければ **数字リンクより後ろにある** `...` (= 進む側の窓送り)。
 *    先頭 match を採ると**戻る側**の `...` を踏んで後退する (運転日報で実測済みの罠)。
 * 3. どちらも無ければ null (最終ページ)
 */
export function pickNextPagerLink(links: PagerLink[], currentPage: number): PagerLink | null {
  const nextText = String(currentPage + 1);
  const numeric = links.find((l) => l.text === nextText);
  if (numeric) return numeric;
  let lastNumericIndex = -1;
  links.forEach((l, index) => {
    if (/^\d+$/.test(l.text)) lastNumericIndex = index;
  });
  const forward = links.find((l, index) => (l.text === "..." || l.text === "…") && index > lastNumericIndex);
  return forward ?? null;
}

/** `YYYY/MM/DD` を `YYYY-MM-DD` にする。読めない形 (空欄含む) は null。 */
export function toIsoDate(value: string): string | null {
  const m = value.trim().match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** 退職者か (退職年月日が入っている、または 乗務員分類4 が `999:` で始まる)。
 *
 * ★ **送るかどうかの判定には使わない** (2026-09-02 にユーザー指示で除外をやめた)。
 * 何名が退職者だったかを数えて応答に載せるためだけに残している。 */
export function isRetiredDriver(row: DriverMasterRow): boolean {
  return row.retiredOn.trim() !== "" || row.classification4.trim().startsWith(RETIRED_CLASSIFICATION_PREFIX);
}

/** 一覧のうち退職者が何名か (送る件数は減らさない。内訳を応答に出すため)。 */
export function countRetired(rows: DriverMasterRow[]): number {
  return rows.filter(isRetiredDriver).length;
}

/**
 * 一覧の行を `PUT /api/employees/bulk-by-code` の items に畳む。
 *
 * - **退職者も送る** (ユーザー指示 2026-09-02)。theearth の在籍者だけに絞ると
 *   alc 側の 507 名に対して 132 名しか当たらず、過去の点呼や免許の履歴を
 *   引けない乗務員が残る。**弾く代わりに何名が退職者だったかを数えて返す**
 *   (`countRetired`) — 静かに減らさない、という方針は変えない。
 * - 乗務員CD が空の行は送らない (`code` が主キーなので空では upsert できない)。
 * - 免許日付は `YYYY-MM-DD` に直す。**片方だけでも入れる** (期限だけ判っている乗務員が居る)。
 * - `nfc_id` は 交付 8 桁 + 期限 8 桁。**両方揃わなければ null** (タブレットが引けないだけで、
 *   氏名と判っている方の日付は入れておく)。
 * - 同じ乗務員CD が複数ページに跨って出た時は**後勝ち**。
 */
export function toUpsertItems(rows: DriverMasterRow[]): EmployeeUpsertItem[] {
  const byCode = new Map<string, EmployeeUpsertItem>();
  for (const row of rows) {
    const code = row.driverCd.trim();
    if (!code) continue;
    const issue = toIsoDate(row.licenseIssuedOn);
    const expiry = toIsoDate(row.licenseExpiresOn);
    byCode.set(code, {
      code,
      name: row.name.trim(),
      nfc_id: issue && expiry ? `${issue.replace(/-/g, "")}${expiry.replace(/-/g, "")}` : null,
      license_issue_date: issue,
      license_expiry_date: expiry,
    });
  }
  return [...byCode.values()];
}

/** `name="<field>"` の input/select がページに在るか (postback に載せてよいかの判定)。 */
function hasFormField(html: string, field: string): boolean {
  return html.includes(`name="${field}"`) || html.includes(`name='${field}'`);
}

/** 一覧ページを POST し、セッション切れ / 非 200 を loud fail する。
 * `omit` に挙げた項目は full form から落として送る (初回ページに無い項目を
 * 送ると EventValidation で 500 になるため)。 */
async function postDriverMasterForm(
  jar: CookieJar,
  url: string,
  html: string,
  extra: Record<string, string>,
  fetchImpl: FetchLike,
  timeoutMs: number,
  omit: string[] = [],
): Promise<string> {
  // ★ full form 直列化。hidden だけの部分 POST だと `ddlRowCount` が既定へ落ち、
  // その値が**アカウント設定として残留する** (btnUpdate で実証済みの罠)。
  const fields = serializeFormFields(html);
  for (const key of omit) delete fields[key];
  const body = new URLSearchParams({ ...fields, ...extra });
  const res = await postForm(jar, url, body, fetchImpl, timeoutMs, "driver_master_post");
  if (!res.ok) {
    // 本文の title / 先頭を添える — status だけでは EventValidation の 500 と
    // セッション由来の 500 を切り分けられない (2026-09-02 の初回実行で実害)
    const errHtml = await res.text();
    throw new TheearthClientError(
      `乗務員マスタ一覧の表示が HTTP ${res.status} を返しました (${describePage(errHtml)})`,
    );
  }
  const nextHtml = await res.text();
  assertNotLoggedOut(nextHtml, "乗務員マスタ一覧の表示");
  return nextHtml;
}

/** ログイン画面が返っていたらセッション切れとして loud fail する。 */
function assertNotLoggedOut(html: string, what: string): void {
  if (hasLoginForm(html)) {
    throw new VenusSessionExpiredError(`${what}でログイン画面が返されました — theearth セッションが切れています`);
  }
}

/**
 * 乗務員マスタ (F-MMS0320) を全ページ収集する。
 *
 * 手順 (実ブラウザで確認、2026-09-02):
 * 1. GET — **この時点の一覧は空**。
 * 2. 「表示」ボタン (`ctl00$btnChange`) の postback で全事業所ぶんが出る。
 *    事業所 select (`ctl00$ddlSort`) は "0" (全事業所) のまま触らない。
 *    **行数 (`ctl00$ddlRowCount`) はここに載せない** — 初回ページに無い項目を送ると
 *    EventValidation の 500 になる (`ROW_COUNT_BUTTON` の doc)。
 * 3. 一覧が出たページに `ctl00$btnRowCount` があれば、`ddlRowCount=30` + そのボタンで
 *    もう 1 回 postback して 1 ページの行数を上げる (無ければ既定の行数で回る)。
 * 4. `nextTarget` がある間ページ送りし、行を乗務員CD で重複排除しながら積む。
 *
 * **打ち切りは 3 通りとも「静かに減らさない」形にしてある**:
 * - 次ページが無い → 正常終了
 * - 新しい乗務員CD が 1 件も増えなかった → 同じページを読み直しているので終了
 * - `gCurrentPage` が前進しない / 上限ページに達した → **loud fail** (件数欠けを
 *   「そういうデータだった」と読ませないため)
 */
export async function fetchDriverMaster(
  jar: CookieJar,
  fetchImpl: FetchLike = fetch,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<DriverMasterRow[]> {
  const url = `${BASE_URL}${DRIVER_MASTER_PATH}`;
  const getRes = await fetchWithJar(jar, url, { method: "GET" }, fetchImpl, timeoutMs, "driver_master_get");
  if (!getRes.ok) {
    throw new TheearthClientError(`乗務員マスタ一覧の取得が HTTP ${getRes.status} を返しました`);
  }
  const initialHtml = await getRes.text();
  assertNotLoggedOut(initialHtml, "乗務員マスタ一覧の取得");

  let html = await postDriverMasterForm(
    jar,
    url,
    initialHtml,
    {
      __EVENTTARGET: "",
      __EVENTARGUMENT: "",
      "ctl00$btnChange": "表示",
    },
    fetchImpl,
    timeoutMs,
    // 初回ページに無い項目は送らない (在っても既定値のまま送る意味が無い)
    [ROW_COUNT_SELECT],
  );

  let page = parseDriverMasterPage(html);

  // 一覧が出た後だけ行数を上げられる。ボタンが無い / 既に 30 なら触らない
  const baseHtml = html;
  let rowCountApplied = false;
  if (hasFormField(html, ROW_COUNT_BUTTON) && serializeFormFields(html)[ROW_COUNT_SELECT] !== DRIVER_MASTER_ROW_COUNT) {
    const wideHtml = await postDriverMasterForm(
      jar,
      url,
      html,
      {
        __EVENTTARGET: "",
        __EVENTARGUMENT: "",
        [ROW_COUNT_SELECT]: DRIVER_MASTER_ROW_COUNT,
        [ROW_COUNT_BUTTON]: "表示",
      },
      fetchImpl,
      timeoutMs,
    );
    const widePage = parseDriverMasterPage(wideHtml);
    // ★ 行数を上げるのは往復を減らすための最適化でしかない。**減ったら採らない** —
    // 最適化のために件数を失うのが一番まずい (静かに欠けるのを避ける、と同じ理由)。
    if (widePage.rows.length >= page.rows.length) {
      html = wideHtml;
      page = widePage;
      rowCountApplied = true;
    } else {
      console.warn(
        JSON.stringify({
          driver_master_row_count: "rolled_back",
          base_rows: page.rows.length,
          wide_rows: widePage.rows.length,
          wide_structure: describeDriverMasterStructure(wideHtml),
        }),
      );
    }
  }

  // ★ 1 行も読めなかったら**静かに 0 件で返さない。** 上流 (alc) に空を送ると
  // 「件数超過」と同じ 400 になり、原因が遠くなる (2026-09-02 に実害)。
  // 個人データを出さない構造要約を添えて、見出しの不一致とページの取り違えを
  // 応答だけで切り分けられるようにする。
  if (page.rows.length === 0) {
    const detail = rowCountApplied
      ? `表示直後: ${describeDriverMasterStructure(baseHtml)} / 行数変更後: ${describeDriverMasterStructure(html)}`
      : describeDriverMasterStructure(html);
    throw new TheearthClientError(`乗務員マスタ一覧から 1 行も読めませんでした (${detail})`);
  }

  const rows: DriverMasterRow[] = [];
  const seen = new Set<string>();
  for (let pageCount = 1; ; pageCount++) {
    let added = 0;
    for (const row of page.rows) {
      if (seen.has(row.driverCd)) continue;
      seen.add(row.driverCd);
      rows.push(row);
      added++;
    }
    if (added === 0 || !page.nextTarget) break;
    if (pageCount >= MAX_DRIVER_MASTER_PAGES) {
      throw new TheearthClientError(
        `乗務員マスタ一覧が上限 ${MAX_DRIVER_MASTER_PAGES} ページを超えました ` +
          `(page=${page.currentPage} rows=${rows.length}) — ページャの読み違いで回り続けている可能性があります`,
      );
    }
    const previousPage = page.currentPage;
    html = await postPagerLink(jar, url, html, page.nextTarget, fetchImpl, timeoutMs);
    page = parseDriverMasterPage(html);
    if (page.currentPage <= previousPage) {
      throw new TheearthClientError(
        `乗務員マスタ一覧のページ送りで gCurrentPage が前進しませんでした ` +
          `(${previousPage} → ${page.currentPage}) — 件数が静かに欠けるため中断します`,
      );
    }
  }
  return rows;
}

/**
 * upsert できなかった 1 件。上流 rust-alc-api の `EmployeeUpsertSkipped`
 * (`crates/alc-core/src/models.rs`、Refs ippoan/rust-alc-api#603) と同じ形。
 *
 * **`code` と `reason` を対で持つのが要点。** 文字列に潰すと「どの乗務員が
 * なぜ弾かれたか」が消えて、`skipped` を warn に出す意味が無くなる。
 * `reason` の実値は `nfc_id_conflict` (他の乗務員が同じ nfc_id を持っている) と
 * `unique_violation` (INSERT 時の一意制約違反) の 2 種 (#603 の repo 実装で確認)。
 */
export interface DriverMasterUpsertSkipped {
  code: string;
  reason: string;
}

/** `PUT /api/employees/bulk-by-code` の応答 (rust-alc-api の
 * `EmployeeUpsertSummary`、Refs ippoan/alc-app-s3#125 / ippoan/rust-alc-api#603)。 */
export interface DriverMasterUpsertResult {
  /** 新規に作られた件数。読めなければ null。 */
  created: number | null;
  /** 更新された件数。読めなければ null。 */
  updated: number | null;
  /** 上流が受け取らなかった乗務員。**空でなければ呼び出し側が warn する。** */
  skipped: DriverMasterUpsertSkipped[];
  /** 応答を期待した形として読めなかった理由 (読めたら null)。
   * **2xx で返ってきた以上、書き込み自体は通っている**ので job ごと失敗にはしない。
   * ただし「0 件だった」と同じ静かさにもしない — 呼び出し側が warn で名指しする。 */
  unreadable: string | null;
}

/**
 * 1 リクエストに詰められる items の上限。**上流 rust-alc-api の
 * `MAX_BULK_UPSERT_ITEMS` (`crates/alc-misc/src/employees.rs`) と同じ値**で、
 * 超えると本文 `items が不正です` の 400 になる (2026-09-02 の本番実行で踏んだ)。
 *
 * ★ 上流と同じ数を 2 repo に書いているので、片方だけ変えないこと。上流を増やす
 * ぶんには**こちらが小さいまま**でも正しく動く (分割数が増えるだけ) が、逆は
 * 400 になる。迷ったらこちらを増やさない。
 */
export const MAX_BULK_UPSERT_ITEMS = 500;

/**
 * items を上限以下のチャンクに割る (pure)。空配列は**空の配列を返す** —
 * 「0 件を 1 回 PUT する」は上流が 400 にする形なので、呼び出し側が
 * 「送るものが無い」を自分で判定できるようにする。
 */
export function chunkUpsertItems(
  items: EmployeeUpsertItem[],
  size: number = MAX_BULK_UPSERT_ITEMS,
): EmployeeUpsertItem[][] {
  const chunks: EmployeeUpsertItem[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/**
 * チャンクごとの結果を 1 つに畳む (pure)。
 *
 * - `created` / `updated` は**読めたチャンクだけ**を足す。1 つも読めなければ null
 *   (「0 件だった」と「読めなかった」を同じ 0 にしない)
 * - `skipped` は連結する。どのチャンクで弾かれたかは呼び出し側の関心事ではない
 *   (`code` で名指しできれば足りる)
 * - `unreadable` は**読めなかったチャンクを番号付きで並べる**。1 つでも読めなければ
 *   非 null になるので、合計を「全件ぶん」と読ませない
 */
export function mergeUpsertResults(results: DriverMasterUpsertResult[]): DriverMasterUpsertResult {
  const sum = (pick: (r: DriverMasterUpsertResult) => number | null): number | null => {
    const values = results.map(pick).filter((v): v is number => typeof v === "number");
    return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
  };
  const unreadable = results
    .map((r, i) => (r.unreadable === null ? null : `[${i + 1}/${results.length}] ${r.unreadable}`))
    .filter((v): v is string => v !== null);
  return {
    created: sum((r) => r.created),
    updated: sum((r) => r.updated),
    skipped: results.flatMap((r) => r.skipped),
    unreadable: unreadable.length === 0 ? null : unreadable.join(" / "),
  };
}

/** `skipped` の 1 要素が `{code, reason}` の対になっているか。 */
function asUpsertSkipped(value: unknown): DriverMasterUpsertSkipped | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as { code?: unknown; reason?: unknown };
  if (typeof entry.code !== "string" || typeof entry.reason !== "string") return null;
  return { code: entry.code, reason: entry.reason };
}

/**
 * 上流の応答本文を `DriverMasterUpsertResult` に畳む (pure)。
 *
 * **`skipped` の要素が `{code, reason}` でなければ `unreadable` に落とす。**
 * `String(v)` で潰すと `[object Object]` になり、名指しのつもりの warn が
 * 「何か弾かれた」しか言わなくなる (静かに流さない設計が無効化される)。
 */
export function parseDriverMasterUpsertResult(text: string): DriverMasterUpsertResult {
  const unreadable = (why: string): DriverMasterUpsertResult => ({
    created: null,
    updated: null,
    skipped: [],
    unreadable: `${why}: ${text.slice(0, 200)}`,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unreadable("応答が JSON として読めません");
  }
  if (typeof parsed !== "object" || parsed === null) {
    return unreadable("応答が JSON オブジェクトではありません");
  }
  const body = parsed as { created?: unknown; updated?: unknown; skipped?: unknown };
  const count = (value: unknown): number | null => (typeof value === "number" ? value : null);
  const rawSkipped = Array.isArray(body.skipped) ? body.skipped : [];
  const skipped: DriverMasterUpsertSkipped[] = [];
  for (const entry of rawSkipped) {
    const parsedEntry = asUpsertSkipped(entry);
    if (!parsedEntry) {
      return unreadable("応答の skipped が {code, reason} の配列ではありません");
    }
    skipped.push(parsedEntry);
  }
  return { created: count(body.created), updated: count(body.updated), skipped, unreadable: null };
}
