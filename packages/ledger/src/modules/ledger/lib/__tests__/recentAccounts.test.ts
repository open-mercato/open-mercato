/**
 * @jest-environment jsdom
 */
import { AUTH_IDENTITY_USER_STORAGE_KEY } from '@open-mercato/ui/backend/AuthSessionGuard'
import {
  RECENT_ACCOUNTS_LIMIT,
  readRecentAccountIds,
  recentAccountsKey,
  rememberRecentAccounts,
  withRecentAccountsFirst,
} from '../recentAccounts'

const ORG = 'org-a'

function signIn(userId: string) {
  window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, userId)
}

beforeEach(() => {
  jest.restoreAllMocks()
  window.localStorage.clear()
})

describe('recentAccountsKey', () => {
  it('keys the list by organization and the signed-in user from the AuthSessionGuard marker', () => {
    signIn('user-1')
    expect(recentAccountsKey(ORG)).toBe('om.ledger.recentAccounts.org-a.user-1')
  })

  it('follows a change of the marker on the next call', () => {
    signIn('user-1')
    expect(recentAccountsKey(ORG)).toBe('om.ledger.recentAccounts.org-a.user-1')
    signIn('user-2')
    expect(recentAccountsKey(ORG)).toBe('om.ledger.recentAccounts.org-a.user-2')
  })

  it('has no key without a marker', () => {
    expect(recentAccountsKey(ORG)).toBeNull()
  })
})

describe('reading and remembering recent accounts', () => {
  it('puts the accounts of the latest entry first, without duplicates', () => {
    signIn('user-1')
    rememberRecentAccounts(ORG, ['acc-1', 'acc-2'])
    rememberRecentAccounts(ORG, ['acc-3', 'acc-1', 'acc-3'])
    expect(readRecentAccountIds(ORG)).toEqual(['acc-3', 'acc-1', 'acc-2'])
  })

  it('keeps at most eight accounts', () => {
    signIn('user-1')
    rememberRecentAccounts(ORG, Array.from({ length: 12 }, (_, index) => `acc-${index}`))
    expect(readRecentAccountIds(ORG)).toHaveLength(RECENT_ACCOUNTS_LIMIT)
    expect(readRecentAccountIds(ORG)[0]).toBe('acc-0')
  })

  it('keeps separate lists per user and per organization', () => {
    signIn('user-1')
    rememberRecentAccounts(ORG, ['acc-1'])
    rememberRecentAccounts('org-b', ['acc-9'])
    signIn('user-2')
    expect(readRecentAccountIds(ORG)).toEqual([])
    rememberRecentAccounts(ORG, ['acc-2'])
    signIn('user-1')
    expect(readRecentAccountIds(ORG)).toEqual(['acc-1'])
    expect(readRecentAccountIds('org-b')).toEqual(['acc-9'])
  })

  it('neither reads nor writes without a marker', () => {
    const setItem = jest.spyOn(Storage.prototype, 'setItem')
    rememberRecentAccounts(ORG, ['acc-1'])
    expect(setItem).not.toHaveBeenCalled()
    expect(readRecentAccountIds(ORG)).toEqual([])
  })

  it('ignores a stored value that is not a list of ids', () => {
    signIn('user-1')
    window.localStorage.setItem('om.ledger.recentAccounts.org-a.user-1', '{broken')
    expect(readRecentAccountIds(ORG)).toEqual([])
    window.localStorage.setItem('om.ledger.recentAccounts.org-a.user-1', JSON.stringify([1, ' acc-1 ', null, '']))
    expect(readRecentAccountIds(ORG)).toEqual(['acc-1'])
  })

  it('stays silent when local storage throws', () => {
    signIn('user-1')
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    expect(() => rememberRecentAccounts(ORG, ['acc-1'])).not.toThrow()
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    expect(recentAccountsKey(ORG)).toBeNull()
    expect(readRecentAccountIds(ORG)).toEqual([])
  })
})

describe('withRecentAccountsFirst', () => {
  const options = [
    { value: 'acc-1', label: '100 — Kasa' },
    { value: 'acc-2', label: '130 — Bank' },
    { value: 'acc-3', label: '700 — Sprzedaż' },
  ]

  it('moves the recent accounts to the top in their recent order', () => {
    expect(withRecentAccountsFirst(options, ['acc-3', 'acc-1']).map((option) => option.value)).toEqual(['acc-3', 'acc-1', 'acc-2'])
  })

  it('adds a recent account from the labels read for it and drops one the read did not return', () => {
    const ordered = withRecentAccountsFirst(options, ['acc-9', 'acc-gone', 'acc-2'], { 'acc-9': '201 — Rozrachunki' })
    expect(ordered).toEqual([
      { value: 'acc-9', label: '201 — Rozrachunki' },
      { value: 'acc-2', label: '130 — Bank' },
      { value: 'acc-1', label: '100 — Kasa' },
      { value: 'acc-3', label: '700 — Sprzedaż' },
    ])
  })
})
