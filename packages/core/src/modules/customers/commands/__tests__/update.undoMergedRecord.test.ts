jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async (...args: unknown[]) => {
    const [em, entity, where, options] = args as [
      { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
      unknown,
      unknown,
      unknown,
    ]
    return em.findOne(entity, where, options)
  }),
}))

import '@open-mercato/core/modules/customers/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const RECORD_ID = '44444444-4444-4444-8444-444444444444'

function buildEntitySnapshot(kind: 'person' | 'company') {
  return {
    id: RECORD_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    kind,
    displayName: 'Before',
    description: null,
    ownerUserId: null,
    primaryEmail: null,
    primaryPhone: null,
    status: null,
    lifecycleStage: null,
    source: null,
    nextInteractionAt: null,
    nextInteractionName: null,
    nextInteractionRefId: null,
    nextInteractionIcon: null,
    nextInteractionColor: null,
    isActive: true,
  }
}

describe.each([
  ['customers.people.update', 'person'],
  ['customers.companies.update', 'company'],
] as const)('%s undo', (commandId, kind) => {
  it('refuses to overwrite a soft-deleted or merged record', async () => {
    const handler = commandRegistry.get(commandId) as CommandHandler<unknown, unknown>
    const mergedRecord = { id: RECORD_ID, kind, displayName: 'Merged away', deletedAt: new Date('2026-12-01T10:00:00.000Z') }
    const em = {
      fork: jest.fn(),
      findOne: jest.fn(async () => mergedRecord),
      find: jest.fn(async () => []),
      flush: jest.fn(async () => undefined),
      persist: jest.fn(),
      create: jest.fn(),
      transactional: jest.fn(async (callback: (manager: unknown) => unknown) => callback(em)),
    }
    em.fork.mockReturnValue(em)
    const ctx = {
      container: { resolve: (name: string) => (name === 'em' ? em : null) },
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    } as unknown as CommandRuntimeContext
    const before = { entity: buildEntitySnapshot(kind), profile: { id: 'profile-1' } }

    await expect(handler.undo!({
      input: {},
      ctx,
      logEntry: { commandPayload: { undo: { before } }, resourceId: RECORD_ID, snapshotBefore: before } as never,
    })).rejects.toMatchObject({ status: 409 })
    expect(mergedRecord.displayName).toBe('Merged away')
    expect(em.flush).not.toHaveBeenCalled()
  })
})
