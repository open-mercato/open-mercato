/** @jest-environment node */
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import pl from '../../i18n/pl.json'
import { resolveAssignableStaffContext } from '../assignableStaffContext'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectionRejected: true }),
}))

it.each([
  [null, 401, 'Brak autoryzacji'],
  ['tenant-a', 403, 'Brak dostępu'],
] as const)('uses the route translator when denying access for tenant %s', async (tenantId, status, error) => {
  const resolve = jest.fn()
  await expect(resolveAssignableStaffContext(
    new Request('http://localhost/api/staff/team-members/assignable'),
    { resolve } as unknown as CommandRuntimeContext['container'],
    { sub: 'operator', tenantId, orgId: null },
    createFallbackTranslator(pl),
  )).rejects.toMatchObject({ status, body: { error } })
  expect(resolve).not.toHaveBeenCalled()
  expect(resolveTranslations).not.toHaveBeenCalled()
})
