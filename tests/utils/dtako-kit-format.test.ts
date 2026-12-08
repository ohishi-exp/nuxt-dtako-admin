import { describe, it, expect } from 'vitest'
import { formatJstClock, formatMinutes } from '@ohishi-exp/dtako-kit'

describe('formatMinutes', () => {
  it('null / undefined は "-"', () => {
    expect(formatMinutes(null)).toBe('-')
    expect(formatMinutes(undefined as unknown as null)).toBe('-')
  })
  it('分を H:MM にする (分は 2 桁に詰める)', () => {
    expect(formatMinutes(0)).toBe('0:00')
    expect(formatMinutes(65)).toBe('1:05')
    expect(formatMinutes(1439)).toBe('23:59')
    expect(formatMinutes(1500)).toBe('25:00')
  })
})

describe('formatJstClock', () => {
  it('UTC の ISO を JST の HH:MM にする (実行環境の TZ に依らない)', () => {
    expect(formatJstClock('2026-12-07T22:05:00Z')).toBe('07:05')
    expect(formatJstClock('2026-12-08T14:59:00Z')).toBe('23:59')
  })
  it('オフセット付きの ISO もそのまま JST で出す', () => {
    expect(formatJstClock('2026-12-08T08:30:00+09:00')).toBe('08:30')
  })
})
