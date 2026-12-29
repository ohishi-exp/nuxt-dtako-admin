/**
 * NET780 の生データ (1 運行) から、車載器が記録した「元の時刻」と「専用」「高速」ボタンの使い方を出す pure ロジック。
 *
 * ## 何を確かめるか
 *
 * 車載機は道路区分ごとに速度警告の線を持ち (`.cfg` の `SPWARN_WAY1〜3_START`)、一般道は 65km/h、高速道・専用道は
 * 90km/h の設定が使われている。一般道で「専用」を押すと 65km/h を超えても警告が出ず、theearth の速度の評価も
 * 満点のままになる。そこで **押してから切るまで一度も自動車専用道に乗らず、65km/h を超えて走った操作**を確認候補にする。
 * 出せるのは場所と速度までで、意図は分からない。次は候補に混ざり得る:
 * - 標識で制限が 70〜80km/h に上がっている一般道
 * - 道路データ (`highways.json`) の基準日より後に開通した専用道
 *
 * **一部でも専用道に乗っていたら候補にしない** (`partial`)。31 運行で数えると、専用道の手前で押した・降りてから切り忘れた
 * 正しい操作が候補の 8 割を占めていた (57 回 → 10 回、2026-12-29)。
 *
 * ## 元の時刻を残す理由
 *
 * theearth・社内のデジタコの行は後から編集される。生データは車載器の記録なので、ボタンと走行の時刻を残して
 * おけば、いつでも今の行と比べられる。
 *
 * ## 生データの形 (`ohishi-exp/dtako-scraper` `docs/net780-binary-format.md`)
 *
 * - `.evd`: 見出し 256 バイトの後に `u32 時刻 | u16 | u8 種別 | u8 | u8 長さ | 本体` が詰めて並ぶ。
 *   種別 0x10+n / 0x20+n = ボタン n の ON / OFF (n は `.cfg` の `OPER_*SW`)、0xA4 / 0xA5 = 走行の開始 / 終了
 * - `.gpd`: 区切り `ff ff` + `u32 時刻 | u32 緯度 | u32 経度 | …`。緯度経度は度分 (DDMM.mmmm × 10⁴)。後ろに続く長さは
 *   一定でない (上の文書は 16 バイト固定・度と書いているが、実データで違った) ので `.spd` と同じく区切りで切る
 * - 時刻はどれも日本時間の壁時計をそのまま UNIX 秒にした値
 */
import { extractZipEntry, readCentralDirectory } from "./zip-entry";
import { Net780SpdError, parseSpd, recordStarts, SPD_SAMPLE_SECONDS, wallString } from "./net780-spd";

/** 一般道の速度警告の線 (km/h)。 */
export const GENERAL_ROAD_WARN_KMH = 65;
/** 路線外の 65km/h 超がこの秒数以上なら確認候補。車載機の一般道の猶予 (`SPWARN_WAY1_EXT_SEC`) と同じ。 */
const CANDIDATE_SECS = 5;
/** 路線からこの距離 (m) 以内なら路線上とみなす。実測のずれは中央値 6〜14m。 */
const ON_ROUTE_M = 50;
/** 停車・ボタン操作の前後は 1 秒ごとに GPS が並ぶので、この秒数で 1 点に畳んで数える。 */
const GPS_BUCKET_SECS = 5;

const HEADER_BYTES = 256;
const M_PER_DEG = 111_320;
const CELL_DEG = 0.01;

/** `scripts/highways/build.mjs` の出力。 */
export interface HighwayData {
  year: number;
  /** 1 本 = 1e-5 度の整数で [経度, 緯度, 差分経度, 差分緯度, ...] */
  lines: number[][];
}

type Segment = [lon1: number, lat1: number, lon2: number, lat2: number];
export type HighwayIndex = Map<string, Segment[]>;

const cellOf = (deg: number) => Math.floor(deg / CELL_DEG);

/** 路線を格子に割り付ける (点ごとに全路線を見ないため)。隣のセルの点も拾えるよう 1 セル広げて入れる。 */
export function buildHighwayIndex(data: HighwayData): HighwayIndex {
  const index: HighwayIndex = new Map();
  for (const line of data.lines) {
    let lon = line[0];
    let lat = line[1];
    for (let i = 2; i < line.length; i += 2) {
      const seg: Segment = [lon / 1e5, lat / 1e5, (lon + line[i]) / 1e5, (lat + line[i + 1]) / 1e5];
      lon += line[i];
      lat += line[i + 1];
      for (let x = cellOf(Math.min(seg[0], seg[2])) - 1; x <= cellOf(Math.max(seg[0], seg[2])) + 1; x++) {
        for (let y = cellOf(Math.min(seg[1], seg[3])) - 1; y <= cellOf(Math.max(seg[1], seg[3])) + 1; y++) {
          const key = `${x},${y}`;
          const cell = index.get(key);
          if (cell) cell.push(seg);
          else index.set(key, [seg]);
        }
      }
    }
  }
  return index;
}

/** 点が自動車専用道の路線上 (50m 以内) か。 */
export function isOnHighway(index: HighwayIndex, lat: number, lon: number): boolean {
  const k = Math.cos((lat * Math.PI) / 180) * M_PER_DEG;
  return (index.get(`${cellOf(lon)},${cellOf(lat)}`) ?? []).some(([lon1, lat1, lon2, lat2]) => {
    const ax = (lon1 - lon) * k;
    const ay = (lat1 - lat) * M_PER_DEG;
    const dx = (lon2 - lon1) * k;
    const dy = (lat2 - lat1) * M_PER_DEG;
    // 長さ 0 の線分は端点までの距離になる (0 割りを避けるため 1 で割る)
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(ax + t * dx, ay + t * dy) <= ON_ROUTE_M;
  });
}

const viewOf = (u: Uint8Array) => new DataView(u.buffer, u.byteOffset, u.byteLength);

export interface EvdEvent {
  ts: number;
  code: number;
}

/** `.evd` → イベントの列。途中で切れた末尾は捨てる。 */
export function parseEvd(evd: Uint8Array): EvdEvent[] {
  const view = viewOf(evd);
  const out: EvdEvent[] = [];
  for (let p = HEADER_BYTES; p + 9 <= evd.length; p += 9 + evd[p + 8]) {
    out.push({ ts: view.getUint32(p, true), code: evd[p + 6] });
  }
  return out;
}

export interface GpsPoint {
  ts: number;
  lat: number;
  lon: number;
}

/** 度分 (32534951 = 32 度 53.4951 分) → 度。 */
const fromDdmm = (v: number) => Math.floor(v / 1e6) + (v % 1e6) / 6e5;

/** `.gpd` → 位置の列。測位できていない点 (緯度か経度が 0) は捨てる。 */
export function parseGpd(gpd: Uint8Array): GpsPoint[] {
  const view = viewOf(gpd);
  const out: GpsPoint[] = [];
  for (const p of recordStarts(gpd)) {
    if (p + 12 > gpd.length) break;
    const lat = view.getUint32(p + 4, true);
    const lon = view.getUint32(p + 8, true);
    if (lat && lon) out.push({ ts: view.getUint32(p, true), lat: fromDdmm(lat), lon: fromDdmm(lon) });
  }
  return out;
}

/** 保存するボタン。番号は `.cfg` の `OPER_LOADSW`・`OPER_UNLOADSW`・`OPER_HIGHSW`・`OPER_BPSW`。 */
const BUTTONS: Record<number, string> = { 1: "積み", 2: "降し", 6: "高速", 7: "専用" };

/** ON / OFF の対を区間にする。押し直しは最初の ON から、対の無い OFF は無視、切り忘れは運行の終わりまで。 */
function pairs(events: readonly EvdEvent[], on: number, off: number, endTs: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let start: number | null = null;
  for (const e of events) {
    if (e.code === on) start ??= e.ts;
    else if (e.code === off && start !== null) {
      out.push([start, e.ts]);
      start = null;
    }
  }
  if (start !== null) out.push([start, endTs]);
  return out;
}

/**
 * - `candidate`: 一度も路線に乗らず、65km/h を超えた
 * - `record`: 一度も路線に乗っていないが、65km/h はほぼ超えていない (押し間違いなど)
 * - `partial`: 路線に乗ったが、路線外のほうが長い (手前で押した・降りた後の切り忘れ)
 * - `ok`: 半分以上が路線上
 * - `unknown`: 区間に GPS が無く、場所を確かめられない
 */
export type WayVerdict = "candidate" | "record" | "partial" | "ok" | "unknown";

export interface WayUse {
  button: string;
  /** 日本時間 `YYYY-MM-DD HH:MM:SS` */
  start: string;
  end: string;
  verdict: WayVerdict;
  /** 押した時の速度 (km/h)。速度の記録が無ければ null */
  start_kmh: number | null;
  max_kmh: number;
  /** 路線上に居ない間に 65km/h を超えていた秒数 */
  off_route_over_secs: number;
  lat: number | null;
  lon: number | null;
}

/** [押してからの秒, 緯度, 経度, 前の点からここまでの最高速度 (km/h)] */
export type TrackPoint = [secs: number, lat: number, lon: number, kmh: number];

/** 候補の、押してから切るまでに走った線。zip は 7 日で消えるので、この部分だけ残す。 */
export interface WayTrack {
  button: string;
  start: string;
  points: TrackPoint[];
}

export interface Net780Analysis {
  /** 「専用」「高速」の判定 (押した順) */
  ways: WayUse[];
  /** 確認候補の線だけ (場所で自動で仕分けるための材料) */
  tracks: WayTrack[];
  /** 車載器の記録そのままの区間 [名前, 開始, 終了] (ボタンと `運転`、開始の順)。編集された行と比べるために残す */
  origin: Array<[name: string, start: string, end: string]>;
}

export interface Net780Files {
  spd: Uint8Array;
  gpd: Uint8Array;
  evd: Uint8Array;
}

/** NET780 の zip (1 運行ぶん) から、解析に使う 3 ファイルを取り出す。ファイル名は運行ごとに違うので拡張子で選ぶ。 */
export async function net780FilesFromZip(zip: ArrayBuffer): Promise<Net780Files> {
  const entries = readCentralDirectory(zip);
  const read = async (ext: string) => {
    const entry = entries.find((e) => e.name.toLowerCase().endsWith(ext));
    if (!entry) throw new Net780SpdError(`NET780 の zip に ${ext} がありません`);
    return extractZipEntry(zip, entry);
  };
  return { spd: await read(".spd"), gpd: await read(".gpd"), evd: await read(".evd") };
}

export function analyzeNet780(files: Net780Files, index: HighwayIndex): Net780Analysis {
  const events = parseEvd(files.evd);
  const endTs = events.at(-1)?.ts ?? 0;
  const gps = parseGpd(files.gpd).map((p) => ({ ...p, onRoute: isOnHighway(index, p.lat, p.lon) }));
  const speeds = parseSpd(files.spd).flatMap((b) =>
    b.speeds.flatMap((v, i) => (v === null ? [] : [{ t: b.t0 + i * SPD_SAMPLE_SECONDS, kmh: v / 10 }])),
  );

  const tracks: WayTrack[] = [];
  const judge = (button: string, start: number, end: number): WayUse => {
    let startKmh: number | null = null;
    let max = 0;
    let over = 0;
    let g = 0; // 速度も GPS も時刻順なので、最寄りの GPS は前から進めるだけで引ける
    for (const { t, kmh } of speeds) {
      if (t < start || t >= end) continue;
      if (t < start + 1) startKmh ??= kmh;
      max = Math.max(max, kmh);
      if (kmh <= GENERAL_ROAD_WARN_KMH) continue;
      while (g + 1 < gps.length && Math.abs(gps[g + 1].ts - t) <= Math.abs(gps[g].ts - t)) g++;
      if (gps.length && !gps[g].onRoute) over++;
    }
    const overSecs = over * SPD_SAMPLE_SECONDS;

    // GPS はボタン操作の 1 秒後に付くことがあるので、終わりを 1 秒延ばす
    const inside = gps.filter((p) => p.ts >= start && p.ts <= end + 1);
    const points = [...new Map(inside.map((p) => [Math.floor(p.ts / GPS_BUCKET_SECS), p])).values()];
    const on = points.filter((p) => p.onRoute).length;
    let verdict: WayVerdict = overSecs >= CANDIDATE_SECS ? "candidate" : "record";
    if (!points.length) verdict = "unknown";
    else if (on > 0) verdict = on * 2 >= points.length ? "ok" : "partial";

    if (verdict === "candidate") {
      let i = speeds.findIndex((s) => s.t >= start); // 点も速度も時刻順なので、前から進めるだけで足りる
      tracks.push({
        button,
        start: wallString(start),
        points: points.map((p) => {
          let kmh = 0;
          for (; i < speeds.length && speeds[i].t <= p.ts; i++) kmh = Math.max(kmh, speeds[i].kmh);
          return [p.ts - start, Number(p.lat.toFixed(5)), Number(p.lon.toFixed(5)), kmh];
        }),
      });
    }

    return {
      button,
      start: wallString(start),
      end: wallString(end),
      verdict,
      start_kmh: startKmh,
      max_kmh: max,
      off_route_over_secs: overSecs,
      lat: inside[0]?.lat ?? null,
      lon: inside[0]?.lon ?? null,
    };
  };

  const buttons = Object.entries(BUTTONS).flatMap(([n, name]) =>
    pairs(events, 0x10 + Number(n), 0x20 + Number(n), endTs).map(([s, e]) => ({ name, s, e })),
  );
  const drives = pairs(events, 0xa4, 0xa5, endTs).map(([s, e]) => ({ name: "運転", s, e }));
  return {
    ways: buttons
      .filter((b) => b.name === "専用" || b.name === "高速")
      .sort((a, b) => a.s - b.s)
      .map((b) => judge(b.name, b.s, b.e)),
    tracks,
    origin: [...buttons, ...drives].sort((a, b) => a.s - b.s).map((b) => [b.name, wallString(b.s), wallString(b.e)]),
  };
}
