import { decodeJwtPayloadFromToken, findValidAuthCookieToken, readCookieValues } from '@ippoan/auth-client/server'

const AUTH_COOKIE_NAME = 'logi_auth_token'

/** 参照元は origin + path だけ (クエリには乗務員名などが入る)。 */
function refererPath(raw: string | null): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.origin + url.pathname
  }
  catch {
    return null
  }
}

/**
 * 画面を開いた (HTML のページ遷移) ときに Workers Logs へ残す 1 行。それ以外は null。
 *
 * 「ショートカットで開いたのに別の画面に着く」「ログインが 2 回要る」を、利用者に聞かずに追うため:
 * 最初に届いたパス・どこから来たか・そのときログイン cookie が有効だったか、が分かる。
 * auth-worker の `oidc_authorize` (Access ログインの戻り先) と時刻で突き合わせる。
 *
 * クエリ・メールアドレス・token は出さない。`user` は JWT の `sub` で、**署名は検証していない** (記録用)。
 */
export function pageOpenLog(request: Request, nowSec = Math.floor(Date.now() / 1000)): string | null {
  const h = request.headers
  if (request.method !== 'GET' || h.get('sec-fetch-dest') !== 'document') return null

  const cookie = h.get('cookie') ?? ''
  const token = findValidAuthCookieToken(cookie, AUTH_COOKIE_NAME, nowSec)
  const sub = token ? decodeJwtPayloadFromToken(token).sub : undefined
  return JSON.stringify({
    event: 'page_open',
    path: new URL(request.url).pathname,
    referer: refererPath(h.get('referer')),
    site: h.get('sec-fetch-site'),
    login: token ? 'valid' : readCookieValues(cookie, AUTH_COOKIE_NAME).length > 0 ? 'expired' : 'none',
    user: typeof sub === 'string' ? sub : null,
  })
}
