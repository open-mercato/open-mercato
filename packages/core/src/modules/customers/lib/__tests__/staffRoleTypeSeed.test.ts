import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ensureDictionaryEntry } from '../../commands/shared'
import { resolveDealTypeOrganizationChain } from '../dealTypes'
import { loadRoleTypeUsageMap } from '../roleTypeUsage'
import { seedStaffRoleTypes } from '../staffRoleTypeSeed'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../commands/shared', () => ({ ensureDictionaryEntry: jest.fn() }))
jest.mock('../dealTypes', () => ({ resolveDealTypeOrganizationChain: jest.fn() }))
jest.mock('../roleTypeUsage', () => ({
  ...jest.requireActual('../roleTypeUsage'),
  loadRoleTypeUsageMap: jest.fn(),
}))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const em = {} as EntityManager

function entry(value: string) {
  return { value, normalizedValue: value.toLowerCase(), label: `Label ${value}`, color: '#112233', icon: null }
}

async function seededValues(params: { staff: string[]; contact: string[]; usedByStaff: string[] }) {
  jest.mocked(findWithDecryption).mockImplementation(async (_em, _entity, where) =>
    ((where as { kind: string }).kind === 'customer_role_type' ? params.staff : params.contact).map(entry) as never)
  jest.mocked(loadRoleTypeUsageMap).mockResolvedValue(new Map(params.usedByStaff.map((value) => [
    `org::${value}`, { total: 1, ownerAssignments: 1, relationshipAssignments: 0 },
  ])))
  await seedStaffRoleTypes(em, scope)
  return jest.mocked(ensureDictionaryEntry).mock.calls.map(([, input]) => input.value)
}

describe('seedStaffRoleTypes', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(resolveDealTypeOrganizationChain).mockResolvedValue(['org', 'parent'])
  })

  it('adds the defaults and copies only the contact roles that staff already hold', async () => {
    expect(await seededValues({
      staff: [], contact: ['budget_holder', 'influencer'], usedByStaff: ['budget_holder'],
    })).toEqual(['budget_holder', 'sales_owner', 'service_owner', 'account_manager'])
    expect(ensureDictionaryEntry).toHaveBeenCalledWith(em, {
      ...scope, kind: 'customer_role_type', value: 'budget_holder', label: 'Label budget_holder', color: '#112233', icon: null,
    })
  })

  it('leaves configured staff role types alone, including inherited ones', async () => {
    expect(await seededValues({
      staff: ['Account_Manager'], contact: ['account_manager'], usedByStaff: ['account_manager'],
    })).toEqual([])
    expect(findWithDecryption).toHaveBeenCalledWith(
      em, expect.anything(), expect.objectContaining({ organizationId: { $in: ['org', 'parent'] } }), {}, scope,
    )
  })

  it('fails instead of recording completion when the organization is gone', async () => {
    jest.mocked(resolveDealTypeOrganizationChain).mockResolvedValue(null)
    await expect(seedStaffRoleTypes(em, scope)).rejects.toThrow('[internal]')
  })
})
