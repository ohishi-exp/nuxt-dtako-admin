/**
 * theearth セッションの**タブ間同期** (日報編集 ⇄ DVR 地図を別タブで開いたときの kick 合い)。
 *
 * worker の DO はアカウントごとにセッションレコードを 1 件しか持たず、ログインのたびに
 * token を作り直す。useState はタブごとなので、別タブのログインで手元の token が古くなる。
 * ここで固定したいこと:
 * - 別タブのログイン (localStorage の書き換え = `storage` イベント) で新しい token に乗り換える
 * - 401 を受けても、localStorage に別の token があればログイン欄を出さずに乗り換える
 *   (localStorage を消して別タブの有効な token を巻き添えにしない)
 * - 本当に失効したとき (localStorage も同じ token / 空) は従来どおりログイン欄を出す
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { ref, type Ref } from 'vue'
import { mockNuxtImport } from '@nuxt/test-utils/runtime'

import { useTheearthSession } from '~/composables/useTheearthSession'

// `storage` listener は最初の呼び出しの ref を掴むので、Map はテストごとに作り直さず値だけ戻す。
const nuxtState = new Map<string, Ref<unknown>>()
mockNuxtImport('useState', () => (key: string, init?: () => unknown) => {
  if (!nuxtState.has(key)) nuxtState.set(key, ref(init ? init() : null))
  return nuxtState.get(key)!
})

const STORAGE_KEY = 'theearth-session'
const A = { compId: '27324455', userName: '日報 太郎', token: 'token-A' }
const B = { compId: '27324455', userName: '日報 太郎', token: 'token-B' }

function otherTabWrites(value: string | null) {
  if (value === null) localStorage.removeItem(STORAGE_KEY)
  else localStorage.setItem(STORAGE_KEY, value)
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, newValue: value }))
}

beforeEach(() => {
  for (const r of nuxtState.values()) r.value = null
  localStorage.clear()
})

describe('別タブのログインに追従する (storage イベント)', () => {
  it('別タブがログインし直したら、このタブも新しい token に乗り換える', () => {
    const s = useTheearthSession('/dvr-api')
    s.persistSession(A)
    s.showLoginPanel.value = true
    s.loginError.value = '前の失効'

    otherTabWrites(JSON.stringify(B))

    expect(s.session.value).toEqual(B)
    expect(s.authHeaders().Authorization).toBe('Bearer token-B')
    expect(s.showLoginPanel.value).toBe(false)
    expect(s.loginError.value).toBeNull()
  })

  it('composable を何度呼んでも全員が同じ token を見る (listener は 1 本)', () => {
    const dvr = useTheearthSession('/dvr-api')
    const report = useTheearthSession('/daily-report-api')
    dvr.persistSession(A)

    otherTabWrites(JSON.stringify(B))

    expect(report.session.value).toEqual(B)
  })

  it('別タブのログアウト (null) は追わない — こちらの token は残す', () => {
    const s = useTheearthSession('/dvr-api')
    s.persistSession(A)

    otherTabWrites(null)

    expect(s.session.value).toEqual(A)
  })

  it('関係ない key・壊れた値・token の無い値は無視する', () => {
    const s = useTheearthSession('/dvr-api')
    s.persistSession(A)

    window.dispatchEvent(new StorageEvent('storage', { key: 'theearth-last-account', newValue: '{"compId":"1"}' }))
    otherTabWrites('{not json')
    otherTabWrites(JSON.stringify({ compId: '1', userName: 'x' }))
    otherTabWrites('null')

    expect(s.session.value).toEqual(A)
  })

  it('compId / userName が欠けた値は空文字で埋める', () => {
    const s = useTheearthSession('/dvr-api')
    otherTabWrites(JSON.stringify({ token: 'token-C' }))
    expect(s.session.value).toEqual({ compId: '', userName: '', token: 'token-C' })
  })
})

describe('401 のとき (expireSession)', () => {
  it('localStorage に別の token があれば、ログイン欄を出さずに乗り換える', () => {
    const s = useTheearthSession('/daily-report-api')
    s.persistSession(A)
    // 別タブのログインで localStorage だけ先に書き換わった (イベントがまだ届いていない競合)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(B))

    s.expireSession('セッションが無効か期限切れです。再ログインしてください')

    expect(s.session.value).toEqual(B)
    expect(s.showLoginPanel.value).toBe(false)
    expect(s.loginError.value).toBeNull()
    // 別タブの有効な token を消していない
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual(B)
  })

  it('localStorage も同じ token なら本当の失効 — 消してログイン欄を出す', () => {
    const s = useTheearthSession('/daily-report-api')
    s.persistSession(A)

    s.expireSession('theearth セッションが切れました。再ログインしてください')

    expect(s.session.value).toBeNull()
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(s.showLoginPanel.value).toBe(true)
    expect(s.loginError.value).toBe('theearth セッションが切れました。再ログインしてください')
  })

  it('localStorage が空なら従来どおり失効', () => {
    const s = useTheearthSession('/daily-report-api')
    s.session.value = A

    s.expireSession('失効')

    expect(s.session.value).toBeNull()
    expect(s.showLoginPanel.value).toBe(true)
  })

  it('localStorage が読めない (プライベートモード等) なら失効扱い', () => {
    const s = useTheearthSession('/daily-report-api')
    s.session.value = A
    const throwing = () => {
      throw new Error('SecurityError')
    }
    vi.stubGlobal('localStorage', { getItem: throwing, setItem: throwing, removeItem: throwing })
    try {
      s.expireSession('失効')
    }
    finally {
      vi.unstubAllGlobals()
    }

    expect(s.session.value).toBeNull()
    expect(s.showLoginPanel.value).toBe(true)
  })

  it('localStorage の値が壊れていれば失効扱い', () => {
    const s = useTheearthSession('/daily-report-api')
    s.session.value = A
    localStorage.setItem(STORAGE_KEY, '{broken')

    s.expireSession('失効')

    expect(s.session.value).toBeNull()
    expect(s.showLoginPanel.value).toBe(true)
  })
})
