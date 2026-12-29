import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Todo } from '../../../data/entities'
import { POST } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveOrganizationScopeForRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

const request = () => new Request('http://localhost/api/example/command-recovery-fixture', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'begin' }),
})

describe('native recovery fixture guard', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.replaceProperty(process, 'env', { ...process.env })
    process.env.OM_INTEGRATION_TEST = '1'
    process.env.OM_TEST_MODE = '1'
    process.env.OM_ENABLE_TEST_COMMAND_RECOVERY_FIXTURE = '1'
  })
  afterEach(() => jest.restoreAllMocks())

  it.each(['OM_INTEGRATION_TEST', 'OM_TEST_MODE', 'OM_ENABLE_TEST_COMMAND_RECOVERY_FIXTURE'])(
    'returns 404 before authentication, DI or writes when %s is absent', async (flag) => {
      delete process.env[flag]
      expect((await POST(request())).status).toBe(404)
      expect(getAuthFromRequest).not.toHaveBeenCalled()
      expect(createRequestContainer).not.toHaveBeenCalled()
    },
  )

  it.each([null, { sub: 'user' }, { tenantId: 'tenant' }])('refuses incomplete authentication without DI or writes (%j)', async (auth) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
    expect((await POST(request())).status).toBe(401)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it('refuses unsupported actions and caller-supplied scope before DI or writes', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user', tenantId: 'tenant', orgId: 'org' })
    const invalid = new Request(request(), { body: JSON.stringify({ action: 'sql', operationId: 'not-a-uuid', tenantId: 'foreign' }) })
    expect((await POST(invalid)).status).toBe(422)
    expect(createRequestContainer).not.toHaveBeenCalled()
  })

  it.each(['begin', 'cleanup'])('fails closed before scope, command or entity access when optional audit service is absent (%s)', async (action) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user', tenantId: 'tenant', orgId: 'org' })
    const resolve = jest.fn().mockReturnValue(undefined)
    jest.mocked(createRequestContainer).mockResolvedValue({ resolve } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    const valid = new Request(request(), { body: JSON.stringify({ action, operationId: '11111111-1111-4111-8111-111111111111', replay: true }) })
    expect((await POST(valid)).status).toBe(404)
    expect(resolve.mock.calls).toEqual([['actionLogService', { allowUnregistered: true }]])
    expect(resolveOrganizationScopeForRequest).not.toHaveBeenCalled()
  })

  it.each([
    { actorUserId: 'foreign-user' }, { tenantId: 'foreign-tenant' }, { organizationId: 'foreign-org' },
    { resourceId: 'foreign-resource' }, { resourceKind: 'foreign.kind' }, { commandId: 'foreign.command' },
    { commandId: 'example.qa_recovery.create_non_undoable' }, { id: 'foreign-log' }, {},
  ])('keeps audit ownership checks ahead of domain cleanup (%j)', async (override) => {
    const operationId = '11111111-1111-4111-8111-111111111111'
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user', tenantId: 'tenant', orgId: 'org' })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      tenantId: 'tenant', selectedId: 'org', filterIds: ['org'], selectionRejected: false,
    } as Awaited<ReturnType<typeof resolveOrganizationScopeForRequest>>)
    const entry = {
      id: 'log', commandId: 'example.qa_recovery.create', resourceKind: 'example.qa_recovery',
      resourceId: operationId, actorUserId: 'user', tenantId: 'tenant', organizationId: 'org', ...override,
    }
    const audit = { findById: jest.fn().mockResolvedValue(entry) }
    const em = { nativeDelete: jest.fn().mockResolvedValue(1) }
    const bus = { lookupOperation: jest.fn().mockResolvedValue({ commandId: 'example.qa_recovery.create', logEntryId: 'log' }) }
    const dependencies = { actionLogService: audit, em, commandBus: bus }
    const resolve = jest.fn((key: keyof typeof dependencies) => dependencies[key])
    jest.mocked(createRequestContainer).mockResolvedValue({ resolve } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    jest.mocked(findOneWithDecryption).mockResolvedValue({ id: operationId })
    const cleanup = new Request(request(), { body: JSON.stringify({ action: 'cleanup', operationId }) })
    const result = await POST(cleanup)
    expect(audit.findById).toHaveBeenCalledWith('log')
    if (Object.keys(override).length) {
      expect(result.status).toBe(404)
      expect(em.nativeDelete).not.toHaveBeenCalled()
    } else {
      expect(result.status).toBe(200)
      expect(await result.json()).toEqual({ deleted: true, auditCleanup: 'disposable-environment-teardown' })
      expect(em.nativeDelete).toHaveBeenCalledWith(Todo, {
        id: operationId, tenantId: 'tenant', organizationId: 'org', title: `QA-12999:${operationId}`,
      })
    }
  })
})
