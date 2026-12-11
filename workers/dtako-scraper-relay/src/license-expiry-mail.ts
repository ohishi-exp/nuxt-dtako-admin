/**
 * 免許証の有効期限のお知らせメール (pure)。
 *
 * 乗務員マスタ同期 (`/cron/driver-master`、theearth F-MMS0320 → alc employees) が読んだ
 * 一覧から、**期限切れ** と **期限まで 1 か月以内** の在籍乗務員を拾って 1 通にまとめる。
 *
 * - **1 日 1 回、該当者が 0 名でも送る** (ユーザー指示「なくても送信」)。「メールが来ない」を
 *   「該当者がいない」と読まないため。同期が失敗して一覧を読めなかった回も、その旨を書いて送る。
 * - 載せるのは **期限の 1 か月前から** (ユーザー指示「1ヶ月前から表示」)。今日 + 1 か月 (暦月) 以下。
 * - 退職者は載せない (theearth の退職判定 `isRetiredDriver` か、一番星の退職日が入っている人)。
 * - 期限が未登録の在籍者は一覧に出さず、人数だけ末尾に書く。
 * - 本文に載せるのは 乗務員CD・氏名・有効期限だけ (免許証番号は relay がそもそも読んでいない)。
 *
 * 送る日は `isLicenseMailTick` (JST 7 時の回) で決める。宛先・送り口は取り込み失敗のメールと同じ
 * (KV `scrape_alert_email` + `ALERT_EMAIL` binding)。
 */

/** 送る回: 乗務員マスタ同期 cron (JST 7/12/15/17/19 時) のうち JST 7 時 (= UTC 22 時) だけ。 */
export function isLicenseMailTick(now: Date): boolean {
  return now.getUTCHours() === 22;
}

/** 判定に使う乗務員 1 名ぶん。`expiry` は `YYYY-MM-DD` (未登録は null)。 */
export interface LicenseDriver {
  code: string;
  name: string;
  expiry: string | null;
  retired: boolean;
}

export interface LicenseExpiryEntry {
  code: string;
  name: string;
  expiry: string;
  /** 期限までの日数 (今日が期限なら 0、切れていれば負)。 */
  daysLeft: number;
}

export interface LicenseExpirySelection {
  expired: LicenseExpiryEntry[];
  soon: LicenseExpiryEntry[];
  /** 在籍者のうち有効期限が未登録の人数。 */
  unregistered: number;
}

const DAY_MS = 24 * 3600 * 1000;

/** JST の今日 (`YYYY-MM-DD`)。 */
export function todayJst(now: Date): string {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` に暦で 1 か月足す。月末は丸める (01-31 → 02-28/29)。 */
export function addOneMonth(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const lastDay = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, "0")}-${String(Math.min(d, lastDay)).padStart(2, "0")}`;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** 同期 1 回ぶんの結果として DO に 1 件だけ残す形 (画面・MCP が読む)。`as_of` は同期した時刻 (ISO)。 */
export interface LicenseExpirySnapshot extends LicenseExpirySelection {
  as_of: string;
  /** 振り分けの基準日 (JST の `YYYY-MM-DD`)。`daysLeft` はこの日から数えている。 */
  today: string;
  /** 「1 か月以内」の上限 (= `addOneMonth(today)`)。 */
  limit: string;
}

/**
 * 乗務員マスタ同期が alc へ送る items (一番星の退職日を付けた後) から、判定用の乗務員を作る。
 * 退職者 = theearth の退職判定に当たった乗務員CD (`retiredCodes`) か、一番星の退職日が今日以前。
 * (退職日が未来 = 退職予定はまだ在籍として扱う)
 */
export function licenseDriversOf(
  items: ReadonlyArray<{ code: string; name: string; license_expiry_date: string | null; retire_date?: string | null }>,
  retiredCodes: ReadonlySet<string>,
  today: string,
): LicenseDriver[] {
  return items.map((i) => ({
    code: i.code,
    name: i.name,
    expiry: i.license_expiry_date,
    retired: retiredCodes.has(i.code) || (!!i.retire_date && i.retire_date <= today),
  }));
}

/** 判定して snapshot にする。 */
export function buildLicenseExpirySnapshot(drivers: LicenseDriver[], now: Date): LicenseExpirySnapshot {
  const today = todayJst(now);
  return { as_of: now.toISOString(), today, limit: addOneMonth(today), ...selectLicenseExpiry(drivers, today) };
}

/** 期限切れ / 1 か月以内 / 未登録 に振り分ける。並びは期限の早い順 (同日は乗務員CD 順)。 */
export function selectLicenseExpiry(drivers: LicenseDriver[], today: string): LicenseExpirySelection {
  const limit = addOneMonth(today);
  const expired: LicenseExpiryEntry[] = [];
  const soon: LicenseExpiryEntry[] = [];
  let unregistered = 0;
  for (const d of drivers) {
    if (d.retired) continue;
    if (!d.expiry) {
      unregistered += 1;
      continue;
    }
    if (d.expiry > limit) continue;
    const entry = { code: d.code, name: d.name, expiry: d.expiry, daysLeft: daysBetween(today, d.expiry) };
    (d.expiry < today ? expired : soon).push(entry);
  }
  const order = (a: LicenseExpiryEntry, b: LicenseExpiryEntry) =>
    a.expiry === b.expiry ? a.code.localeCompare(b.code) : a.expiry < b.expiry ? -1 : 1;
  return { expired: expired.sort(order), soon: soon.sort(order), unregistered };
}

function slash(date: string): string {
  return date.replace(/-/g, "/");
}

function entryLine(e: LicenseExpiryEntry): string {
  const left = e.daysLeft < 0 ? `${-e.daysLeft} 日超過` : e.daysLeft === 0 ? "本日まで" : `あと ${e.daysLeft} 日`;
  return `  ${e.code} ${e.name}  ${slash(e.expiry)} (${left})`;
}

/**
 * メールの件名と本文。`selection` が null = 同期が失敗して一覧を読めなかった回
 * (それでも送る — 「来ない」を「該当者なし」と読ませない)。
 */
export function buildLicenseExpiryEmail(
  compId: string,
  today: string,
  selection: LicenseExpirySelection | null,
): { subject: string; body: string } {
  const day = slash(today);
  const head = `【免許証の有効期限】comp_id ${compId} / ${day} 時点 (期限の 1 か月前 = ${slash(addOneMonth(today))} までを表示)`;
  if (!selection) {
    return {
      subject: `[dtako] 免許証の有効期限 ${day} 確認できず`,
      body: [head, "", "乗務員マスタの読み取りに失敗したため、今回は確認できませんでした。次回の同期で読み直します。"].join("\n"),
    };
  }
  const { expired, soon, unregistered } = selection;
  const total = expired.length + soon.length;
  const lines = [head, ""];
  if (total === 0) {
    lines.push("期限切れ・期限まで 1 か月以内の乗務員はいません。");
  } else {
    lines.push(`■ 期限切れ ${expired.length} 名`, ...(expired.length ? expired.map(entryLine) : ["  なし"]), "");
    lines.push(`■ 1 か月以内に期限 ${soon.length} 名`, ...(soon.length ? soon.map(entryLine) : ["  なし"]));
  }
  if (unregistered > 0) lines.push("", `(有効期限が未登録の在籍乗務員: ${unregistered} 名)`);
  return {
    subject: `[dtako] 免許証の有効期限 ${day} ${total === 0 ? "該当なし" : `期限切れ ${expired.length} 名・1 か月以内 ${soon.length} 名`}`,
    body: lines.join("\n"),
  };
}
