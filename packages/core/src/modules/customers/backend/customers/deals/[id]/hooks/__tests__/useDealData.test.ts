/** @jest-environment jsdom */

import { act, renderHook } from '@testing-library/react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AUTH_IDENTITY_STORAGE_KEY, AUTH_IDENTITY_USER_STORAGE_KEY } from '@open-mercato/ui/backend/AuthSessionGuard'
import type { DealDetailPayload } from '../types'
import { useDealData } from '../useDealData'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))

const mockScope: { version: number; request: { organizationId: string | null; tenantId: string | null } | null } = {
  version: 1,
  request: { organizationId: 'org-1', tenantId: 'tenant-1' },
}
jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  getCurrentOrganizationScopeVersion: () => mockScope.version,
  readRequestOrganizationScope: () => mockScope.request,
}))

const readDeal = jest.mocked(readApiResultOrThrow)
const firstContact = '2026-03-16T12:00:00.000Z'
const latestContact = '2026-04-17T12:00:00.000Z'
const original: DealDetailPayload = {
  deal: {
    id: 'deal-1', title: 'Renewal', description: null, status: 'qualified',
    pipelineStage: null, pipelineId: null, pipelineStageId: null,
    valueAmount: null, valueCurrency: null, probability: null,
    expectedCloseAt: null, ownerUserId: null, source: null,
    closureOutcome: null, lossReasonId: null, lossNotes: null,
    organizationId: 'org-1', tenantId: 'tenant-1',
    createdAt: '2026-01-03T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z',
    lastContactedAt: firstContact,
  },
  people: [{ id: 'person-1', label: 'Ada', subtitle: null, kind: 'person' }],
  companies: [], linkedPersonIds: ['person-1'], linkedCompanyIds: [],
  counts: { people: 1, companies: 0 }, customFields: { tier: 'premium' },
  viewer: null, pipelineStages: [], pipelineName: 'Sales', stageTransitions: [], owner: null,
}

function response(lastContactedAt?: string | null): DealDetailPayload {
  const deal = { ...original.deal, title: 'Server title', updatedAt: latestContact, lastContactedAt }
  if (lastContactedAt === undefined) delete deal.lastContactedAt
  return { ...original, deal, customFields: {}, pipelineName: 'New pipeline' }
}

async function renderLoadedDeal() {
  readDeal.mockResolvedValueOnce(original)
  const { result } = renderHook(() => useDealData(original.deal.id))
  await act(async () => { await result.current.loadData() })
  readDeal.mockClear()
  return result
}

beforeEach(() => {
  jest.clearAllMocks()
  readDeal.mockReset()
  mockScope.version = 1
  mockScope.request = { organizationId: 'org-1', tenantId: 'tenant-1' }
  window.localStorage.clear()
  window.localStorage.setItem(AUTH_IDENTITY_STORAGE_KEY, '1000')
  window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-a')
})

describe('useDealData cached initial load', () => {
  it('shares one pending read between pages mounted under the same organization scope', async () => {
    const pending = Promise.withResolvers<DealDetailPayload>()
    readDeal.mockReturnValueOnce(pending.promise)
    const first = renderHook(() => useDealData(original.deal.id)).result
    const second = renderHook(() => useDealData(original.deal.id)).result
    await act(async () => {
      const loads = [first.current.loadData({ cache: true }), second.current.loadData({ cache: true })]
      pending.resolve(original)
      await Promise.all(loads)
    })
    expect(readDeal).toHaveBeenCalledTimes(1)
    expect(second.current.data).toBe(original)
  })

  it.each([
    ['a scope switch in this tab', () => { mockScope.version += 1; mockScope.request = { organizationId: 'org-2', tenantId: 'tenant-1' } }],
    ['a scope cookie written by another tab', () => { mockScope.request = { organizationId: 'org-2', tenantId: 'tenant-1' } }],
    ['a sign-in under the same organization scope', () => { window.localStorage.setItem(AUTH_IDENTITY_STORAGE_KEY, '2000') }],
    ['another account rendering the backend', () => { window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-b') }],
  ])('never hands a pending read to a page mounted after %s', async (_label, switchScope) => {
    const previousScope = Promise.withResolvers<DealDetailPayload>()
    const otherScopeDeal = response(latestContact)
    readDeal.mockReturnValueOnce(previousScope.promise).mockResolvedValueOnce(otherScopeDeal)
    const before = renderHook(() => useDealData(original.deal.id)).result
    const after = renderHook(() => useDealData(original.deal.id)).result
    await act(async () => {
      const previousLoad = before.current.loadData({ cache: true })
      switchScope()
      const currentLoad = after.current.loadData({ cache: true })
      expect(readDeal).toHaveBeenCalledTimes(2)
      previousScope.resolve(response(null))
      await Promise.all([previousLoad, currentLoad])
    })
    expect(after.current.data).toBe(otherScopeDeal)
    expect(before.current.data).toStrictEqual(response(null))
  })
})

describe('useDealData viewer identity', () => {
  afterEach(() => { jest.restoreAllMocks() })

  it('never shares a pending read before the backend has recorded its user', async () => {
    window.localStorage.removeItem(AUTH_IDENTITY_USER_STORAGE_KEY)
    readDeal.mockResolvedValueOnce(original).mockResolvedValueOnce(response(latestContact))
    const first = renderHook(() => useDealData(original.deal.id)).result
    const second = renderHook(() => useDealData(original.deal.id)).result
    await act(async () => {
      await Promise.all([first.current.loadData({ cache: true }), second.current.loadData({ cache: true })])
    })
    expect(readDeal).toHaveBeenCalledTimes(2)
    expect(second.current.data).toStrictEqual(response(latestContact))
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('never shares a pending read when identity storage cannot be read, and reports it once', async () => {
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage denied')
    })
    readDeal.mockResolvedValueOnce(original).mockResolvedValueOnce(response(latestContact))
    const first = renderHook(() => useDealData(original.deal.id)).result
    const second = renderHook(() => useDealData(original.deal.id)).result
    await act(async () => {
      await Promise.all([first.current.loadData({ cache: true }), second.current.loadData({ cache: true })])
    })
    expect(readDeal).toHaveBeenCalledTimes(2)
    expect(first.current.data).toBe(original)
    expect(second.current.data).toStrictEqual(response(latestContact))
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'customers', code: 'customers.deal_identity_marker_unavailable' },
    )
  })
})

describe('useDealData after the page switches to another deal', () => {
  const otherDeal: DealDetailPayload = {
    ...original,
    deal: { ...original.deal, id: 'deal-2', title: 'Expansion', lastContactedAt: null },
  }

  function renderSwitchingDeal() {
    return renderHook(({ dealId }) => useDealData(dealId), { initialProps: { dealId: original.deal.id } })
  }

  it.each(['first', 'later'])('ignores a %s full load of the previous deal that settles after the switch', async (phase) => {
    const hook = renderSwitchingDeal()
    if (phase === 'later') {
      readDeal.mockResolvedValueOnce(original)
      await act(async () => { await hook.result.current.loadData() })
    }
    const previousDeal = Promise.withResolvers<DealDetailPayload>()
    const currentDeal = Promise.withResolvers<DealDetailPayload>()
    readDeal.mockReturnValueOnce(previousDeal.promise).mockReturnValueOnce(currentDeal.promise)
    let previousLoad: Promise<void> = Promise.resolve()
    let currentLoad: Promise<void> = Promise.resolve()
    await act(async () => { previousLoad = hook.result.current.loadData() })
    hook.rerender({ dealId: otherDeal.deal.id })
    await act(async () => { currentLoad = hook.result.current.loadData() })
    await act(async () => {
      previousDeal.resolve(response(latestContact))
      await previousLoad
    })
    expect(hook.result.current.data).toStrictEqual(phase === 'later' ? original : null)
    expect(hook.result.current.isLoading).toBe(phase === 'first')
    await act(async () => {
      currentDeal.resolve(otherDeal)
      await currentLoad
    })
    expect(readDeal).toHaveBeenLastCalledWith('/api/customers/deals/deal-2?include=stages&view=lite', undefined, expect.anything())
    expect(hook.result.current.data).toBe(otherDeal)
    expect(hook.result.current.isLoading).toBe(false)
  })

  it('ignores a failure of the previous deal that settles after the current deal loaded', async () => {
    const hook = renderSwitchingDeal()
    const previousDeal = Promise.withResolvers<DealDetailPayload>()
    readDeal.mockReturnValueOnce(previousDeal.promise).mockResolvedValueOnce(otherDeal)
    let previousLoad: Promise<void> = Promise.resolve()
    await act(async () => { previousLoad = hook.result.current.loadData() })
    hook.rerender({ dealId: otherDeal.deal.id })
    await act(async () => { await hook.result.current.loadData() })
    await act(async () => {
      previousDeal.reject(Object.assign(new Error('missing'), { status: 404 }))
      await previousLoad
    })
    expect(hook.result.current.data).toBe(otherDeal)
    expect(hook.result.current.isNotFound).toBe(false)
    expect(hook.result.current.error).toBeNull()
  })

  it('keeps a newer value read for the current deal while its first full load was still pending', async () => {
    const hook = renderSwitchingDeal()
    readDeal.mockResolvedValueOnce(original)
    await act(async () => { await hook.result.current.loadData() })
    hook.rerender({ dealId: otherDeal.deal.id })
    const currentDeal = Promise.withResolvers<DealDetailPayload>()
    readDeal.mockReturnValueOnce(currentDeal.promise)
      .mockResolvedValueOnce({ ...otherDeal, deal: { ...otherDeal.deal, lastContactedAt: latestContact } })
    let currentLoad: Promise<void> = Promise.resolve()
    await act(async () => { currentLoad = hook.result.current.loadData() })
    await act(async () => { await hook.result.current.refreshLastContactedAt() })
    await act(async () => {
      currentDeal.resolve(otherDeal)
      await currentLoad
    })
    expect(hook.result.current.data?.deal.id).toBe('deal-2')
    expect(hook.result.current.data?.deal.lastContactedAt).toBe(latestContact)
  })

  it.each(['full load', 'targeted read'])('ignores a %s started for the previous deal after the switch', async (kind) => {
    const hook = renderSwitchingDeal()
    readDeal.mockResolvedValueOnce(original)
    await act(async () => { await hook.result.current.loadData() })
    const { loadData: previousLoad, refreshLastContactedAt: previousRefresh } = hook.result.current
    hook.rerender({ dealId: otherDeal.deal.id })
    readDeal.mockResolvedValueOnce(otherDeal)
    await act(async () => { await hook.result.current.loadData() })
    readDeal.mockClear()
    readDeal.mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }))
    await act(async () => { await (kind === 'full load' ? previousLoad() : previousRefresh()) })
    expect(readDeal).not.toHaveBeenCalled()
    expect(hook.result.current.data).toBe(otherDeal)
    expect(hook.result.current.isNotFound).toBe(false)
    expect(hook.result.current.lastContactedUnavailable).toBe(false)
    expect(flash).not.toHaveBeenCalled()
  })
})

describe('useDealData targeted read around the first load', () => {
  function withValue(value: string | null | undefined): DealDetailPayload {
    const deal = { ...original.deal, lastContactedAt: value }
    if (value === undefined) delete deal.lastContactedAt
    return { ...original, deal }
  }

  it.each([latestContact, null, undefined])('keeps %s from a targeted read that finishes before the initial load', async (value) => {
    const initial = Promise.withResolvers<DealDetailPayload>()
    readDeal.mockReturnValueOnce(initial.promise).mockResolvedValueOnce(response(value))
    const { result } = renderHook(() => useDealData(original.deal.id))
    await act(async () => {
      const load = result.current.loadData({ cache: true })
      await result.current.refreshLastContactedAt()
      initial.resolve(original)
      await load
    })
    expect(readDeal).toHaveBeenCalledTimes(2)
    expect(result.current.data).toStrictEqual(withValue(value))
  })

  it.each([latestContact, null, undefined])('applies %s from a targeted read that finishes after the initial load', async (value) => {
    const initial = Promise.withResolvers<DealDetailPayload>()
    const targeted = Promise.withResolvers<DealDetailPayload>()
    readDeal.mockReturnValueOnce(initial.promise).mockReturnValueOnce(targeted.promise)
    const { result } = renderHook(() => useDealData(original.deal.id))
    await act(async () => {
      const load = result.current.loadData({ cache: true })
      const refresh = result.current.refreshLastContactedAt()
      initial.resolve(original)
      await load
      targeted.resolve(response(value))
      await refresh
    })
    expect(result.current.data).toStrictEqual(withValue(value))
  })
})

describe('useDealData last contacted refresh', () => {
  it.each([latestContact, null])('merges just %s into the latest local draft and retains its lock version', async (value) => {
    const result = await renderLoadedDeal()
    const draft = { ...original, deal: { ...original.deal, title: 'Unsaved title' } }
    readDeal.mockResolvedValueOnce(response(value))
    await act(async () => {
      const refresh = result.current.refreshLastContactedAt()
      result.current.setData(draft)
      await refresh
    })
    expect(readDeal).toHaveBeenCalledTimes(1)
    expect(readDeal).toHaveBeenCalledWith(
      '/api/customers/deals/deal-1?include=stages&view=lite', undefined, expect.anything(),
    )
    expect(result.current.data).toStrictEqual({ ...draft, deal: { ...draft.deal, lastContactedAt: value } })
    expect(result.current.data?.customFields).toBe(draft.customFields)
    expect(draft.deal.lastContactedAt).toBe(firstContact)
  })

  it('removes the key when the targeted response omits it', async () => {
    const result = await renderLoadedDeal()
    readDeal.mockResolvedValueOnce(response())
    await act(async () => { await result.current.refreshLastContactedAt() })
    expect(result.current.data?.deal).not.toHaveProperty('lastContactedAt')
    expect(original.deal.lastContactedAt).toBe(firstContact)
    expect(result.current.data?.deal.updatedAt).toBe(original.deal.updatedAt)
  })

  it.each([
    ['targeted', 'targeted'],
    ['targeted', 'full'],
    ['full', 'targeted'],
    ['full', 'full'],
  ])('never lets a stale %s response regress the value after a newer %s read', async (olderKind, newerKind) => {
    const result = await renderLoadedDeal()
    const older = Promise.withResolvers<DealDetailPayload>()
    const newer = response(newerKind === 'full' ? undefined : latestContact)
    readDeal.mockReturnValueOnce(older.promise).mockResolvedValueOnce(newer)
    await act(async () => {
      const pending = olderKind === 'full'
        ? result.current.loadData({ cache: true })
        : result.current.refreshLastContactedAt()
      const current = newerKind === 'full' ? result.current.loadData() : result.current.refreshLastContactedAt()
      expect(readDeal).toHaveBeenCalledTimes(2)
      await current
      older.resolve(response(null))
      await pending
    })
    const staleFull = response(null)
    const expected = newerKind === 'full'
      ? newer
      : olderKind === 'full'
        ? { ...staleFull, deal: { ...staleFull.deal, lastContactedAt: latestContact } }
        : { ...original, deal: { ...original.deal, lastContactedAt: latestContact } }
    expect(result.current.data).toStrictEqual(expected)
    expect(result.current.isLoading).toBe(false)
  })

  it.each(['targeted', 'full'])('keeps the newer value when a stale %s read fails after a newer success', async (kind) => {
    const result = await renderLoadedDeal()
    const older = Promise.withResolvers<DealDetailPayload>()
    readDeal.mockReturnValueOnce(older.promise).mockResolvedValueOnce(response(latestContact))
    await act(async () => {
      const pending = kind === 'full' ? result.current.loadData() : result.current.refreshLastContactedAt()
      await result.current.refreshLastContactedAt()
      older.reject(Object.assign(new Error('missing'), { status: 404 }))
      await pending
    })
    expect(result.current.data?.deal.lastContactedAt).toBe(latestContact)
    expect(result.current.lastContactedUnavailable).toBe(false)
    expect(result.current.isNotFound).toBe(kind === 'full')
    expect(result.current.error).toBeNull()
    expect(flash).not.toHaveBeenCalled()
  })

  it('keeps the loaded deal and surfaces the load error when a full reload fails', async () => {
    const result = await renderLoadedDeal()
    readDeal.mockRejectedValueOnce(new Error('Failed to load deal.'))
    await act(async () => { await result.current.loadData() })
    expect(result.current.data).toBe(original)
    expect(result.current.error).toBe('Failed to load deal.')
    expect(result.current.lastContactedUnavailable).toBe(false)
    expect(flash).not.toHaveBeenCalled()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it.each(['targeted', 'full'])('reports a failed targeted refresh once without a write and clears it on a successful %s read', async (kind) => {
    const result = await renderLoadedDeal()
    readDeal.mockRejectedValueOnce(new Error('private response details'))
    await act(async () => { await result.current.refreshLastContactedAt() })
    expect(result.current.lastContactedUnavailable).toBe(true)
    expect(result.current.data).toBe(original)
    expect(result.current.error).toBeNull()
    expect(flash).toHaveBeenCalledTimes(1)
    expect(flash).toHaveBeenCalledWith('Could not refresh the last contacted date', 'error')
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.not.stringContaining('private response details') }),
      { module: 'customers', code: 'customers.last_contacted_refresh_failed' },
    )
    expect(readDeal).toHaveBeenCalledTimes(1)
    readDeal.mockResolvedValueOnce(response(latestContact))
    await act(async () => {
      if (kind === 'full') await result.current.loadData()
      else await result.current.refreshLastContactedAt()
    })
    expect(readDeal).toHaveBeenCalledTimes(2)
    expect(result.current.lastContactedUnavailable).toBe(false)
    expect(result.current.data?.deal.lastContactedAt).toBe(latestContact)
  })
})
