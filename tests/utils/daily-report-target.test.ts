import { describe, it, expect } from 'vitest'
import { parseTargetOpeNo, isTargetRow, pickTargetRow, createOnceGate } from '~/utils/daily-report-target'

describe('parseTargetOpeNo', () => {
  it('23 桁は先頭 22 桁にする', () => {
    expect(parseTargetOpeNo('26111307025200000035211')).toBe('2611130702520000003521')
  })
  it('22 桁はそのまま', () => {
    expect(parseTargetOpeNo('2611130702520000003521')).toBe('2611130702520000003521')
  })
  it('桁違い・数字以外・文字列以外は null', () => {
    expect(parseTargetOpeNo('261113070252000000352')).toBeNull()
    expect(parseTargetOpeNo('261113070252000000352111')).toBeNull()
    expect(parseTargetOpeNo('2611130702520000003521x')).toBeNull()
    expect(parseTargetOpeNo('')).toBeNull()
    expect(parseTargetOpeNo(undefined)).toBeNull()
    expect(parseTargetOpeNo(['26111307025200000035211'])).toBeNull()
  })
})

describe('isTargetRow', () => {
  it('先頭 22 桁が一致すれば true', () => {
    expect(isTargetRow('2611130702520000003521', '2611130702520000003521')).toBe(true)
  })
  it('一致しなければ false', () => {
    expect(isTargetRow('2611130702520000003522', '2611130702520000003521')).toBe(false)
  })
  it('target が null なら false', () => {
    expect(isTargetRow('2611130702520000003521', null)).toBe(false)
  })
})

describe('pickTargetRow', () => {
  const a = { operationNo: '2611130702520000003521' }
  const b = { operationNo: '2611130702520000003522' }
  it('1 件だけ当たればその行', () => {
    expect(pickTargetRow([a, b], '2611130702520000003521')).toBe(a)
  })
  it('0 件なら null', () => {
    expect(pickTargetRow([b], '2611130702520000003521')).toBeNull()
  })
  it('2 件以上なら null', () => {
    expect(pickTargetRow([a, { ...a }], '2611130702520000003521')).toBeNull()
  })
  it('target が null なら null', () => {
    expect(pickTargetRow([a], null)).toBeNull()
  })
})

describe('createOnceGate', () => {
  it('1 回目だけ true、以降は false', () => {
    const g = createOnceGate()
    expect(g.isTaken()).toBe(false)
    expect(g.take()).toBe(true)
    expect(g.isTaken()).toBe(true)
    expect(g.take()).toBe(false)
  })
  it('release すると (セッション切れで空振りした後) もう 1 回 take できる', () => {
    const g = createOnceGate()
    g.take()
    g.release()
    expect(g.isTaken()).toBe(false)
    expect(g.take()).toBe(true)
    expect(g.take()).toBe(false)
  })
})
