import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import '../accounts/route'
import '../account-types/route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({})),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const selectedOrganizationId = '22222222-2222-4222-8222-222222222222'
const ctx: CrudCtx = {
  container: {} as CrudCtx['container'],
  auth: { sub: 'user', tenantId, orgId: '33333333-3333-4333-8333-333333333333', roles: [] },
  selectedOrganizationId,
  organizationScope: null,
  organizationIds: [selectedOrganizationId],
}

it.each(['ledger.createLedgerAccount', 'ledger.createLedgerAccountType'])(
  '%s maps a create request with omitted scope to the authenticated tenant and selected organization',
  async (commandId) => {
    const action = jest.mocked(makeCrudRoute).mock.calls
      .map(([config]) => config.actions?.create)
      .find((create) => create?.commandId === commandId)
    const parsed = { number: '456' }
    expect(await action?.mapInput?.({ ctx, parsed, raw: parsed })).toEqual({
      ...parsed, tenantId, organizationId: selectedOrganizationId,
    })
  },
)
