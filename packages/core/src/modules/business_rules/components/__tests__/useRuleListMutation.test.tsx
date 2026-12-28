/** @jest-environment jsdom */

import * as React from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import en from '../../i18n/en.json'
import pl from '../../i18n/pl.json'
import { useRuleListMutation } from '../useRuleListMutation'

// Keep apiCallOrThrow, the mutation guard and conflict handling real.
jest.mock('@open-mercato/ui/backend/utils/api', () => ({ apiFetch: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: async () => ({ ok: true }) }),
}))

const record = { id: 'item-1', updatedAt: '2026-10-12T12:00:00.000Z' }

async function toggle(kind: 'rules' | 'sets', status: number, body: object, locale: 'en' | 'pl' = 'en') {
  const client = new QueryClient()
  const invalidate = jest.spyOn(client, 'invalidateQueries')
  const { result } = renderHook(() => useRuleListMutation(kind, getCurrentOrganizationScopeVersion(), true), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <I18nProvider locale={locale} dict={locale === 'en' ? en : pl}>{children}</I18nProvider>
      </QueryClientProvider>
    ),
  })
  if (body instanceof Error) jest.mocked(apiFetch).mockRejectedValueOnce(body)
  else jest.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))
  await act(async () => result.current(record, { action: 'setEnabled', enabled: true }))
  expect(apiFetch).toHaveBeenCalledWith('/api/business_rules/' + kind, expect.objectContaining({
    method: 'PUT',
    body: JSON.stringify({ id: record.id, enabled: true }),
    headers: expect.objectContaining({ [OPTIMISTIC_LOCK_HEADER_NAME]: record.updatedAt }),
  }))
  return invalidate
}

afterEach(() => {
  dismissRecordConflict()
  jest.clearAllMocks()
})

it.each(['en', 'pl'] as const)('shows the localized API key grant refusal when enabling a rule (%s)', async (locale) => {
  const dict = locale === 'en' ? en : pl
  const reason = dict['business_rules.errors.openMercatoCall.apiKeyRolesNotGrantable'].replace('{{index}}', '1')
  const error = dict['business_rules.errors.validationFailedWithDetails'].replace('{{details}}', reason)
  const invalidate = await toggle('rules', 400, { error }, locale)
  expect(flash).toHaveBeenCalledWith(error, 'error')
  expect(invalidate).not.toHaveBeenCalled()
})

it('preserves a localized set validation error without refreshing the list', async () => {
  const reason = en['business_rules.sets.form.validation.setNameRequired']
  const error = en['business_rules.errors.validationFailedWithDetails'].replace('{{details}}', reason)
  const invalidate = await toggle('sets', 400, { error })
  expect(flash).toHaveBeenCalledWith(error, 'error')
  expect(invalidate).not.toHaveBeenCalled()
})

describe.each(['rules', 'sets'] as const)('%s list', (kind) => {
  const updated = kind === 'rules' ? en['business_rules.messages.updated'] : en['business_rules.sets.messages.updated']
  const updateFailed = kind === 'rules' ? en['business_rules.messages.updateFailed'] : en['business_rules.sets.messages.updateFailed']

  it('updates and refreshes the list on success', async () => {
    const invalidate = await toggle(kind, 200, { ok: true })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['business-rules'] })
    expect(flash).toHaveBeenCalledWith(updated, 'success')
  })

  it.each([
    { reason: 'transport exception', status: 0, body: new Error('network detail') },
    { reason: 'exception message', status: 400, body: { message: 'internal detail' } },
    { reason: 'blank validation error', status: 400, body: { error: ' ' } },
    { reason: 'server error', status: 500, body: { error: 'internal detail' } },
  ])('uses the localized fallback for a $reason', async ({ status, body }) => {
    await toggle(kind, status, body)
    expect(flash).toHaveBeenCalledTimes(1)
    expect(flash).toHaveBeenCalledWith(updateFailed, 'error')
  })

  it('keeps stale updates on the conflict banner with a working refresh', async () => {
    const currentUpdatedAt = '2026-10-12T12:01:00.000Z'
    const invalidate = await toggle(kind, 409, {
      code: OPTIMISTIC_LOCK_CONFLICT_CODE, expectedUpdatedAt: record.updatedAt, currentUpdatedAt,
    })
    const conflict = getRecordConflictForTest()
    expect(conflict?.currentUpdatedAt).toBe(currentUpdatedAt)
    expect(flash).not.toHaveBeenCalled()
    expect(invalidate).not.toHaveBeenCalled()
    conflict?.onRefresh?.()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['business-rules'] })
  })
})
