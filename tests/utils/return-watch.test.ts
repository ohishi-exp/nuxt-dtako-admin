import { describe, it, expect } from 'vitest'
import { filterVehicles, guessDepotKey, type ReturnWatchVehicle } from '~/utils/return-watch'

// 車両・乗務員は架空。
const v = (over: Partial<ReturnWatchVehicle>): ReturnWatchVehicle => ({
  vehicleCd: '3001',
  vehicleName: '北九州100き3001',
  driverCode: '9001',
  driverName: '架空　太郎',
  allState: '運転',
  dataDatetime: null,
  address: null,
  ...over,
})

describe('guessDepotKey', () => {
  it('ナンバーの地名から営業所の初期値を選ぶ', () => {
    expect(guessDepotKey('北九州100き3001')).toBe('kitakyushu')
    expect(guessDepotKey('堺100か3001')).toBe('osaka')
    expect(guessDepotKey('十勝800か1')).toBe('obihiro')
    expect(guessDepotKey('広島100い1')).toBe('hiroshima')
    expect(guessDepotKey('佐賀100か1')).toBe('saga')
    expect(guessDepotKey(' 長崎100か1')).toBe('honsha')
  })
  it('当たらなければ空', () => {
    expect(guessDepotKey('釧路800か1')).toBe('')
    expect(guessDepotKey(null)).toBe('')
  })
})

describe('filterVehicles', () => {
  const list = [
    v({}),
    v({ vehicleCd: '3002', driverCode: null }),
    v({ vehicleCd: '3003', driverCode: '9003', driverName: '架空　花子', vehicleName: null }),
  ]
  it('乗務員なし・監視中を除く', () => {
    expect(filterVehicles(list, '', new Set(['3003'])).map(x => x.vehicleCd)).toEqual(['3001'])
  })
  it('乗務員CD・氏名 (空白を無視)・ナンバーで絞る', () => {
    expect(filterVehicles(list, '9003', new Set()).map(x => x.vehicleCd)).toEqual(['3003'])
    expect(filterVehicles(list, '架空 花子', new Set()).map(x => x.vehicleCd)).toEqual(['3003'])
    expect(filterVehicles(list, '北九州', new Set()).map(x => x.vehicleCd)).toEqual(['3001'])
  })
})
