/**
 * 未ログインで開いたページへ、ログイン後に戻すための保存/取り出し。
 *
 * auth.global middleware が `/login` へ飛ばす時点で元の `fullPath` を sessionStorage に置き、
 * `/auth/callback` で取り出して遷移先にする。auth-worker (別オリジン) を往復しても
 * 同じタブの sessionStorage は残る。`@ippoan/auth-client` の `authMiddleware` /
 * `AuthCallback` は元のパスを持ち回らず、callback が固定の `/operations` へ飛ばしていた。
 * (alc-app の `oauth_redirect` と同じ流儀)
 */

export const LOGIN_RETURN_PATH_KEY = 'dtako_login_return_path'

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** 同一オリジンのパスだけ通す (`//evil` や `/\evil` のような外部遷移・ログイン経路自身は捨てる)。 */
export function isSafeReturnPath(path: string | null | undefined): path is string {
  if (!path || !path.startsWith('/')) return false
  if (path.startsWith('//') || path.startsWith('/\\')) return false
  if (path.startsWith('/login') || path.startsWith('/auth/callback')) return false
  return true
}

export function saveLoginReturnPath(storage: KV | undefined, fullPath: string): void {
  if (!storage || !isSafeReturnPath(fullPath)) return
  try {
    storage.setItem(LOGIN_RETURN_PATH_KEY, fullPath)
  } catch {
    // private mode 等で書けなくても、ログイン自体は止めない (戻り先が既定になるだけ)
  }
}

/** 1 回だけ取り出す (読んだら消す)。無い/不正なら fallback。 */
export function takeLoginReturnPath(storage: KV | undefined, fallback: string): string {
  if (!storage) return fallback
  try {
    const saved = storage.getItem(LOGIN_RETURN_PATH_KEY)
    storage.removeItem(LOGIN_RETURN_PATH_KEY)
    return isSafeReturnPath(saved) ? saved : fallback
  } catch {
    return fallback
  }
}
