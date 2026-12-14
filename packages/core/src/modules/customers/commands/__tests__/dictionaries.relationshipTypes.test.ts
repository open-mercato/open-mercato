import { asValue, createContainer } from 'awilix'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerDictionaryEntry } from '../../data/entities'
import { COMPANY_RELATIONSHIP_TYPE_KIND } from '../../lib/companyRelationshipTypeConstants'

const commands = new Map<string, CommandHandler<unknown, unknown>>()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: CommandHandler<unknown, unknown>) => commands.set(command.id, command),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => `translated:${key}` }),
}))

import '../dictionaries'

const input = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  organizationId: '33333333-3333-4333-8333-333333333333',
  kind: COMPANY_RELATIONSHIP_TYPE_KIND,
}
const findEntry = jest.mocked(findOneWithDecryption)
const update = commands.get('customers.dictionaryEntries.update')!
const remove = commands.get('customers.dictionaryEntries.delete')!

function setup() {
  const entry = Object.assign(new CustomerDictionaryEntry(), {
    ...input, value: 'Partner', normalizedValue: 'partner', label: 'Business partner', updatedAt: new Date(),
  })
  const em = { remove: jest.fn(), flush: jest.fn() }
  const container = createContainer().register({ em: asValue({ fork: () => em }), cache: asValue(undefined) })
  const ctx: CommandRuntimeContext = {
    container, auth: null, organizationScope: null,
    organizationIds: [input.organizationId], selectedOrganizationId: input.organizationId,
  }
  findEntry.mockResolvedValueOnce(entry)
  return { entry, em, ctx }
}

describe('company relationship type dictionary writes', () => {
  beforeEach(() => findEntry.mockReset())

  it('rejects token changes with a translated value error before applying any edits', async () => {
    const { entry, em, ctx } = setup()
    const error = 'translated:customers.companies.relationshipTypes.errors.valueImmutable'
    await expect(update.execute({ ...input, value: 'reseller', label: 'Changed' }, ctx)).rejects.toMatchObject({
      status: 400, body: { error, fieldErrors: { value: error } },
    })
    expect(entry).toMatchObject({ value: 'Partner', normalizedValue: 'partner', label: 'Business partner' })
    expect(em.flush).not.toHaveBeenCalled()
    expect(findEntry).toHaveBeenCalledTimes(1)
  })

  it('allows a case-only value edit and retains the token and label', async () => {
    const { entry, em, ctx } = setup()
    await expect(update.execute({ ...input, value: ' PARTNER ' }, ctx)).resolves.toMatchObject({ changed: true })
    expect(entry).toMatchObject({ value: 'PARTNER', normalizedValue: 'partner', label: 'Business partner' })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('allows label, color and icon edits without changing the token', async () => {
    const { entry, em, ctx } = setup()
    const edits = { label: 'Channel partner', color: '#334455', icon: 'lucide:handshake' }
    await expect(update.execute({ ...input, ...edits }, ctx)).resolves.toMatchObject({ changed: true })
    expect(entry).toMatchObject({ ...edits, value: 'Partner', normalizedValue: 'partner' })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('deletes only the dictionary entry so company assignments retain their tokens', async () => {
    const { entry, em, ctx } = setup()
    await expect(remove.execute(input, ctx)).resolves.toEqual({ entryId: input.id })
    expect(em.remove).toHaveBeenCalledTimes(1)
    expect(em.remove).toHaveBeenCalledWith(entry)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
