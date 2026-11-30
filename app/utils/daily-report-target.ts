/**
 * 日報編集を「この運行」を名指しして開くための `?unko_no=` の扱い (旅費編集 CakePHP の
 * `ryohi-rows/view` から開く用、Refs yhonda-ohishi/nginx#814)。
 *
 * 社内 MariaDB 由来の運行NO は 23 桁 (開始日時 12 + 車輌CD 10 + 対象CD 1)、theearth の
 * 運行No (`DailyReportRow.operationNo`) は 22 桁。突き合わせは先頭 22 桁で行う。
 */

const UNKO_NO_RE = /^\d{22,23}$/

/** query の値 → 先頭 22 桁。22/23 桁の数字以外 (配列・空・桁違い) は null */
export function parseTargetOpeNo(v: unknown): string | null {
  return typeof v === 'string' && UNKO_NO_RE.test(v) ? v.slice(0, 22) : null
}

/** 一覧の行がその運行か。target が null なら常に false */
export function isTargetRow(operationNo: string, target: string | null): boolean {
  return target !== null && operationNo.slice(0, 22) === target
}

/** 名指しの運行に当たる行がちょうど 1 件ならその行、0 件・2 件以上なら null (自動でモーダルを開く相手) */
export function pickTargetRow<T extends { operationNo: string }>(rows: readonly T[], target: string | null): T | null {
  const hits = rows.filter(r => isTargetRow(r.operationNo, target))
  return hits.length === 1 ? hits[0]! : null
}

/**
 * `?unko_no=` で開いたときの自動検索を **1 回だけ** 走らせるための札。
 *
 * ★ 走らせた結果、セッションが切れていた (401 → ログイン欄) ときは `release` で札を戻す。
 *   戻さないと、localStorage に古い token が残った状態で開いたとき「ログイン済み」と見て
 *   1 回を使い切り、ログインし直しても修正の画面が開かない (2026-11-29 報告)。
 */
export interface OnceGate {
  /** まだ使っていなければ使って true。使用済みなら false */
  take(): boolean
  /** 使用済みを取り消す (次の `take` が true になる) */
  release(): void
  /** 使用済みか */
  isTaken(): boolean
}

export function createOnceGate(): OnceGate {
  let taken = false
  return {
    take() {
      if (taken) return false
      taken = true
      return true
    },
    release() {
      taken = false
    },
    isTaken: () => taken,
  }
}
