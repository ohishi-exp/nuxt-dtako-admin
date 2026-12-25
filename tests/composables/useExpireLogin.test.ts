/** API の 401 で /login へ送るとき、元のページを覚えること (覚えないとログイン後に /operations へ着く)。 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'

const m = vi.hoisted(() => ({
  clearAuth: vi.fn(),
  navigateTo: vi.fn(),
  currentRoute: { value: { fullPath: '' } },
}))

vi.mock('@ippoan/auth-client', () => ({ useAuth: () => ({ clearAuth: m.clearAuth }) }))
mockNuxtImport('navigateTo', () => m.navigateTo)
mockNuxtImport('useRouter', () => () => ({ currentRoute: m.currentRoute }))

import { useExpireLogin } from '~/composables/useExpireLogin'
import { takeLoginReturnPath } from '~/utils/login-return-path'

describe('useExpireLogin', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.sessionStorage.clear()
  })

  it('いまのページを覚えてから認証状態を捨て、/login へ送る', () => {
    m.currentRoute.value = { fullPath: '/fuel/intank?x=1' }
    useExpireLogin()()
    expect(m.clearAuth).toHaveBeenCalledOnce()
    expect(m.navigateTo).toHaveBeenCalledWith('/login')
    expect(takeLoginReturnPath(window.sessionStorage, '/operations')).toBe('/fuel/intank?x=1')
  })

  it('並行した 401 が /login へ移った後に届いても、覚えたページを上書きしない', () => {
    m.currentRoute.value = { fullPath: '/fuel/intank' }
    const expire = useExpireLogin()
    expire()
    m.currentRoute.value = { fullPath: '/login' }
    expire()
    expect(takeLoginReturnPath(window.sessionStorage, '/operations')).toBe('/fuel/intank')
  })
})
