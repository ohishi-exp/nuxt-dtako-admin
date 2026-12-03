import { describe, it, expect, vi } from 'vitest'
import {
  LOGIN_RETURN_PATH_KEY,
  isSafeReturnPath,
  saveLoginReturnPath,
  takeLoginReturnPath,
} from '~/utils/login-return-path'

function memStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  }
}

const throwing = {
  getItem: () => { throw new Error('blocked') },
  setItem: () => { throw new Error('blocked') },
  removeItem: () => { throw new Error('blocked') },
}

describe('isSafeReturnPath', () => {
  it.each(['/fuel/intank', '/operations?month=2026-11', '/a#x'])('通す: %s', (p) => {
    expect(isSafeReturnPath(p)).toBe(true)
  })
  it.each([null, undefined, '', 'fuel', 'https://evil.example/', '//evil.example', '/\\evil', '/login', '/login?x', '/auth/callback'])(
    '捨てる: %s',
    (p) => {
      expect(isSafeReturnPath(p)).toBe(false)
    },
  )
})

describe('saveLoginReturnPath', () => {
  it('安全なパスを保存する', () => {
    const s = memStorage()
    saveLoginReturnPath(s, '/fuel/intank')
    expect(s.m.get(LOGIN_RETURN_PATH_KEY)).toBe('/fuel/intank')
  })
  it('不正なパスは保存しない', () => {
    const s = memStorage()
    saveLoginReturnPath(s, '//evil.example')
    expect(s.m.size).toBe(0)
  })
  it('storage 無し/書けない時は黙って何もしない', () => {
    expect(() => saveLoginReturnPath(undefined, '/x')).not.toThrow()
    expect(() => saveLoginReturnPath(throwing, '/x')).not.toThrow()
  })
})

describe('takeLoginReturnPath', () => {
  it('保存値を返し、消す (1 回きり)', () => {
    const s = memStorage({ [LOGIN_RETURN_PATH_KEY]: '/fuel/intank' })
    expect(takeLoginReturnPath(s, '/operations')).toBe('/fuel/intank')
    expect(s.m.size).toBe(0)
    expect(takeLoginReturnPath(s, '/operations')).toBe('/operations')
  })
  it('不正な保存値は fallback (消しはする)', () => {
    const s = memStorage({ [LOGIN_RETURN_PATH_KEY]: '//evil.example' })
    expect(takeLoginReturnPath(s, '/operations')).toBe('/operations')
    expect(s.m.size).toBe(0)
  })
  it('storage 無し/読めない時は fallback', () => {
    expect(takeLoginReturnPath(undefined, '/operations')).toBe('/operations')
    const spy = vi.fn()
    expect(takeLoginReturnPath({ ...throwing, removeItem: spy }, '/operations')).toBe('/operations')
  })
})
