import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { normalizeReadScopeData } from '@open-mercato/shared/lib/auth/readScope'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { isInitialReplacementOrderApproval } from '../replacementOrderUndo'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const orderId = '33333333-3333-4333-8333-333333333333'
const savedVersion = '2026-12-01T10:00:00.000Z'
const emptyPage = { items: [], total: 0, page: 1, pageSize: 3, totalPages: 1 }

function contextWith(actionLogService: unknown): CommandRuntimeContext {
  return { container: { resolve: () => actionLogService } } as unknown as CommandRuntimeContext
}

function emptyKysely() {
  const selectFrom = jest.fn(() => {
    const builder: Record<string, unknown> = {}
    for (const method of ['selectAll', 'select', 'where', 'orderBy', 'limit', 'offset']) builder[method] = () => builder
    builder.execute = async () => []
    builder.executeTakeFirst = async () => ({ count: '0' })
    return builder
  })
  return { getKysely: () => ({ selectFrom }), find: jest.fn(async () => []) }
}

describe('isInitialReplacementOrderApproval action-log read scope', () => {
  it('reads the order history through listScoped with the claim record scope', async () => {
    const service = new ActionLogService(emptyKysely() as never)
    const listScoped = jest.spyOn(service, 'listScoped').mockResolvedValue(emptyPage as never)

    await expect(isInitialReplacementOrderApproval(contextWith(service), scope, orderId, savedVersion, savedVersion)).resolves.toBe(false)

    expect(normalizeReadScopeData(listScoped.mock.calls[0][0])).toEqual({
      kind: 'tenant',
      tenantId: scope.tenantId,
      organizations: { kind: 'some', ids: [scope.organizationId] },
    })
    expect(listScoped.mock.calls[0][1]).toEqual(expect.objectContaining({
      resourceKind: 'sales.order',
      resourceId: orderId,
      includeRelated: true,
      pageSize: 3,
    }))
  })

  it('reads through the deprecated list of a replacement service that only implements list', async () => {
    const list = jest.fn(async () => emptyPage)

    await expect(isInitialReplacementOrderApproval(contextWith({ list }), scope, orderId, savedVersion, savedVersion)).resolves.toBe(false)

    expect(list).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      resourceKind: 'sales.order',
      resourceId: orderId,
      includeRelated: true,
      after: new Date(savedVersion),
      pageSize: 3,
    }))
  })

  it('keeps the pagination total of a subclass that overrides only count', async () => {
    const count = jest.fn(async () => 4)
    class CountingActionLogService extends ActionLogService {
      override async count(query: Parameters<ActionLogService['count']>[0]) {
        return count(query)
      }
    }
    const service = new CountingActionLogService(emptyKysely() as never)
    const listScoped = jest.spyOn(ActionLogService.prototype, 'listScoped')

    await expect(isInitialReplacementOrderApproval(contextWith(service), scope, orderId, savedVersion, savedVersion)).resolves.toBe(false)

    expect(count).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      resourceKind: 'sales.order',
      resourceId: orderId,
    }))
    expect(listScoped).not.toHaveBeenCalled()
    listScoped.mockRestore()
  })
})
