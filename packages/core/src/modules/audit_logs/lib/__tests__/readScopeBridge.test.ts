/** @jest-environment node */
const mockWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
    child: () => logger,
  }
  return { createLogger: () => logger }
})

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: jest.fn(() => null),
}))

import { testScope } from '@open-mercato/shared/lib/testing/readScope'
import type { ReadScopeData } from '@open-mercato/shared/lib/auth/readScope'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { AccessLogService } from '@open-mercato/core/modules/audit_logs/services/accessLogService'
import {
  listAccessLogsWithReadScope,
  listActionLogsWithReadScope,
} from '@open-mercato/core/modules/audit_logs/lib/readScopeBridge'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '33333333-3333-4333-8333-333333333333'
const page = { items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 }

type LegacyExpectation = { tenantId?: string; organizationId?: string; organizationIds?: string[] } | 'empty'

const scopeKinds: Array<[string, ReadScopeData, LegacyExpectation, LegacyExpectation]> = [
  ['none', { kind: 'none' }, 'empty', 'empty'],
  ['tenant + all', { kind: 'tenant', tenantId, organizations: { kind: 'all' } }, { tenantId }, { tenantId }],
  [
    'tenant + one organization',
    { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA] } },
    { tenantId, organizationId: orgA },
    { tenantId, organizationId: orgA },
  ],
  [
    'tenant + several organizations',
    { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA, orgB] } },
    'empty',
    { tenantId, organizationIds: [orgA, orgB] },
  ],
  ['allTenants + all', { kind: 'allTenants', organizations: { kind: 'all' } }, {}, {}],
  [
    'allTenants + one organization',
    { kind: 'allTenants', organizations: { kind: 'some', ids: [orgA] } },
    { organizationId: orgA },
    { organizationId: orgA },
  ],
]

describe('audit-log read-scope DI bridge', () => {
  beforeEach(() => {
    mockWarn.mockClear()
  })

  describe('service with listScoped', () => {
    it('calls listScoped for the action log and never the deprecated list', async () => {
      const service = { list: jest.fn(), listScoped: jest.fn(async () => page) }
      const scope = testScope({ kind: 'tenant', tenantId, organizations: { kind: 'all' } })

      await expect(listActionLogsWithReadScope(service, scope, { pageSize: 10 })).resolves.toBe(page)

      expect(service.listScoped).toHaveBeenCalledWith(scope, { pageSize: 10 })
      expect(service.list).not.toHaveBeenCalled()
      expect(mockWarn).not.toHaveBeenCalled()
    })

    it('calls listScoped for the access log, including for none', async () => {
      const service = { list: jest.fn(), listScoped: jest.fn(async () => page) }
      const scope = testScope({ kind: 'none' })

      await listAccessLogsWithReadScope(service, scope, { actorUserId: orgB })

      expect(service.listScoped).toHaveBeenCalledWith(scope, { actorUserId: orgB })
      expect(service.list).not.toHaveBeenCalled()
    })
  })

  describe('service without listScoped (replaced in DI)', () => {
    it.each(scopeKinds)('action log, %s', async (_label, data, expected) => {
      const service = { list: jest.fn(async () => page) }

      const result = await listActionLogsWithReadScope(service, testScope(data), { actorUserId: orgB, page: 2, pageSize: 20 })

      if (expected === 'empty') {
        expect(service.list).not.toHaveBeenCalled()
        expect(result).toEqual({ items: [], total: 0, page: 2, pageSize: 20, totalPages: 1 })
        return
      }
      expect(service.list).toHaveBeenCalledWith({
        actorUserId: orgB,
        page: 2,
        pageSize: 20,
        tenantId: expected.tenantId,
        organizationId: expected.organizationId,
      })
    })

    it.each(scopeKinds)('access log, %s', async (_label, data, _actionExpected, expected) => {
      const service = { list: jest.fn(async () => page) }

      const result = await listAccessLogsWithReadScope(service, testScope(data), { actorUserId: orgB, limit: 30 })

      if (expected === 'empty') {
        expect(service.list).not.toHaveBeenCalled()
        expect(result).toEqual({ items: [], total: 0, page: 1, pageSize: 30, totalPages: 1 })
        return
      }
      expect(service.list).toHaveBeenCalledWith({
        actorUserId: orgB,
        limit: 30,
        tenantId: expected.tenantId,
        organizationId: expected.organizationId,
        organizationIds: expected.organizationIds,
      })
    })
  })

  describe('subclassed services', () => {
    const scope = testScope({ kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA] } })

    it('keeps calling an action-log subclass that overrides list only', async () => {
      const override = jest.fn(async () => page)
      class MaskingActionLogService extends ActionLogService {
        override async list(query: Parameters<ActionLogService['list']>[0]) {
          return override(query) as ReturnType<ActionLogService['list']>
        }
      }
      const service = new MaskingActionLogService({} as never)
      const scoped = jest.spyOn(ActionLogService.prototype, 'listScoped')

      await listActionLogsWithReadScope(service, scope, { resourceKind: 'product' })

      expect(override).toHaveBeenCalledWith({ resourceKind: 'product', tenantId, organizationId: orgA })
      expect(scoped).not.toHaveBeenCalled()
      scoped.mockRestore()
    })

    it('keeps calling the deprecated list of an action-log subclass that overrides count only, so its total applies', async () => {
      class CountingActionLogService extends ActionLogService {
        override async count() {
          return 42
        }
      }
      const queries: unknown[] = []
      const selectFrom = jest.fn(() => {
        const builder: Record<string, unknown> = {}
        for (const method of ['selectAll', 'select', 'orderBy', 'limit', 'offset', 'where']) builder[method] = () => builder
        builder.execute = async () => {
          queries.push('entries')
          return []
        }
        return builder
      })
      const service = new CountingActionLogService({ getKysely: () => ({ selectFrom }) } as never)
      const scoped = jest.spyOn(ActionLogService.prototype, 'listScoped')

      const result = await listActionLogsWithReadScope(service, scope, { pageSize: 10 })

      expect(result.total).toBe(42)
      expect(result.totalPages).toBe(5)
      expect(scoped).not.toHaveBeenCalled()
      expect(queries).toEqual(['entries'])
      scoped.mockRestore()
    })

    it('calls listScoped on an action-log subclass that overrides both methods', async () => {
      const listOverride = jest.fn(async () => page)
      const scopedOverride = jest.fn(async () => page)
      class FullActionLogService extends ActionLogService {
        override async list(query: Parameters<ActionLogService['list']>[0]) {
          return listOverride(query) as ReturnType<ActionLogService['list']>
        }
        override async listScoped(...args: Parameters<ActionLogService['listScoped']>) {
          return scopedOverride(...args) as ReturnType<ActionLogService['listScoped']>
        }
      }
      const service = new FullActionLogService({} as never)

      await listActionLogsWithReadScope(service, scope, {})

      expect(scopedOverride).toHaveBeenCalledWith(scope, {})
      expect(listOverride).not.toHaveBeenCalled()
    })

    it('keeps calling a leaf subclass that overrides list on top of an intermediate listScoped override', async () => {
      const scopedOverride = jest.fn(async () => page)
      const leafList = jest.fn(async () => page)
      class ScopedActionLogService extends ActionLogService {
        override async listScoped(...args: Parameters<ActionLogService['listScoped']>) {
          return scopedOverride(...args) as ReturnType<ActionLogService['listScoped']>
        }
      }
      class MaskingLeafActionLogService extends ScopedActionLogService {
        override async list(query: Parameters<ActionLogService['list']>[0]) {
          return leafList(query) as ReturnType<ActionLogService['list']>
        }
      }
      const service = new MaskingLeafActionLogService({} as never)

      await listActionLogsWithReadScope(service, scope, { resourceKind: 'product' })

      expect(leafList).toHaveBeenCalledWith({ resourceKind: 'product', tenantId, organizationId: orgA })
      expect(scopedOverride).not.toHaveBeenCalled()
    })

    it('calls listScoped when a leaf subclass overrides listScoped on top of an intermediate list override', async () => {
      const listOverride = jest.fn(async () => page)
      const scopedOverride = jest.fn(async () => page)
      class MaskingActionLogService extends ActionLogService {
        override async list(query: Parameters<ActionLogService['list']>[0]) {
          return listOverride(query) as ReturnType<ActionLogService['list']>
        }
      }
      class ScopedLeafActionLogService extends MaskingActionLogService {
        override async listScoped(...args: Parameters<ActionLogService['listScoped']>) {
          return scopedOverride(...args) as ReturnType<ActionLogService['listScoped']>
        }
      }
      const service = new ScopedLeafActionLogService({} as never)

      await listActionLogsWithReadScope(service, scope, {})

      expect(scopedOverride).toHaveBeenCalledWith(scope, {})
      expect(listOverride).not.toHaveBeenCalled()
    })

    it('keeps calling an access-log subclass that overrides list only', async () => {
      const override = jest.fn(async () => page)
      class MaskingAccessLogService extends AccessLogService {
        override async list(query: Parameters<AccessLogService['list']>[0]) {
          return override(query) as ReturnType<AccessLogService['list']>
        }
      }
      const service = new MaskingAccessLogService({} as never)

      await listAccessLogsWithReadScope(service, scope, {})

      expect(override).toHaveBeenCalledWith({ tenantId, organizationId: orgA, organizationIds: undefined })
    })

    it('calls listScoped on an access-log subclass that overrides both methods', async () => {
      const listOverride = jest.fn(async () => page)
      const scopedOverride = jest.fn(async () => page)
      class FullAccessLogService extends AccessLogService {
        override async list(query: Parameters<AccessLogService['list']>[0]) {
          return listOverride(query) as ReturnType<AccessLogService['list']>
        }
        override async listScoped(...args: Parameters<AccessLogService['listScoped']>) {
          return scopedOverride(...args) as ReturnType<AccessLogService['listScoped']>
        }
      }
      const service = new FullAccessLogService({} as never)

      await listAccessLogsWithReadScope(service, scope, {})

      expect(scopedOverride).toHaveBeenCalled()
      expect(listOverride).not.toHaveBeenCalled()
    })

    it('uses listScoped on the unmodified service class', async () => {
      const service = new ActionLogService({} as never)
      const scoped = jest.spyOn(service, 'listScoped').mockResolvedValue(page)
      const list = jest.spyOn(service, 'list')

      await listActionLogsWithReadScope(service, scope, {})

      expect(scoped).toHaveBeenCalledWith(scope, {})
      expect(list).not.toHaveBeenCalled()
    })
  })

  it('logs one warning per process and service key', async () => {
    await jest.isolateModulesAsync(async () => {
      const bridge = await import('@open-mercato/core/modules/audit_logs/lib/readScopeBridge')
      const scope = testScope({ kind: 'tenant', tenantId, organizations: { kind: 'all' } })
      const actionService = { list: jest.fn(async () => page) }
      const accessService = { list: jest.fn(async () => page) }

      await bridge.listActionLogsWithReadScope(actionService, scope, {})
      await bridge.listActionLogsWithReadScope(actionService, scope, {})
      await bridge.listActionLogsWithReadScope(actionService, testScope({ kind: 'none' }), {})
      await bridge.listAccessLogsWithReadScope(accessService, scope, {})
      await bridge.listAccessLogsWithReadScope(accessService, scope, {})

      expect(mockWarn).toHaveBeenCalledTimes(2)
      expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('deprecated list'), { serviceKey: 'actionLogService' })
      expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('deprecated list'), { serviceKey: 'accessLogService' })
    })
  })
})
