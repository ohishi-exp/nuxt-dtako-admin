import { useAuth } from '@ippoan/auth-client'
import { saveLoginReturnPath } from '~/utils/login-return-path'

/**
 * API が 401 を返した (JWT は期限内でも auth-worker が拒否した) ときの共通処理:
 * いまのページを覚え、認証状態を捨てて /login へ送る。
 *
 * auth.global middleware が覚えるのは「開いた時点で未ログイン」の場合だけ。ここで覚えないと
 * ログイン後に元のページへ戻らず /operations に着く。401 が並行して複数届いても、
 * /login へ移った後の呼び出しは `saveLoginReturnPath` が捨てるので上書きされない。
 */
export function useExpireLogin() {
  const { clearAuth } = useAuth()
  const router = useRouter()

  return () => {
    saveLoginReturnPath(window.sessionStorage, router.currentRoute.value.fullPath)
    clearAuth()
    return navigateTo('/login')
  }
}
