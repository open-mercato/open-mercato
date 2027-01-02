import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import '../accounts/route'
import '../account-types/route'
import '../fiscal-periods/route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({})),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const selectedOrganizationId = '22222222-2222-4222-8222-222222222222'
const homeOrganizationId = '33333333-3333-4333-8333-333333333333'
const recordId = '44444444-4444-4444-8444-444444444444'

function buildCtx(overrides: Partial<CrudCtx> = {}): CrudCtx {
  return {
    container: {} as CrudCtx['container'],
    auth: { sub: 'user', tenantId, orgId: homeOrganizationId, roles: [] },
    selectedOrganizationId,
    organizationScope: {
      selectedId: selectedOrganizationId,
      tenantId,
      filterIds: [selectedOrganizationId],
      allowedIds: [selectedOrganizationId],
    },
    organizationIds: [selectedOrganizationId],
    request: new Request('http://localhost/api/ledger/accounts', { method: 'POST' }),
    ...overrides,
  }
}

function findAction(kind: 'create' | 'update' | 'delete', commandId: string) {
  return jest.mocked(makeCrudRoute).mock.calls
    .map(([config]) => config.actions?.[kind])
    .find((action) => action?.commandId === commandId)
}

it.each([
  'ledger.createLedgerAccount',
  'ledger.createLedgerAccountType',
  'ledger.createFiscalPeriod',
])(
  '%s maps a create request with omitted scope to the authenticated tenant and selected organization',
  async (commandId) => {
    const action = findAction('create', commandId)
    const parsed = { number: '456' }
    expect(await action?.mapInput?.({ ctx: buildCtx(), parsed, raw: parsed })).toEqual({
      ...parsed,
      tenantId,
      organizationId: selectedOrganizationId,
    })
  },
)

it.each([
  'ledger.createLedgerAccount',
  'ledger.createLedgerAccountType',
  'ledger.createFiscalPeriod',
])(
  '%s refuses missing selectedOrganizationId or __all__ with 400 organization_scope_required without falling back to auth.orgId',
  async (commandId) => {
    const action = findAction('create', commandId)
    const missingSelectedCtx = buildCtx({
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        tenantId,
        filterIds: [selectedOrganizationId],
        allowedIds: [selectedOrganizationId],
      },
      organizationIds: [selectedOrganizationId],
    })
    await expect(
      action?.mapInput?.({ ctx: missingSelectedCtx, parsed: { number: '456' }, raw: {} }),
    ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

    const allOrgsCtx = buildCtx({
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        tenantId,
        filterIds: null,
        allowedIds: null,
      },
      organizationIds: null,
      request: new Request('http://localhost/api/ledger/accounts', {
        method: 'POST',
        headers: { cookie: 'om_selected_org=__all__' },
      }),
    })
    await expect(
      action?.mapInput?.({ ctx: allOrgsCtx, parsed: { number: '456' }, raw: {} }),
    ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
  },
)

it.each([
  ['update', 'ledger.updateLedgerAccount'],
  ['update', 'ledger.updateLedgerAccountType'],
] as const)(
  '%s %s enforces authorized org scope and rejects cross-org body tampering',
  async (kind, commandId) => {
    const action = findAction(kind, commandId)
    expect(await action?.mapInput?.({ ctx: buildCtx(), parsed: { id: recordId }, raw: { id: recordId } })).toEqual({
      id: recordId,
      tenantId,
      organizationId: selectedOrganizationId,
    })

    await expect(
      action?.mapInput?.({
        ctx: buildCtx(),
        parsed: { id: recordId, organizationId: homeOrganizationId },
        raw: { id: recordId, organizationId: homeOrganizationId },
      }),
    ).rejects.toMatchObject({ status: 403 })
  },
)

it.each([
  'ledger.deleteLedgerAccount',
  'ledger.deleteLedgerAccountType',
])(
  '%s refuses delete when selectedOrganizationId is missing or __all__ instead of falling back to ctx.auth.orgId',
  async (commandId) => {
    const action = findAction('delete', commandId)
    const missingSelectedCtx = buildCtx({
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        tenantId,
        filterIds: [selectedOrganizationId],
        allowedIds: [selectedOrganizationId],
      },
      organizationIds: [selectedOrganizationId],
      request: new Request(`http://localhost/api/ledger/accounts?id=${recordId}`, { method: 'DELETE' }),
    })

    await expect(
      action?.mapInput?.({
        ctx: missingSelectedCtx,
        parsed: {},
        raw: { query: { id: recordId }, body: {} },
      }),
    ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

    const allOrgsCtx = buildCtx({
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        tenantId,
        filterIds: null,
        allowedIds: null,
      },
      organizationIds: null,
      request: new Request(`http://localhost/api/ledger/accounts?id=${recordId}`, {
        method: 'DELETE',
        headers: { cookie: 'om_selected_org=__all__' },
      }),
    })

    await expect(
      action?.mapInput?.({
        ctx: allOrgsCtx,
        parsed: {},
        raw: { query: { id: recordId }, body: {} },
      }),
    ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })

    const validCtx = buildCtx({
      request: new Request(`http://localhost/api/ledger/accounts?id=${recordId}`, { method: 'DELETE' }),
    })
    expect(
      await action?.mapInput?.({
        ctx: validCtx,
        parsed: {},
        raw: { query: { id: recordId }, body: {} },
      }),
    ).toEqual({
      id: recordId,
      organizationId: selectedOrganizationId,
      tenantId,
    })

    await expect(
      action?.mapInput?.({
        ctx: validCtx,
        parsed: {},
        raw: { query: { id: recordId }, body: { organizationId: homeOrganizationId } },
      }),
    ).rejects.toMatchObject({ status: 403 })

    // HPP regression: query organizationId matching selected org must not shadow a tampered body organizationId
    await expect(
      action?.mapInput?.({
        ctx: validCtx,
        parsed: {},
        raw: {
          query: { id: recordId, organizationId: selectedOrganizationId },
          body: { organizationId: homeOrganizationId },
        },
      }),
    ).rejects.toMatchObject({ status: 403 })
  },
)
