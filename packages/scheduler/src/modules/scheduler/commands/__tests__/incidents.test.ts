import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CommandLogMetadata } from '@open-mercato/shared/lib/commands'
import '../incidents'

jest.mock('@open-mercato/shared/lib/commands', () => ({ registerCommand: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('../../lib/postgresTriggerStore.js', () => ({ buildOccurrenceQueueJobId: jest.fn() }))

const nativeUpdate = jest.fn()
const checkLive = jest.fn()
const input = { id: '11111111-1111-4111-8111-111111111111', outcome: 'confirmed_completed' as const }
const command = jest.mocked(registerCommand).mock.calls[0][0] as CommandHandler<typeof input, boolean>

function requestContext(organizationIds: string[] | null): CommandRuntimeContext {
  return {
    container: { resolve: (name: string) => name === 'installationSuperAdminChecker' ? checkLive : { nativeUpdate } },
    auth: { sub: 'operator', tenantId: 'tenant-a', orgId: 'home' },
    organizationScope: { tenantId: 'tenant-a', filterIds: organizationIds, allowedIds: null },
    selectedOrganizationId: organizationIds?.[0] ?? null,
    organizationIds,
  } as unknown as CommandRuntimeContext
}

describe('resolving scheduler incidents', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    nativeUpdate.mockResolvedValue(1)
    checkLive.mockResolvedValue(true)
  })

  it('records a scoped audit entry and updates the switched organization', async () => {
    const ctx = requestContext(['selected'])
    const result = await command.execute(input, ctx)
    expect(result).toBe(true)
    expect(nativeUpdate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      id: input.id, resolvedAt: null, executionState: 'attention_required',
      $or: expect.arrayContaining([{ scopeType: 'organization', tenantId: 'tenant-a', organizationId: { $in: ['selected'] } }]),
    }), expect.objectContaining({ resolvedByUserId: 'operator', resolutionOutcome: input.outcome }))
    const log: CommandLogMetadata | null | undefined = await command.buildLog!({ input, ctx, result } as never)
    expect(log).toMatchObject({ resourceId: input.id, organizationId: 'selected', tenantId: 'tenant-a',
      payload: { outcome: input.outcome, changed: true } })
  })

  it('keeps organization reads tenant-bound under All organizations and excludes an empty selection', async () => {
    await command.execute(input, requestContext(null))
    expect(nativeUpdate.mock.calls[0][1].$or[2]).toEqual({
      scopeType: 'organization', tenantId: 'tenant-a', organizationId: { $ne: null },
    })
    await command.execute(input, requestContext([]))
    expect(nativeUpdate.mock.calls[1][1].$or).toHaveLength(2)
  })

  it('rechecks live installation access before applying the resolution', async () => {
    checkLive.mockResolvedValue(false)
    await expect(command.execute(input, requestContext(null))).rejects.toMatchObject({ status: 403 })
    expect(nativeUpdate).not.toHaveBeenCalled()
  })
})
