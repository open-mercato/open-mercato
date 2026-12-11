/**
 * @jest-environment jsdom
 */
import { resolveCredentialsReadState } from '../CredentialsReadStateBanner'

describe('resolveCredentialsReadState', () => {
  it('treats only a 503 as a key outage', () => {
    expect(resolveCredentialsReadState({ ok: false, status: 503 })).toBe('unavailable')
    expect(resolveCredentialsReadState({ ok: false, status: 403 })).toBeNull()
  })

  it('passes the unreadable reason through', () => {
    expect(resolveCredentialsReadState({ ok: true, status: 200, result: { storedCredentialsUnreadable: false } })).toBeNull()
    expect(resolveCredentialsReadState({
      ok: true,
      status: 200,
      result: { storedCredentialsUnreadable: true, storedCredentialsUnreadableReason: 'sealed-while-disabled' },
    })).toBe('sealed-while-disabled')
  })
})
