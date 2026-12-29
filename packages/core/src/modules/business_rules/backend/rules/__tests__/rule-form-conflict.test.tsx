/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import { mapCrudServerErrorToFormErrors } from '@open-mercato/ui/backend/utils/serverErrors'
import CreateBusinessRulePage from '../create/page'
import EditBusinessRulePage from '../[id]/page'

const mockPush = jest.fn()
const mockRefresh = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
  usePathname: () => '/backend/rules/rule-1',
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
  useOrganizationScopeDetail: () => ({
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
    organizationId: '223e4567-e89b-12d3-a456-426614174000',
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/recordContext', () => ({
  buildRecordInjectionContext: jest.fn(() => null),
  useSetCurrentRecordInjectionContext: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/api', () => ({
  apiFetch: jest.fn(),
  withScopedApiHeaders: jest.fn((_headers: Record<string, string>, run: () => Promise<unknown>) => run()),
}))

let lastCaughtError: unknown = null

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({ initialValues, onSubmit, submitLabel }: {
    initialValues: Record<string, unknown>
    onSubmit: (values: Record<string, unknown>) => Promise<void>
    submitLabel: string
  }) => (
    <button
      type="button"
      onClick={() => {
        lastCaughtError = null
        void Promise.resolve(
          onSubmit({
            ...initialValues,
            ruleId: 'QA_DUP_1',
            ruleName: 'Duplicate rule',
            ruleType: 'ACTION',
            entityType: 'QaDup',
            eventType: 'updated',
            conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
            successActions: [{ type: 'LOG', config: { level: 'info', message: 'x' } }],
            failureActions: null,
            enabled: true,
            priority: 100,
            version: 1,
          }),
        ).catch((err: unknown) => {
          lastCaughtError = err
        })
      }}
    >
      {submitLabel}
    </button>
  ),
}))

const apiFetchMock = apiFetch as jest.Mock

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

beforeEach(() => {
  apiFetchMock.mockReset()
  mockPush.mockReset()
  mockRefresh.mockReset()
  lastCaughtError = null
})

describe('Business rule create & edit form duplicate Rule ID error mapping', () => {
  it('preserves fieldErrors.ruleId on CreateBusinessRulePage 409 responses', async () => {
    const conflictMessage = 'A rule with Rule ID "QA_DUP_1" already exists for this tenant. Choose a different Rule ID.'
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse({ error: conflictMessage, fieldErrors: { ruleId: conflictMessage } }, 409),
    )

    renderWithProviders(<CreateBusinessRulePage />)
    fireEvent.click(screen.getByRole('button', { name: 'business_rules.rules.form.create' }))

    await waitFor(() => expect(lastCaughtError).not.toBeNull())
    expect((lastCaughtError as { status?: number }).status).toBe(409)
    expect(mapCrudServerErrorToFormErrors(lastCaughtError)).toEqual({
      message: conflictMessage,
      fieldErrors: { ruleId: conflictMessage },
    })
  })

  it('falls back cleanly when CreateBusinessRulePage receives a non-JSON error body', async () => {
    apiFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: async () => 'Internal Server Error',
    } as unknown as Response)

    renderWithProviders(<CreateBusinessRulePage />)
    fireEvent.click(screen.getByRole('button', { name: 'business_rules.rules.form.create' }))

    await waitFor(() => expect(lastCaughtError).not.toBeNull())
    expect((lastCaughtError as Error).message).toBe('business_rules.errors.createFailed')
    expect((lastCaughtError as { status?: number }).status).toBe(500)
  })

  it('preserves fieldErrors.ruleId on EditBusinessRulePage 409 responses', async () => {
    const deletedMessage = 'Rule ID "QA_DUP_1" was used by a deleted rule and remains reserved for this tenant. Choose a different Rule ID.'
    apiFetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        return jsonResponse({
          id: 'rule-1',
          ruleId: 'QA_ORIG_1',
          ruleName: 'Original rule',
          ruleType: 'ACTION',
          entityType: 'QaDup',
          eventType: 'updated',
          enabled: true,
          priority: 100,
          version: 1,
          tenantId: '123e4567-e89b-12d3-a456-426614174000',
          organizationId: '223e4567-e89b-12d3-a456-426614174000',
          updatedAt: '2026-10-15T00:00:00.000Z',
        })
      }
      return jsonResponse({ error: deletedMessage, fieldErrors: { ruleId: deletedMessage } }, 409)
    })

    renderWithProviders(<EditBusinessRulePage params={{ id: 'rule-1' }} />)
    const submitButton = await screen.findByRole('button', { name: 'business_rules.rules.form.update' })
    fireEvent.click(submitButton)

    await waitFor(() => expect(lastCaughtError).not.toBeNull())
    expect((lastCaughtError as { status?: number }).status).toBe(409)
    expect(mapCrudServerErrorToFormErrors(lastCaughtError)).toEqual({
      message: deletedMessage,
      fieldErrors: { ruleId: deletedMessage },
    })
  })

  it.each(['en', 'pl', 'de', 'es', 'ko'] as const)(
    'defines distinct localized duplicateRuleId and duplicateDeletedRuleId messages for %s',
    (locale) => {
      const dict = require(`../../../i18n/${locale}.json`) as Record<string, string>
      const activeMsg = dict['business_rules.errors.duplicateRuleId']
      const deletedMsg = dict['business_rules.errors.duplicateDeletedRuleId']
      expect(typeof activeMsg).toBe('string')
      expect(typeof deletedMsg).toBe('string')
      expect(activeMsg).toContain('{{ruleId}}')
      expect(deletedMsg).toContain('{{ruleId}}')
      expect(deletedMsg).not.toBe(activeMsg)
    },
  )
})
