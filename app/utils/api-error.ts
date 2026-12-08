import { describeApiError, nextStepForStatus } from '@ohishi-exp/dtako-kit'

/**
 * **parse 済みのエラー本文**から理由の 1 文を拾う (Refs #1050)。無ければ `null`。
 *
 * `describeApiError` が `err.data` に対してやっている選び方**だけ**を切り出したもの。
 * 入口が違う: あちらは ofetch の `FetchError`、こちらは `await res.json()` の**素の値**。
 * `${status}` の前置きも「次の一手」も付けない — それは呼び出し側が決める。
 *
 * ## ★ 順序は `[error, message, statusMessage]`。`statusMessage` を先に読まないこと
 *
 * **理由は 2 つあり、server route の書き方によってどちらが効くかが変わる** (#1050)。
 * **どちらの向きでも `message` 先が正しい**ので、route ごとに読み分けない:
 *
 * | server 側の書き方 | `statusMessage` | `message` | `statusMessage` 先だと |
 * | --- | --- | --- | --- |
 * | **role gate** (`server/utils/require-role.ts`) と ichiban proxy — **両方を明示** | ASCII | 日本語 | **画面が ASCII になる** |
 * | **`statusMessage` だけ渡す** (netprint / kyuyo-master / net780-archive の自前エラー) | 日本語 | **h3 が同じ日本語を写す** | 同じ値なので**変わらない** |
 *
 * 2 行目は h3 1.15.6 で実測 (`createError({ statusMessage: '… が未設定です' })` →
 * `e.message` に同じ文字列)。**ただし `H3Error.toJSON()` を通る経路では
 * `statusMessage` だけが sanitize され、非 ASCII が落ちる**
 * (`"SCRAPER_RELAY service binding "` になるのを実測) — `message` は素通しなので、
 * **その経路に変わったときに壊れないのも `message` 先の側**。
 *
 * **`statusMessage` に日本語を入れないこと自体は今も禁止** (本番 workerd で reason
 * phrase が壊れる。#1032 / #886)。この順序はその禁止の代わりではなく、独立した保険。
 *
 * `error` を先頭に置くのは upstream proxy が passthrough する `{ error: '…' }` (文字列)
 * を先に見るため — **この順序の根拠は `describeApiError` の doc が正**。
 *
 * ## ★ `??` で繋がない
 *
 * Nitro の既定の本文は `{ error: true, url, statusCode, statusMessage, message, data }` で
 * **`error` が真偽値**。`d.error ?? d.message` は `true` で止まる。**文字列である最初の
 * 1 つ**を選ぶ (`describeApiError` と同じ)。
 *
 * ## 拾えなかったときに何を出すかは呼び出し側の話
 *
 * `null` を返すだけで `HTTP ${status}` のような代替は作らない。**「理由が無い」と
 * 「理由を読めなかった」を同じ見た目にしない**ためで、画面ごとに書き分けたい
 * (`describeResponseFailure` の注記と同じ理由)。
 */
export function pickBodyReason(body: unknown): string | null {
  if (typeof body === 'string') return body === '' ? null : body
  if (typeof body !== 'object' || body === null) return null
  const d = body as Record<string, unknown>
  const picked = [d.error, d.message, d.statusMessage].find(v => typeof v === 'string')
  return typeof picked === 'string' ? picked : null
}

/**
 * 非 2xx の応答を、**status と parse 済みの本文ごと**運ぶ失敗 (Refs #1133 c1133-47)。
 *
 * `app/utils/api.ts` の「理由を拾って `Error.message` にして投げる」口 (`pickBodyReason(body) ??
 * `HTTP ${status}``) は本文を捨てるので、呼び手が本文の `data` を見て言い分けたいとき
 * (下の {@link isAlcDriverNotFound}) に使えない。欄の名前を ofetch の `FetchError` に合わせてある
 * (`statusCode` / `data`) ので、{@link caughtErrorStatus} も {@link describeCaughtError} も
 * そのまま読める — status や理由の読み方をもう 1 つ書かない。
 *
 * `message` は本文の理由 ({@link pickBodyReason})。**理由が無いときの文に status を入れない** —
 * `describeCaughtError` が status を前置するので、`HTTP 503` にすると画面が `503 HTTP 503` になる
 * (status が 2 回出るだけで理由が無い、#900 と同じ型)。
 */
export class ResponseFailure extends Error {
  constructor(readonly statusCode: number, readonly data: unknown) {
    super(pickBodyReason(data) ?? '応答に理由が入っていません')
    this.name = 'ResponseFailure'
  }
}

/**
 * 「乗務員CD が alc に未登録」の失敗か — **404 かつ本文の `data.upstream` が `'alc'`** のときだけ。
 * `server/utils/y-time-rows.ts` が運行の経路の上流の失敗にだけ付ける印で、R2 にテンプレが無い 404 や、
 * 勤怠の経路の失敗 (`data.source = 'kintai'`) には付かない。**404 だけで未登録と言わない。**
 * 訴訟準備の出力タブとエラータブが同じこの判定を通る。`body` は Nitro のエラー本文 (応答なしは null)。
 */
export function isAlcDriverNotFound(httpStatus: number | null, body: unknown): boolean {
  return httpStatus === 404 && (body as { data?: { upstream?: unknown } } | null)?.data?.upstream === 'alc'
}

/**
 * 非 2xx の `Response` から**人が読める 1 文**を作る (Refs #996)。
 *
 * `describeApiError` との違いは**入口と出口の両方**:
 *
 * | | 入口 | 出口 |
 * | --- | --- | --- |
 * | `describeApiError` | `$fetch` (ofetch) が投げた `FetchError` | `${status} ${理由}` |
 * | `describeResponseFailure` | 生 `fetch` の `Response` (本文は未読) | `${status} ${理由} — ${次の一手}` |
 *
 * ## ★ 直した欠陥 — 本文をそのまま画面に貼っていた (Refs #996)
 *
 * `/vehicle-settings` は `抽出失敗 (401): ${await res.text()}` の形で、
 * Nitro のエラー本文 (`{"error":true,"statusCode":401,"statusMessage":"Unauthorized",…}`)
 * を**そのまま画面に出していた**。人が読み取るべきなのは「ログインが切れた」という
 * ただ 1 つの事実なのに、**次に何をすればいいか (再ログイン) が 1 文字も無かった**。
 *
 * ## ★ 401 は `describeApiError` に通すだけでは直らない
 *
 * `requireAuth` (`@ippoan/auth-client/server`) が投げるのは
 * `createError({ statusCode: 401, statusMessage: 'Unauthorized' })` **固定**
 * (`src/server/auth.mjs`)。**日本語の理由は最初から存在しない**ので、本文を正しく
 * 読んでも画面に出るのは `401 Unauthorized` だけ。**理由を拾う話ではなく、
 * 次の一手を足す話**なので、`status` ごとの一文をこちら側で持つ。
 *
 * ## ★ 401 / 403 / 404 / 5xx を混ぜない (`kyuyo-access.ts` と同じ理由)
 *
 * | status | 意味 | 次の一手 |
 * | --- | --- | --- |
 * | **401** | ログインの話。**introspect 不達もここに来る** (下記) | 再ログイン |
 * | **403** | **その人の権限の話。**再ログインしても変わらない | 管理者に依頼 |
 * | **404** | **指した対象が無い話。**送った内容は正しい (下記) | 出し直して指し直す |
 * | **413** | 送ったファイルの大きさの話 | 小さくして送り直す |
 * | **5xx** | **設定・障害の話。権限とは無関係** | 復旧を待つ |
 * | その他 4xx | 送った内容の話 | 内容を直す |
 *
 * **`introspectToken` は auth-worker に届かなくても `{ active: false }` に倒す**
 * (`src/server/introspectCore.mjs` の `catch`) ので、**認証サーバの障害も 401 になる**。
 * ブラウザ側からこの 2 つは区別できない。だから 401 の文は「再ログイン」を先に置きつつ、
 * **「再ログインしても直らないときは認証サーバに繋がっていない」**まで書く
 * (書かないと「再ログインしたのに直らない = 自分に権限が無い」と誤読される)。
 *
 * ## ★ 404 を「その他 4xx」に落とさない (Refs #1005 #1021)
 *
 * `/vehicle-settings/history` と `<VehicleSettingsDumpPicker>` は、**一覧に出ている行を
 * クリックしただけ**で `object.get.ts` の 404 (`object not found: <key>`) を受け取る。
 * 「その他 4xx」に落ちると前置きが「**送った内容をサーバが受け付けませんでした。
 * 上の理由のとおりに直してから**」になるが、**押した人は何も送っていない**し、
 * 直せるものも無い。**一覧が古くなっただけ**なので、そう書いて画面ごとの
 * `retry` (= 一覧の取り直し) に繋ぐ。
 *
 * **一覧を取り直す動線は `retry` が持つ。**ここに「一覧を取り直してから」を書くと、
 * `retry` が既に「「履歴を取得」で一覧を取り直し、行をクリックし直してください」の
 * 画面で**同じ指示が 2 回出る**。理由は共通・やり直し方は画面ごと、を崩さないこと。
 *
 * この 2 画面は **#1005 で呼び出し側に `if (res.status === 404)` を置く暫定**を
 * 通していた (`api-error.ts` が別タスクの持ち物だったため)。**その暫定はこの枝と
 * 引き換えに消えている** — 同じものを呼び出し側へ戻さないこと。
 *
 * ## ★ 「理由が無い」と「理由を読めなかった」を同じ見た目にしない
 *
 * 本文が空 / JSON でない / JSON だが文字列の理由を持たない、の 3 つは別々の文にする
 * (`res.statusText` に落とさない — **本番は reason phrase が空**なので区切り文字の
 * 後ろが空になる)。**理由の拾い順は `describeApiError` が正**で、ここは持たない。
 *
 * ## 同じ形の先行実装は畳んである (Refs #1008)
 *
 * `app/pages/y-time-export.vue` に `describeApiFailure(res)` という**本文を読む部分が
 * 同型の先行実装** (Refs #890) と、その中の `hasStringReason` の写しがあった。
 * #996 の時点では「あちらは『次の一手』を持たないので出力が違う」ことを理由に据え置いて
 * いたが、**出力が違うのは寄せられない理由ではなく、寄せたときに `retry` を渡す先が
 * 3 か所あるというだけ**だった。#1008 で 3 か所とも実在するボタン表記を渡して撤去済み。
 * **同じ拾い順の実装を 2 つ持たない** (CLAUDE.md の重複防止)。
 *
 * @param res  非 2xx の `Response` (**本文はまだ読んでいないこと**)
 * @param retry 画面ごとの「やり直し方」。**句点を付けずに**渡す (ここで文に組む)。
 *              理由は共通でも、やり直し方は画面ごとに違う (`kyuyo-access.ts` と同じ)。
 */
export async function describeResponseFailure(res: Response, retry: string): Promise<string> {
  return `${await responseReason(res)} — ${nextStepForStatus(res.status, retry)}`
}

/** 本文から理由を作る。`describeApiError` に渡す前に「文字列の理由があるか」だけ見る。 */
async function responseReason(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  if (text === '') return `${res.status} (応答本文が空でした)`
  let data: unknown
  try {
    data = JSON.parse(text)
  }
  catch {
    return `${res.status} (応答が JSON ではありません: ${text.slice(0, 120)})`
  }
  return hasStringReason(data)
    ? describeApiError({ statusCode: res.status, data })
    : `${res.status} (本文に理由の文字列がありません: ${text.slice(0, 120)})`
}

/** `describeApiError` が理由として拾える文字列を本文が持っているか。 */
function hasStringReason(data: unknown): boolean {
  return pickBodyReason(data) !== null
}
