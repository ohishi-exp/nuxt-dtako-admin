/**
 * 読取済み運行の「印刷用 PDF」(運転日報・ETC利用明細書) を alc へ送る仕組みの pure 部分
 * (Refs ippoan/alc-app#1191)。
 *
 * 通常点呼の画面で、直近に読み取った運行の日報と ETC 明細をボタン 1 つで印刷するため、
 * relay が 10 分 tick (`VEHICLE_STATE_CRON`) に相乗りして theearth から PDF を取り、
 * auth-worker の RPC (`forwardAlcTenantData`) で alc-dtako-worker へ送る。
 * theearth への通信と送信は DO (`runPrintDocsCron`) が持ち、ここは
 * **どの運行のどの PDF を送るか** (窓・覚え) と **何を送るか** (body) だけを決める。
 *
 * ## 窓 (どの運行を拾うか)
 *
 * - 読取日 = JST の今日。**0〜1 時台は昨日も** (日付が変わった直後に、23 時台に読んだ運行を
 *   落とさないため)。theearth の表示条件 (F-GOS0030) の読取日は**毎回明示で上書きする**
 *   (共有設定に古い下限が残ると期間外が黙って 0 件になる。theearth-venus skill の
 *   『F-GOS0030 の「読取日」条件は残留すると期間外検索を静かに 0 件にする』節)
 * - その中から退社日時 (= 読取時刻、`WorkEndDateTime`) が直近 `PRINT_DOCS_WINDOW_MINUTES` 分の運行
 * - 営業所では絞らない (全営業所)
 *
 * ## 覚え (二度送らない)
 *
 * 送れた (unko_no, kind) を DO storage に覚え、`PRINT_DOCS_MEMO_TTL_MS` (2 日) で捨てる。
 * **送れなかったものは覚えない** — 次の tick でやり直す。ETC 利用が無く帳票が出ない運行は
 * `"none"` として覚える (毎 tick theearth に聞き直さないため)。
 */
import { arrayBufferToBase64 } from "./operation-zip";
import type { DailyReportRow } from "./theearth-report-client";

/** 送る PDF の種類。alc 側の約束 (`kind`) と同じ文字列。 */
export type PrintDocKind = "daily" | "etc";

/** 1 運行あたりに送る種類 (この順で取りに行く)。 */
export const PRINT_DOC_KINDS: readonly PrintDocKind[] = ["daily", "etc"];

/** 退社日時 (= 読取時刻) がこの分数以内の運行を拾う。tick は 10 分なので、
 * 失敗しても窓を外れるまでに何度かやり直せる幅を取る。 */
export const PRINT_DOCS_WINDOW_MINUTES = 90;

/** JST のこの時刻 (時) より前は、読取日に昨日も含める (0〜1 時台)。 */
export const PRINT_DOCS_INCLUDE_YESTERDAY_BEFORE_HOUR = 2;

/** 覚えを捨てるまでの時間 (2 日)。窓 (90 分) より十分長ければよい。 */
export const PRINT_DOCS_MEMO_TTL_MS = 2 * 24 * 3600 * 1000;

/** 1 tick で取りに行く PDF の上限。theearth の帳票生成は 1 件 1〜2 秒かかり、
 * 同じキューで動態の取り込みを待たせるので、溜まっていても 1 回で全部は取らない
 * (残りは次の tick)。 */
export const PRINT_DOCS_MAX_PER_TICK = 20;

/** alc-dtako-worker の受け口 (auth-worker の RPC 越し)。 */
export const PRINT_DOCS_ALC_PATH = "/api/dtako/print-docs";

const JST_OFFSET_MS = 9 * 3600 * 1000;

/** JST の壁時計を "YYYY/MM/DD HH:mm" で返す (F-DES1010 の退社日時と同じ形 = 辞書順が時系列順)。 */
function formatJstMinute(at: Date): string {
  const iso = new Date(at.getTime() + JST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)} ${iso.slice(11, 16)}`;
}

export interface PrintDocsRanges {
  /** F-GOS0030 に上書きする読取日の範囲 (日単位、`withDisplayNarrow` の `readDate`)。 */
  readDate: { from: string; to: string };
  /** 退社日時の窓 (分単位、`harvestDailyReport` の range)。 */
  window: { from: string; to: string };
}

/** `now` から読取日の範囲と退社日時の窓を決める。 */
export function printDocsRanges(now: Date): PrintDocsRanges {
  const today = formatJstMinute(now).slice(0, 10);
  const jstHour = new Date(now.getTime() + JST_OFFSET_MS).getUTCHours();
  const firstDay =
    jstHour < PRINT_DOCS_INCLUDE_YESTERDAY_BEFORE_HOUR
      ? formatJstMinute(new Date(now.getTime() - 24 * 3600 * 1000)).slice(0, 10)
      : today;
  return {
    readDate: { from: `${firstDay} 00:00`, to: `${today} 23:59` },
    window: {
      from: formatJstMinute(new Date(now.getTime() - PRINT_DOCS_WINDOW_MINUTES * 60 * 1000)),
      to: formatJstMinute(now),
    },
  };
}

/** 覚えの 1 件。`result` は `"sent"` (送れた) / `"none"` (帳票が出ない = 送るものが無い)。 */
export interface PrintDocsMemoEntry {
  at: string;
  result: "sent" | "none";
}

/** 覚え。キーは `memoKey(unko_no, kind)`。 */
export type PrintDocsMemo = Record<string, PrintDocsMemoEntry>;

export function memoKey(unkoNo: string, kind: PrintDocKind): string {
  return `${unkoNo}:${kind}`;
}

/** TTL を過ぎた覚えを捨てた写しを返す (日時が読めないものも捨てる)。 */
export function prunePrintDocsMemo(memo: PrintDocsMemo | undefined, now: Date): PrintDocsMemo {
  const out: PrintDocsMemo = {};
  for (const [key, entry] of Object.entries(memo ?? {})) {
    const at = Date.parse(entry.at);
    if (Number.isFinite(at) && now.getTime() - at < PRINT_DOCS_MEMO_TTL_MS) out[key] = entry;
  }
  return out;
}

/** 運行 (F-DES1010 の行) から送る値に要る列だけ。 */
export type PrintDocOperation = Pick<
  DailyReportRow,
  "operationNo" | "startDateTime" | "workEndDateTime" | "vehicleCd" | "vehicleName" | "branchCd"
>;

export interface PendingPrintDoc {
  operation: PrintDocOperation;
  kind: PrintDocKind;
}

/**
 * まだ覚えに無い (運行, 種類) を、退社日時の新しい順に並べて返す。
 * 同じ運行No が 2 行あっても (ページ跨ぎ) 1 回にする。
 */
export function pendingPrintDocs(
  operations: readonly PrintDocOperation[],
  memo: PrintDocsMemo,
): PendingPrintDoc[] {
  const seen = new Set<string>();
  const sorted = [...operations].sort((a, b) =>
    b.workEndDateTime.localeCompare(a.workEndDateTime),
  );
  const out: PendingPrintDoc[] = [];
  for (const operation of sorted) {
    if (seen.has(operation.operationNo)) continue;
    seen.add(operation.operationNo);
    for (const kind of PRINT_DOC_KINDS) {
      if (!memo[memoKey(operation.operationNo, kind)]) out.push({ operation, kind });
    }
  }
  return out;
}

/** 退社日時 "YYYY/MM/DD HH:mm" (JST) を RFC3339 (+09:00) にする。 */
export function readAtRfc3339(workEndDateTime: string): string {
  const m = workEndDateTime.match(/^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/);
  if (!m) throw new Error(`退社日時の形が想定外です: "${workEndDateTime}"`);
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00+09:00`;
}

/**
 * 登録番号 (alc 側で端末の営業所の車両と照合する値)。
 *
 * **theearth の車輌名 (F-DES1010 `lblVehicleName`) をそのまま使う** — 実物は
 * 「地名 分類 かな 一連番号」の登録番号の形 (例「佐賀100あ1234」) で、
 * 一番星の `車輌ﾏｽﾀ.登録番号` を引く口は一番星 worker に無い (#1191 で決定)。
 * 一番星から引く形に変えるときはここ 1 か所を差し替える。
 */
export function registrationNumberOf(operation: PrintDocOperation): string | null {
  return operation.vehicleName;
}

/** alc-dtako-worker の受け口の検査 (ippoan/alc-dtako-worker#44): 付随の文字列は各 64 文字まで。 */
export const PRINT_DOC_TEXT_MAX = 64;
/** 同: unko_no は数字 1〜32 桁。 */
const UNKO_NO_RE = /^\d{1,32}$/;
/** 同: PDF は 20MB 以下 (base64 にする前のバイト数)。 */
export const PRINT_DOC_PDF_MAX_BYTES = 20 * 1024 * 1024;

/**
 * alc へ POST する body (JSON 文字列)。形は #1191 の約束どおり。
 *
 * **受け口の検査に通らない値は投げる (切り詰めない)** — 登録番号を切ると照合が黙って外れる。
 * 送っても 400 になるだけなので、theearth の値が想定外であることを先に名指しする。
 */
export function buildPrintDocBody(
  operation: PrintDocOperation,
  kind: PrintDocKind,
  pdf: Uint8Array,
): string {
  if (!UNKO_NO_RE.test(operation.operationNo)) {
    throw new Error(`運行NO が数字 1〜32 桁ではありません (${operation.operationNo.length} 文字)`);
  }
  if (pdf.byteLength > PRINT_DOC_PDF_MAX_BYTES) {
    throw new Error(`PDF が ${PRINT_DOC_PDF_MAX_BYTES} バイトを超えています (${pdf.byteLength} バイト)`);
  }
  const text = {
    vehicle_cd: operation.vehicleCd ?? "",
    vehicle_name: operation.vehicleName ?? "",
    registration_number: registrationNumberOf(operation),
    branch_cd: operation.branchCd ?? "",
  };
  for (const [key, value] of Object.entries(text)) {
    if (value !== null && value.length > PRINT_DOC_TEXT_MAX) {
      throw new Error(`${key} が ${PRINT_DOC_TEXT_MAX} 文字を超えています (${value.length} 文字)`);
    }
  }
  return JSON.stringify({
    unko_no: operation.operationNo,
    kind,
    read_at: readAtRfc3339(operation.workEndDateTime),
    ...text,
    pdf_base64: arrayBufferToBase64(toArrayBuffer(pdf)),
  });
}

/**
 * theearth の帳票応答 (F-GRS0010) を PDF 本体だけに切り詰める。
 *
 * 応答は PDF の後ろに HTML を足して返すことがある (`daily-report-preview.ts` の module doc、
 * 実測 934 B)。netprint は通ったが、**プリンターへ IPP で直送する**この経路では後ろの
 * HTML を持ち込まない。最後の `%%EOF` (と直後の改行) までを返す。
 * 先頭が `%PDF-` でない・`%%EOF` が無いものは PDF ではないので投げる (黙って送らない)。
 */
export function trimPdfTrailer(bytes: Uint8Array): Uint8Array {
  const head = String.fromCharCode(...bytes.subarray(0, 5));
  if (head !== "%PDF-") throw new Error("帳票の応答が PDF ではありません (先頭が %PDF- でない)");
  const eof = [0x25, 0x25, 0x45, 0x4f, 0x46]; // "%%EOF"
  for (let i = bytes.length - eof.length; i >= 0; i--) {
    if (eof.every((c, j) => bytes[i + j] === c)) {
      let end = i + eof.length;
      if (bytes[end] === 0x0d) end++;
      if (bytes[end] === 0x0a) end++;
      return bytes.subarray(0, end);
    }
  }
  throw new Error("帳票の応答に %%EOF がありません (PDF が途中で切れている)");
}

/** 直近 1 回の印刷 PDF 取得の結末 (`GET /cron/print-docs/last` が返す形)。 */
export interface PrintDocsCronLastRun {
  comp_id: string;
  started_at: string;
  finished_at: string;
  /** 途中で止まらず、失敗が 0 件なら true。 */
  ok: boolean;
  /** 最後に `ok` で終わった時刻。失敗した回は前回の値を持ち回る。 */
  last_success_at: string | null;
  /** 窓に入った運行の数 (null = 一覧まで届かなかった)。 */
  operations: number | null;
  /** 覚えに無かった (運行, 種類) の数。 */
  pending: number | null;
  /** 送れた数。 */
  sent: number;
  /** ETC 利用 0 件で送るものが無かった数 (F-NRS1030 の一覧に行が無い)。 */
  none: number;
  /** 取得か送信に失敗した数 (次の tick でやり直す)。 */
  failed: number;
  /** 上限・送信先の停止で、この回は取りに行かなかった数。 */
  deferred: number;
  /** 最初の失敗の文面 (運行NO・氏名は入れない)。 */
  error: string | null;
}

/** `runPrintDocs` が外 (theearth・alc) に触る口。DO が束ねて渡す。 */
export interface PrintDocsDeps {
  /** 読取日を上書きして、退社日時が窓に入る運行を返す。 */
  fetchOperations(ranges: PrintDocsRanges): Promise<PrintDocOperation[]>;
  /**
   * 窓の中で ETC の利用がある運行の運行No (F-NRS1030 の一覧)。**一覧に無い運行は ETC 利用 0 件**
   * (行そのものが出ない)。ETC を送る候補があるときだけ、1 回だけ呼ぶ。
   */
  fetchEtcOperationNos(ranges: PrintDocsRanges): Promise<Set<string>>;
  /** 1 運行 1 種類の PDF。 */
  fetchPdf(operation: PrintDocOperation, kind: PrintDocKind): Promise<Uint8Array>;
  /** alc へ送る。失敗は投げる。 */
  send(body: string): Promise<void>;
}

export interface PrintDocsRunResult {
  /** 次に storage へ書く覚え (TTL 切れを捨て、この回の sent/none を足したもの)。 */
  memo: PrintDocsMemo;
  operations: number | null;
  pending: number | null;
  sent: number;
  none: number;
  failed: number;
  deferred: number;
  /** 一覧が取れなかった・最初の失敗の文面。 */
  error: string | null;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** 失敗の文面。上流の本文 (alc のエラー応答等) に運行NO が混ざってもログに出さないよう伏せる。 */
function describe(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\d{20,}/g, "<運行NO>");
}

/**
 * 1 tick ぶん: 窓の運行を拾い、覚えに無い (運行, 種類) を新しい順に
 * `PRINT_DOCS_MAX_PER_TICK` 件まで取って送る。
 *
 * - **1 件の失敗で他を止めない** (theearth の 1 運行の帳票失敗は、その 1 件だけ次の tick へ)
 * - **送信に失敗したら、この回の残りは取りに行かない** (`deferred`)。送り先が止まっている
 *   (alc 側の未 deploy で 404 等) と全件が同じ理由で落ちるので、theearth に帳票を作らせる
 *   だけ無駄になる。次の tick でやり直す
 * - 失敗の文面に運行NO・氏名は入れない (ログに出るため)。何件目かだけを添える
 */
export async function runPrintDocs(
  deps: PrintDocsDeps,
  now: Date,
  storedMemo: PrintDocsMemo | undefined,
): Promise<PrintDocsRunResult> {
  const memo = prunePrintDocsMemo(storedMemo, now);
  const result: PrintDocsRunResult = {
    memo,
    operations: null,
    pending: null,
    sent: 0,
    none: 0,
    failed: 0,
    deferred: 0,
    error: null,
  };
  let operations: PrintDocOperation[];
  try {
    operations = await deps.fetchOperations(printDocsRanges(now));
  } catch (err) {
    result.error = `運行一覧 (F-DES1010) を取れませんでした: ${describe(err)}`;
    return result;
  }
  result.operations = operations.length;
  const pending = pendingPrintDocs(operations, memo);
  result.pending = pending.length;

  const batch = pending.slice(0, PRINT_DOCS_MAX_PER_TICK);
  result.deferred = pending.length - batch.length;
  const ranges = printDocsRanges(now);
  // ETC の有無は一覧 1 回で決める (候補が無い回は theearth に聞かない)。一覧の失敗は
  // ETC の候補だけを失敗に数える (日報は続ける)。
  let etcList: Promise<Set<string>> | undefined;
  const hasEtc = async (operation: PrintDocOperation): Promise<boolean> => {
    etcList ??= deps.fetchEtcOperationNos(ranges).catch((err: unknown) => {
      throw new Error(`ETC 利用明細書の一覧 (F-NRS1030) を取れませんでした: ${describe(err)}`);
    });
    return (await etcList).has(operation.operationNo);
  };
  for (let i = 0; i < batch.length; i++) {
    const { operation, kind } = batch[i];
    // body (PDF の検査・base64 化を含む) までを「取得」とみなす。ここでの失敗は
    // その 1 件だけ次の tick へ回し、残りは続ける。
    let body: string | null;
    try {
      body =
        kind === "etc" && !(await hasEtc(operation))
          ? null
          : buildPrintDocBody(operation, kind, trimPdfTrailer(await deps.fetchPdf(operation, kind)));
    } catch (err) {
      result.failed++;
      result.error ??= `${kind} の PDF を取れませんでした (${i + 1} 件目): ${describe(err)}`;
      continue;
    }
    const at = now.toISOString();
    if (body === null) {
      memo[memoKey(operation.operationNo, kind)] = { at, result: "none" };
      result.none++;
      continue;
    }
    try {
      await deps.send(body);
    } catch (err) {
      result.failed++;
      result.error ??= `${kind} の PDF を送れませんでした (${i + 1} 件目): ${describe(err)}`;
      result.deferred += batch.length - i - 1;
      break;
    }
    memo[memoKey(operation.operationNo, kind)] = { at, result: "sent" };
    result.sent++;
  }
  return result;
}
