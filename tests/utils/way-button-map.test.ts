import { describe, it, expect } from 'vitest'
import { roadLine, trackPaths } from '~/utils/way-button-map'

describe('trackPaths', () => {
  it('150 秒より空いた所で線を分ける', () => {
    expect(trackPaths([[0, 34, 131, 0], [150, 34, 131.1, 70], [301, 34, 131.2, 70]])).toEqual([
      [{ lat: 34, lng: 131 }, { lat: 34, lng: 131.1 }],
      [{ lat: 34, lng: 131.2 }],
    ])
    expect(trackPaths([])).toEqual([])
  })
})

it('roadLine は差分を足して緯度経度に戻す', () => {
  expect(roadLine([13100000, 3400000, 1000, 0, 0, -500])).toEqual([{ lat: 34, lng: 131 }, { lat: 34, lng: 131.01 }, { lat: 33.995, lng: 131.01 }])
})
