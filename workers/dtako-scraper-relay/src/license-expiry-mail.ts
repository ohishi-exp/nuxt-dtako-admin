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
  /** 有効期限が未登録の在籍者 (乗務員CD 順)。人数だけでなく誰かを出す (ユーザー指示 2026-12-12)。
   * この項目より前に残った一覧には無い。 */
  unregisteredDrivers?: Array<{ code: string; name: string }>;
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
  /** 一覧に載せる期限の上限 (`YYYY-MM-DD`)。既定は `addOneMonth(today)`、画面・MCP の `until` で変えられる。 */
  limit: string;
  /**
   * 在籍乗務員全員の 乗務員CD・氏名・有効期限 (退職者は入れない)。**任意の期限で振り分け直す材料**
   * (`reselectLicenseExpiry`)。DO に残すだけで、画面・MCP へ返すときは外す (`withoutDrivers`)。
   * この項目より前に残った snapshot には無い。
   */
  drivers?: Array<{ code: string; name: string; expiry: string | null }>;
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
  return {
    as_of: now.toISOString(),
    today,
    limit: addOneMonth(today),
    ...selectLicenseExpiry(drivers, today),
    drivers: drivers.filter((d) => !d.retired).map((d) => ({ code: d.code, name: d.name, expiry: d.expiry })),
  };
}

/**
 * 画面・MCP が渡す期限 (`until`) を検証する。未指定 (undefined / null / 空文字) は null (= 既定の 1 か月)。
 * `YYYY-MM-DD` で暦に実在する日付だけ通す。それ以外は `{error}` (呼び出し元が 400 にする)。
 */
export function parseLicenseUntil(raw: unknown): string | null | { error: string } {
  if (raw === undefined || raw === null || raw === "") return null;
  const bad = { error: "until は YYYY-MM-DD の日付で指定してください" };
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return bad;
  const t = Date.parse(`${raw}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== raw) return bad;
  return raw;
}

/**
 * 残った snapshot を、**今日 (JST) を基準に** `until` までの期限で振り分け直す (`until` が null なら 1 か月)。
 * `drivers` を持たない古い snapshot は振り分け直せないので null を返す (次の同期で入る)。
 */
export function reselectLicenseExpiry(
  snapshot: LicenseExpirySnapshot,
  until: string | null,
  now: Date,
): LicenseExpirySnapshot | null {
  if (!snapshot.drivers) return null;
  const today = todayJst(now);
  const limit = until ?? addOneMonth(today);
  const drivers = snapshot.drivers.map((d) => ({ ...d, retired: false }));
  return { as_of: snapshot.as_of, today, limit, ...selectLicenseExpiry(drivers, today, limit), drivers: snapshot.drivers };
}

/** 画面・MCP へ返す形 (`drivers` を外す — 全員分は返さない)。 */
export function withoutDrivers(snapshot: LicenseExpirySnapshot | null): LicenseExpirySnapshot | null {
  if (!snapshot) return null;
  const { drivers: _drivers, ...rest } = snapshot;
  return rest;
}

/** 期限切れ / `limit` まで (既定 1 か月以内) / 未登録 に振り分ける。並びは期限の早い順 (同日は乗務員CD 順)。
 * 期限切れも `limit` より後は載せない (`limit` が今日より前のとき)。 */
export function selectLicenseExpiry(
  drivers: LicenseDriver[],
  today: string,
  limit: string = addOneMonth(today),
): LicenseExpirySelection {
  const expired: LicenseExpiryEntry[] = [];
  const soon: LicenseExpiryEntry[] = [];
  const unregisteredDrivers: Array<{ code: string; name: string }> = [];
  for (const d of drivers) {
    if (d.retired) continue;
    if (!d.expiry) {
      unregisteredDrivers.push({ code: d.code, name: d.name });
      continue;
    }
    if (d.expiry > limit) continue;
    const entry = { code: d.code, name: d.name, expiry: d.expiry, daysLeft: daysBetween(today, d.expiry) };
    (d.expiry < today ? expired : soon).push(entry);
  }
  const order = (a: LicenseExpiryEntry, b: LicenseExpiryEntry) =>
    a.expiry === b.expiry ? a.code.localeCompare(b.code) : a.expiry < b.expiry ? -1 : 1;
  unregisteredDrivers.sort((a, b) => a.code.localeCompare(b.code));
  return {
    expired: expired.sort(order),
    soon: soon.sort(order),
    unregistered: unregisteredDrivers.length,
    unregisteredDrivers,
  };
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
  limit: string = addOneMonth(today),
): { subject: string; body: string } {
  const day = slash(today);
  const oneMonth = limit === addOneMonth(today);
  const head = oneMonth
    ? `【免許証の有効期限】comp_id ${compId} / ${day} 時点 (期限の 1 か月前 = ${slash(limit)} までを表示)`
    : `【免許証の有効期限】comp_id ${compId} / ${day} 時点 (期限 ${slash(limit)} までを表示)`;
  const soonLabel = oneMonth ? "1 か月以内" : `${slash(limit)} まで`;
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
    lines.push(oneMonth ? "期限切れ・期限まで 1 か月以内の乗務員はいません。" : `期限切れ・${slash(limit)} までに期限が来る乗務員はいません。`);
  } else {
    // 先に「これから切れる人」(手を打てる人)、後に「もう切れている人」(ユーザー指示 2026-12-12)
    lines.push(`■ ${soonLabel}に期限 ${soon.length} 名`, ...(soon.length ? soon.map(entryLine) : ["  なし"]), "");
    lines.push(`■ 期限切れ ${expired.length} 名`, ...(expired.length ? expired.map(entryLine) : ["  なし"]));
  }
  if (unregistered > 0) {
    // 名前を出す (人数だけでは誰を登録すればいいか分からない)。名前の無い古い一覧は人数だけ
    const who = selection.unregisteredDrivers ?? [];
    lines.push("", `■ 有効期限が未登録 ${unregistered} 名`, ...who.map((d) => `  ${d.code} ${d.name}`));
  }
  return {
    subject: `[dtako] 免許証の有効期限 ${day} ${total === 0 ? "該当なし" : `${soonLabel} ${soon.length} 名・期限切れ ${expired.length} 名`}`,
    body: lines.join("\n"),
  };
}
