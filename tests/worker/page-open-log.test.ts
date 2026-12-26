import { describe, it, expect } from 'vitest'
import { pageOpenLog } from '../../worker/page-open-log'

const NOW = 1_800_000_000
const jwt = (payload: object) => `h.${btoa(JSON.stringify(payload))}.s`
/** happy-dom の Request は cookie / sec-fetch-* を落とすので、読むところだけの形で渡す */
const req = (url: string, headers: Record<string, string> = {}, method = 'GET') =>
  ({ url, method, headers: new Map(Object.entries({ 'sec-fetch-dest': 'document', ...headers })) }) as unknown as Request
const log = (r: Request) => {
  const line = pageOpenLog(r, NOW)
  return line === null ? null : JSON.parse(line)
}
/** Map#get は無いと undefined。Headers と同じ null に揃える */
const nul = (v: unknown) => v ?? null

describe('pageOpenLog', () => {
  it('開いたパス・参照元・ログインの状態を残し、クエリ・メール・token は出さない', () => {
    const token = jwt({ sub: 'user-1', email: 'taro@example.test', exp: NOW + 60 })
    const r = req('https://dtako.example.test/fuel/intank?name=taro', {
      'referer': 'https://team.example.test/cdn-cgi/access/callback?code=secret',
      'sec-fetch-site': 'cross-site',
      'cookie': `a=b; logi_auth_token=${token}`,
    })
    expect(log(r)).toEqual({
      event: 'page_open',
      path: '/fuel/intank',
      referer: 'https://team.example.test/cdn-cgi/access/callback',
      site: 'cross-site',
      login: 'valid',
      user: 'user-1',
    })
    expect(pageOpenLog(r, NOW)).not.toMatch(/taro|secret|logi_auth_token/)
  })

  it('cookie が無い・期限切れを分ける', () => {
    const none = log(req('https://dtako.example.test/'))
    expect([none.login, none.user, nul(none.referer)]).toEqual(['none', null, null])
    const expired = log(req('https://dtako.example.test/', { cookie: `logi_auth_token=${jwt({ sub: 'u', exp: NOW - 1 })}`, referer: 'こわれた値' }))
    expect([expired.login, expired.user, expired.referer]).toEqual(['expired', null, null])
  })

  it('ページ遷移でないもの (API・画像・POST) は残さない', () => {
    expect(log(req('https://dtako.example.test/api/x', { 'sec-fetch-dest': 'empty' }))).toBeNull()
    expect(log(req('https://dtako.example.test/', {}, 'POST'))).toBeNull()
  })
})
