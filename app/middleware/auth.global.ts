import { authMiddleware } from '@ippoan/auth-client'
import { saveLoginReturnPath } from '~/utils/login-return-path'

// /dvr-viewer /dvr-map (DVR 動画・位置情報) は管理者専用ページ。管理画面 (auth-worker)
// ログインを必須にし、その上で theearth credential で DVR データにアクセスする二段構え
// (Refs #90)。publicPaths には入れない = 未ログインは login にリダイレクトされる。
const check = authMiddleware({ publicPaths: ['/login', '/auth/callback'] })

export default defineNuxtRouteMiddleware((to) => {
  const result = check(to)
  // authMiddleware が値を返すのは /login へ飛ばす時だけ。元のページを覚えておき、
  // /auth/callback で戻す (無いとどのページから入っても /operations に着く)。
  if (result !== undefined && import.meta.client) {
    saveLoginReturnPath(window.sessionStorage, to.fullPath)
  }
  return result
})
