/**
 * 給油 (インタンク) 画面の純粋ロジック (Refs yhonda-ohishi/nginx#814)。
 * 移植元は CakePHP の `templates/FuelIntank/index.php` と `FuelIntankController::index`。
 * 画面 (`app/pages/fuel/intank.vue`) はここで組んだ文字列と判定を並べるだけ。
 */
import type { DtakoRowTimes, FuelIntankRow, FuelStart, FuelUploadResponse } from '~/types'

/** `YYYY-MM-DD HH:MM:SS` を数字だけに分ける。形が違えば null。 */
function splitDatetime(s: string): string[] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s)
  return m ? m.slice(1) : null
}

/**
 * start の選択肢の表示 (CakePHP の `slip_num . " " . i18nformat("yyMMdd_HHmmss")`)。
 * datetime の形が読めなければ原文のまま後ろに付ける。
 */
export function startLabel(start: FuelStart): string {
  const p = splitDatetime(start.datetime)
  const stamp = p ? `${p[0]!.slice(2)}${p[1]}${p[2]}_${p[3]}${p[4]}${p[5]}` : start.datetime
  return `${start.slip_num} ${stamp}`
}

/** 表の日時 (CakePHP の `yy/MM/dd HH:mm`)。null は空、読めない形は原文のまま。 */
export function formatShortDatetime(s: string | null | undefined): string {
  if (!s) return ''
  const p = splitDatetime(s)
  return p ? `${p[0]!.slice(2)}/${p[1]}/${p[2]} ${p[3]}:${p[4]}` : s
}

/** 小数 2 桁に丸める。`-0` は `+0` に寄せる (`(-0).toLocaleString()` は `"-0"` を出す)。 */
function round2(x: number): number {
  return Math.round(x * 100) / 100 + 0
}

/**
 * 数量の表示 (小数 2 桁・3 桁ごとに `,`。CakePHP の `Number::format($q, ["places" => 2])`)。
 * 先に 2 桁へ丸めるので `-0.001` は `-0.00` ではなく `0.00` になる。
 */
export function formatQuantity(q: number): string {
  return round2(q).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** `dtako_fuel_array` の 1 件 (`yyyyMMddHHmm_1,234.50`) を読んだもの。 */
export interface FuelArrayEntry {
  /** `yyyy/MM/dd HH:mm` */
  datetime: string
  quantity: number
}

/** `dtako_fuel_array` の 1 件を日時と数量に分ける。形が違えば null。 */
export function parseFuelArrayEntry(s: string): FuelArrayEntry | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})_(-?[\d,]+(?:\.\d+)?)$/.exec(s)
  if (!m) return null
  return {
    datetime: `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}`,
    quantity: Number(m[6]!.replace(/,/g, '')),
  }
}

/** dtako_row_id の付け替えの選択肢 1 件。`value` が空文字なら NULL に戻す。 */
export interface DtakoRowOption {
  value: string
  label: string
}

/**
 * `dtako_fuel_array` を付け替えの選択肢にする (CakePHP の `<select name="dtako_row_id">`)。
 * 1 つの運行に給油が複数あれば同じ value が複数並ぶ (CakePHP と同じ)。読めない項目は原文を表示する。
 * `current` (いま紐づいている dtako_row_id) が選択肢に無ければ先頭に足す — 無いままだと select が
 * 別の項目を選んだ見た目になり、「保存」で黙って付け替わる。
 * `times` (`dtako_row_times`) にその運行があれば、運行の出庫・帰庫日時も並べる (null の側は「—」)。
 */
export function dtakoRowOptions(
  array: Record<string, string[]> | null | undefined,
  current?: string | null,
  times?: Record<string, DtakoRowTimes> | null,
): DtakoRowOption[] {
  const options = Object.entries(array ?? {}).flatMap(([id, entries]) => entries.map((raw) => {
    const e = parseFuelArrayEntry(raw)
    const what = e ? `${e.datetime} ${formatQuantity(e.quantity)}` : raw
    const idText = id === '' ? '運行なし' : id
    const t = times?.[id]
    if (!t) return { value: id, label: `${what} (${idText})` }
    const span = `出庫 ${formatShortDatetime(t.departed_at) || '—'} 〜 帰庫 ${formatShortDatetime(t.returned_at) || '—'}`
    return { value: id, label: `給油 ${what} ｜ ${span} ｜ ${idText}` }
  }))
  if (current && !options.some(o => o.value === current)) {
    options.unshift({ value: current, label: `${current} (いまの値・当日の給油に無し)` })
  }
  return options
}

/**
 * 誤差一覧の「紐づけ候補」: その行の当日の dtako 給油 (`dtako_fuel_array`) のうち、運行に紐づいていて
 * (`dtako_row_id` が空でない)、いま紐づいている運行とは別のもの。同じ運行の給油が複数あっても 1 件にする。
 */
export function linkCandidates(row: FuelIntankRow): DtakoRowOption[] {
  const seen = new Set<string>()
  return dtakoRowOptions(row.dtako_fuel_array, null, row.dtako_row_times).filter((o) => {
    if (o.value === '' || o.value === row.dtako_row_id || seen.has(o.value)) return false
    seen.add(o.value)
    return true
  })
}

/**
 * 差異 (給油の数量 − dtako の合計)。dtako の合計が無い行は null (CakePHP は「error」と出す)。
 * 小数 2 桁に丸める (浮動小数の誤差で 0 が 0 でなくならないように)。
 */
export function quantityDiff(row: FuelIntankRow): number | null {
  if (row.dtako_fuel_sum == null) return null
  return round2((row.qt ?? 0) - row.dtako_fuel_sum)
}

/**
 * Dtako とずれている行か (画面は行ごと色付けする)。差異が 0 でなければ true、dtako の合計が無い
 * (集計なし) 行は数量が 0 でも true。ユーザーの依頼 (nginx#814) で、集計なしは常に強調する
 * — CakePHP は `Qt - null` を差異とみなしたので数量 0 の集計なしを強調しなかったが、そこは変えた。
 */
export function isDiffHighlighted(row: FuelIntankRow): boolean {
  const d = quantityDiff(row)
  return d === null || d !== 0
}

/**
 * 誤差一覧に載せる行か。差異の絶対値が `tolerance` を超える行と、dtako の合計が無い (集計なし) 行。
 * `tolerance` ちょうどは載せない (ユーザーの依頼「誤差 0.05 までは無視」)。
 */
export function isOverTolerance(row: FuelIntankRow, tolerance: number): boolean {
  const d = quantityDiff(row)
  return d === null || Math.abs(d) > tolerance
}

/** `YYYY-MM-DD…` の日付に日数を足して `YYYY-MM-DD` にする (暦の計算だけなので UTC で数える)。 */
function shiftDate(ymd: string, days: number): string {
  const [y, m, d] = ymd.slice(0, 10).split('-').map(Number)
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10)
}

/**
 * 「日報を直す」で開く `/daily-report-edit` の query。値は日報編集の期間欄 (datetime-local の
 * `YYYY-MM-DDTHH:mm`) の形。日報の一覧は読取日 (退社日時) で絞るので、`to` は帰庫日の**翌日** 23:59
 * にして、読取日が帰庫より後になる運行を落とさない。出庫・帰庫が無い (集計なし) 行は給油日の
 * 前日 00:00 〜 翌日 23:59。`driver` は乗務員名 (無ければ付けない)。`vehicleCd` は車輌CD
 * (`normalizeVehicleCd` で 1〜8 桁になるときだけ。日報編集の車輌CD 欄の形)。
 */
export function dailyReportEditQuery(row: FuelIntankRow): Record<string, string> {
  const departed = row.dtako_row?.departed_at || row.dtako_row?.returned_at
  const returned = row.dtako_row?.returned_at || row.dtako_row?.departed_at
  const from = departed ? shiftDate(departed, 0) : shiftDate(row.datetime, -1)
  const to = returned ? shiftDate(returned, 1) : shiftDate(row.datetime, 1)
  const query: Record<string, string> = { from: `${from}T00:00`, to: `${to}T23:59` }
  const driver = row.dtako_row?.driver_name?.trim()
  if (driver) query.driver = driver
  const vehicleCd = normalizeVehicleCd(row.car?.vehicle_cd)
  if (vehicleCd && vehicleCd.length <= 8) query.vehicleCd = vehicleCd
  return query
}

/**
 * 車輌CD の比較・受け渡し用の形。数字だけなら先頭ゼロを落とした文字列 (全部 0 なら `"0"`)、
 * それ以外 (空・null・数字以外を含む) は null。DB の値 (`"0000002158"`) と theearth の
 * masters の code (`"2158"`) の先頭ゼロの差は、ここ 1 か所だけで吸収する。
 */
export function normalizeVehicleCd(v: string | null | undefined): string | null {
  if (!v || !/^\d+$/.test(v)) return null
  return v.replace(/^0+(?=\d)/, '')
}

/**
 * 車はカードに登録済みなのに車輌CD が引けない行か (社内のデジタコ車両マスタ `dtako_cars` にその車が無い)。
 * 車輌CD で突き合わせる所 (日報編集の「fuel の給油から選ぶ」) に出てこないので、画面で警告する。
 * `vehicle_cd` の項目ごと無い行 (`?start=` 無しの一覧) は分からないので false。
 */
export function isVehicleCdMissing(row: FuelIntankRow): boolean {
  return row.car?.vehicle_cd === null || row.car?.vehicle_cd === ''
}

/**
 * `/dvr-map` で開く車の指定。車輌CD (`vehicle`) があればそれ、無ければ車番 (`vehicle_name`)。
 * 車輌CD は dtako_cars から引くので、そこに行の無い車 (日報には紐づくのに車輌CD が空) は車番で探す。
 * theearth の車両名は給油側の車番と同じ形 (`長崎100あ4381`) なので、空白を除いて比べる
 */
export type DvrVehicleQuery = { vehicle: string } | { vehicle_name: string }

/** 車番の比較用の形 (空白を全部除く)。空なら null */
export function compactVehicleName(v: string | null | undefined): string | null {
  const s = (v ?? '').replace(/\s+/g, '')
  return s === '' ? null : s
}

/** theearth の車 (車輌CD と車両名) が指定に当たるか */
export function matchesDvrVehicle(cd: string | null | undefined, name: string | null | undefined, q: DvrVehicleQuery): boolean {
  if ('vehicle' in q) {
    const want = normalizeVehicleCd(q.vehicle)
    return want !== null && normalizeVehicleCd(cd) === want
  }
  const want = compactVehicleName(q.vehicle_name)
  return want !== null && compactVehicleName(name) === want
}

/** 画面に出す車の名前 (車輌CD か車番) */
export function dvrVehicleLabel(q: DvrVehicleQuery): string {
  return 'vehicle' in q ? q.vehicle : q.vehicle_name
}

/**
 * URL の query から車の指定を読む (`vehicle` は数字 1〜8 桁、`vehicle_name` は空でない文字列)。
 * 両方あれば `vehicle` を採る。読めなければ null
 */
export function dvrVehicleFromQuery(query: { vehicle?: unknown, vehicle_name?: unknown }): DvrVehicleQuery | null {
  if (typeof query.vehicle === 'string' && /^\d{1,8}$/.test(query.vehicle)) return { vehicle: query.vehicle }
  const name = typeof query.vehicle_name === 'string' ? compactVehicleName(query.vehicle_name) : null
  return name ? { vehicle_name: name } : null
}

/**
 * `/dvr-map` の現在地一覧から、指定の車で GPS が取れているものを探し、
 * 地図マーカー上の index (= GPS のある行だけ数えた順番) を返す。見つからない・GPS が無いときは null。
 */
export function vehicleStateMarkerIndex(
  states: ReadonlyArray<{ vehicleCd: string | null, vehicleName?: string | null, latitude: number | null, longitude: number | null }>,
  q: DvrVehicleQuery,
): number | null {
  const withGps = states.filter(v => v.latitude != null && v.longitude != null)
  const idx = withGps.findIndex(v => matchesDvrVehicle(v.vehicleCd, v.vehicleName, q))
  return idx >= 0 ? idx : null
}

/** 現在地一覧 (全事業所) のうち指定の車の行 (GPS の有無は問わない)。居なければ null */
export function findDvrVehicleState<T extends { vehicleCd: string | null, vehicleName?: string | null }>(
  states: ReadonlyArray<T>,
  q: DvrVehicleQuery,
): T | null {
  return states.find(v => matchesDvrVehicle(v.vehicleCd, v.vehicleName, q)) ?? null
}

/**
 * `/dvr-map?vehicle=…&at=…` で、その日の動態履歴が 0 点だったときの 1 文。
 * theearth の DVR マスタ (`Request_NetDvrFuncInitValue`) には載らない車がある
 * (2026-11-27 comp 27324455 実測: マスタ 173 台 / 現在地一覧 207 台、一覧にあってマスタに無い車 58 台。
 * 見た 9 台 (車輌CD 2424 と先頭 8 台) はデータ時刻が 2025-09-24 か空)。
 * 現在地一覧の行 (`state`) があれば、最後にデータが来た時刻を添えて「なぜ無いか」を示す
 */
export function dvrNoTrackMessage(
  q: DvrVehicleQuery,
  day: string,
  state: { vehicleName?: string | null, dataDatetime: string | null } | null,
): string {
  const name = 'vehicle' in q && state?.vehicleName ? ` (${state.vehicleName})` : ''
  const base = `車両 ${dvrVehicleLabel(q)}${name} の ${day} の位置データがありません`
  if (!state) return base
  return state.dataDatetime
    ? `${base} (theearth の最終データ ${state.dataDatetime})`
    : `${base} (theearth に位置データの記録がありません)`
}

/**
 * 「位置を見る」で開く `/dvr-map` の query。車の指定 ([`DvrVehicleQuery`]) と `at` (給油日時 `YYYY-MM-DDTHH:mm`)。
 * 車輌CD も車番も無い行は null (ボタンを出さない)。`at` の形は dvr-map 側が検査する。
 */
export function dvrMapQuery(row: FuelIntankRow): DvrVehicleQuery & { at: string } | null {
  const at = row.datetime.slice(0, 16).replace(' ', 'T')
  const vehicle = normalizeVehicleCd(row.car?.vehicle_cd)
  if (vehicle) return { vehicle, at }
  const name = compactVehicleName(row.car?.name ?? row.dtako_row?.car_name)
  return name ? { vehicle_name: name, at } : null
}

/** 数量の合計 (表の最下行。CakePHP の `$sum += $fuelIntank->Qt`)。小数 2 桁に丸める。 */
export function totalQuantity(rows: FuelIntankRow[]): number {
  return round2(rows.reduce((s, r) => s + (r.qt ?? 0), 0))
}

/** アップロード結果の 1 文。 */
export function uploadResultText(res: Pick<FuelUploadResponse, 'inserted' | 'skipped'>): string {
  return `追加 ${res.inserted} 件 / 既存 ${res.skipped} 件`
}

/** 応答の `key` (`utran/<sha256>.csv`) から sha256 を取り出す。形が違えば null。 */
export function sha256FromKey(key: string): string | null {
  const m = /^utran\/([0-9a-f]{64})\.csv$/.exec(key)
  return m ? m[1]! : null
}

/**
 * アップロードの失敗の 1 文。CSV の誤り (400 `{error:"csv", line, reason}`) だけは
 * 何行目の何が悪いかを出す。それ以外は null (呼び手が汎用の文にする)。
 * `request()` の Error は `API エラー (400): <本文>` の形で本文を持つ。
 */
export function describeCsvError(message: string): string | null {
  const m = /\(400\): (\{.*\})$/s.exec(message)
  if (!m) return null
  let body: unknown
  try {
    body = JSON.parse(m[1]!)
  }
  catch {
    return null
  }
  const b = body as { error?: unknown, line?: unknown, reason?: unknown }
  if (b.error !== 'csv') return null
  const where = typeof b.line === 'number' ? `${b.line} 行目` : '行不明'
  const why = typeof b.reason === 'string' ? b.reason : '理由不明'
  return `CSV の ${where}が読めません: ${why}`
}

/** 表を覚えておく入れ物 ([`createRowsCache`])。 */
export interface RowsCache<T> {
  /** `key` の表。覚えていればそれを返し、`force` なら読み直す。読み込み中なら同じ読み込みを待つ */
  get: (key: string, force?: boolean) => Promise<T>
  /** `keys` を `concurrency` 本ずつ先に読んでおく。失敗は覚えず、投げもしない */
  prefetch: (keys: readonly string[], concurrency: number) => Promise<void>
  /** 覚えた表をすべて捨てる (書き込みや再読み込みの後) */
  clear: () => void
}

/**
 * start ごとの給油の表を覚えておく。start の突き合わせは上流で 1 件 6〜9 秒かかる (2026-11-18 に本番で
 * 実測: 17 行で 9.1 秒・11 行で 6.4 秒) ので、選び直すたびに読み直さず、新しい start は先に読んでおく。
 * 失敗した読み込みは覚えない (次に選んだときに読み直す)。
 */
export function createRowsCache<T>(load: (key: string) => Promise<T>): RowsCache<T> {
  const entries = new Map<string, Promise<T>>()

  function get(key: string, force = false): Promise<T> {
    const hit = entries.get(key)
    if (hit && !force) return hit
    const p = load(key)
    entries.set(key, p)
    p.catch(() => {
      if (entries.get(key) === p) entries.delete(key)
    })
    return p
  }

  async function prefetch(keys: readonly string[], concurrency: number): Promise<void> {
    const queue = [...keys]
    const worker = async () => {
      for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
        await get(key).catch(() => undefined)
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
  }

  return { get, prefetch, clear: () => entries.clear() }
}
