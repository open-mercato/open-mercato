/**
 * Workflow Definition Customize / Reset-to-Code API Tests
 *
 * Verifies that the customize and reset-to-code endpoints emit the typed
 * `workflows.definition.customized` and `workflows.definition.reset_to_code`
 * events on success.
 */

import { NextRequest } from 'next/server'
import { LockMode } from '@mikro-orm/core'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { POST as customizeDefinition } from '../definitions/[id]/customize/route'
import { POST as resetDefinitionToCode } from '../definitions/[id]/reset-to-code/route'
import { DELETE as deleteDefinition, PUT as updateDefinition } from '../definitions/[id]/route'
import { WorkflowDefinition } from '../../data/entities'
import {
  clearCodeWorkflowRegistry,
  registerCodeWorkflows,
} from '../../lib/code-registry'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key === 'api.errors.forbidden' ? 'Zabronione' : key }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScopeFilter'),
  resolveOrganizationScopeFilter: jest.fn(() => ({ where: { organizationId: 'test-org' } })),
}))

describe('Workflow Definition customize/reset event emissions', () => {
  const tenantId = 'test-tenant-id'
  const organizationId = 'test-org-id'
  const userId = 'test-user-id'
  const codeWorkflowId = 'sales.order-approval'

  let mockEm: any
  let mockEventBus: { emitEvent: jest.Mock }
  let mockRbacService: { userHasAllFeatures: jest.Mock }
  let mockContainer: any
  const mockActionLogService = { log: jest.fn(async (_entry: unknown) => null) }
  let commandBus: CommandBus

  beforeEach(() => {
    clearCodeWorkflowRegistry()
    mockActionLogService.log.mockClear()

    registerCodeWorkflows([
      {
        workflowId: codeWorkflowId,
        workflowName: 'Order Approval',
        description: null,
        version: 1,
        enabled: true,
        metadata: null,
        moduleId: 'sales_module',
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [
            { transitionId: 't1', fromStepId: 'start', toStepId: 'end', trigger: 'auto' },
          ],
        },
      },
    ])

    mockEventBus = { emitEvent: jest.fn().mockResolvedValue(undefined) }

    mockRbacService = {
      userHasAllFeatures: jest.fn().mockResolvedValue(true),
    }

    mockEm = {
      fork: jest.fn(() => mockEm),
      transactional: jest.fn(async (write: (em: unknown) => Promise<unknown>) => write(mockEm)),
      findOne: jest.fn(),
      find: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((Entity: any, data: any) => {
        const created = new Entity()
        Object.assign(created, data)
        if (!created.id) created.id = 'def-new'
        return created
      }),
      persist: jest.fn(function persist(this: any) { return this }),
      flush: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn(),
    }

    commandBus = new CommandBus()
    mockContainer = {
      hasRegistration: (name: string) => ['em', 'commandBus', 'actionLogService', 'rbacService', 'eventBus'].includes(name),
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
        if (name === 'commandBus') return commandBus
        if (name === 'actionLogService') return mockActionLogService
        if (name === 'rbacService') return mockRbacService
        if (name === 'eventBus') return mockEventBus
        return null
      }),
    }

    const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
    createRequestContainer.mockResolvedValue(mockContainer)

    const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
    getAuthFromRequest.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: organizationId,
    })

    const {
      resolveOrganizationScopeForRequest,
    } = require('@open-mercato/core/modules/directory/utils/organizationScope')
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: organizationId })
  })

  afterAll(() => {
    clearCodeWorkflowRegistry()
  })

  describe('POST /api/workflows/definitions/[id]/customize', () => {
    test('emits workflows.definition.customized after creating override', async () => {
      mockEm.findOne.mockResolvedValueOnce(null)

      const request = new NextRequest(
        `http://localhost/api/workflows/definitions/code:${codeWorkflowId}/customize`,
        { method: 'POST' },
      )
      const response = await customizeDefinition(request, {
        params: Promise.resolve({ id: `code:${codeWorkflowId}` }),
      })

      expect(response.status).toBe(200)
      expect(mockEventBus.emitEvent).toHaveBeenCalledTimes(1)
      const [eventName, payload, options] = mockEventBus.emitEvent.mock.calls[0]
      expect(eventName).toBe('workflows.definition.customized')
      expect(payload).toMatchObject({
        workflowId: codeWorkflowId,
        codeWorkflowId,
        tenantId,
        organizationId,
        userId,
      })
      expect(options).toMatchObject({ tenantId, organizationId, persistent: true })
    })

    test.each(['customize', 'update'])('reauthorizes authority before %s changes a granted override', async (method) => {
      const existing = Object.assign(new WorkflowDefinition(), {
        id: 'existing',
        workflowId: codeWorkflowId,
        tenantId,
        organizationId,
        createdBy: 'original-author',
        grantedFeatures: ['sales.orders.manage'],
        definition: { steps: [], transitions: [] },
        version: 1,
        enabled: true,
      })
      mockEm.findOne.mockResolvedValueOnce(existing)
      mockRbacService.userHasAllFeatures.mockImplementation(async (_actor, features) =>
        !features.includes('workflows.definitions.grant_features'),
      )
      const isUpdate = method === 'update'
      const url = `http://localhost/api/workflows/definitions/code:${codeWorkflowId}${isUpdate ? '' : '/customize'}`
      const request = new NextRequest(url, isUpdate ? { method: 'PUT', body: '{}' } : { method: 'POST' })
      const route = isUpdate ? updateDefinition : customizeDefinition
      const response = await route(request, { params: Promise.resolve({ id: `code:${codeWorkflowId}` }) })

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_GRANT_FEATURE_REQUIRED' })
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
    })

    test.each(['customize', 'update'])('reauthorizes %s when the only execution change is the minimum engine version', async (method) => {
      const existing = Object.assign(new WorkflowDefinition(), {
        id: 'existing',
        workflowId: codeWorkflowId,
        tenantId,
        organizationId,
        createdBy: 'original-author',
        metadata: { minEngineVersion: 999 },
        definition: {
          steps: [
            { stepId: 'start', stepName: 'Start', stepType: 'START' },
            { stepId: 'end', stepName: 'End', stepType: 'END' },
          ],
          transitions: [{ transitionId: 't1', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
        },
        version: 1,
        enabled: true,
      })
      mockEm.findOne.mockResolvedValueOnce(existing)
      const isUpdate = method === 'update'
      const url = `http://localhost/api/workflows/definitions/code:${codeWorkflowId}${isUpdate ? '' : '/customize'}`
      const request = new NextRequest(url, isUpdate ? { method: 'PUT', body: '{}' } : { method: 'POST' })
      const route = isUpdate ? updateDefinition : customizeDefinition
      const response = await route(request, { params: Promise.resolve({ id: `code:${codeWorkflowId}` }) })

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_EXECUTION_AUTHOR_REQUIRED' })
      expect(mockEm.flush).not.toHaveBeenCalled()
    })

    test('emits workflows.definition.customized when reviving an existing override', async () => {
      const existing = new WorkflowDefinition()
      existing.id = '12222222-2222-4222-8222-222222222220'
      existing.workflowId = codeWorkflowId
      existing.tenantId = tenantId
      existing.organizationId = organizationId
      existing.codeWorkflowId = codeWorkflowId
      existing.deletedAt = null
      mockEm.findOne.mockResolvedValueOnce(existing)

      const request = new NextRequest(
        `http://localhost/api/workflows/definitions/code:${codeWorkflowId}/customize`,
        { method: 'POST' },
      )
      const response = await customizeDefinition(request, {
        params: Promise.resolve({ id: `code:${codeWorkflowId}` }),
      })

      expect(response.status).toBe(200)
      expect(mockEventBus.emitEvent).toHaveBeenCalledTimes(1)
      expect(mockEventBus.emitEvent).toHaveBeenCalledWith(
        'workflows.definition.customized',
        expect.objectContaining({ id: '12222222-2222-4222-8222-222222222220', workflowId: codeWorkflowId }),
        expect.objectContaining({ tenantId, organizationId, persistent: true }),
      )
    })

    test('returns 404 and does not emit when code workflow is unknown', async () => {
      const request = new NextRequest(
        'http://localhost/api/workflows/definitions/code:unknown.id/customize',
        { method: 'POST' },
      )
      const response = await customizeDefinition(request, {
        params: Promise.resolve({ id: 'code:unknown.id' }),
      })

      expect(response.status).toBe(404)
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
    })
  })

  describe('PUT /api/workflows/definitions/[id] (code: branch)', () => {
    const id = `code:${codeWorkflowId}`
    const context = { params: Promise.resolve({ id }) }

    function putOverride() {
      return updateDefinition(new NextRequest(
        `http://localhost/api/workflows/definitions/${id}`,
        { method: 'PUT', body: JSON.stringify({ enabled: false }) },
      ), context)
    }

    function registerTestGuard(guard: Pick<MutationGuard, 'validate' | 'afterSuccess'>) {
      registerMutationGuards([{
        moduleId: 'test',
        guards: [{
          id: 'test.code-workflow-override',
          targetEntity: 'workflows.definition',
          operations: ['update'],
          ...guard,
        }],
      }])
    }

    afterEach(() => registerMutationGuards([]))

    test('enforces a registered mutation guard before starting the override write', async () => {
      const validate = jest.fn(async () => ({ ok: false, status: 409, body: { error: 'Guard rejected the write' } }))
      registerTestGuard({ validate })

      const response = await putOverride()

      expect(response.status).toBe(409)
      expect(validate).toHaveBeenCalledWith(expect.objectContaining({ resourceId: id, operation: 'update', tenantId, organizationId }))
      expect(mockEm.transactional).not.toHaveBeenCalled()
      expect(mockActionLogService.log).not.toHaveBeenCalled()
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
    })

    test('refuses a rejected organization selection before the override write', async () => {
      const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
      resolveOrganizationScopeForRequest.mockResolvedValueOnce({ selectedId: organizationId, selectionRejected: true })

      expect((await putOverride()).status).toBe(422)

      expect(mockEm.transactional).not.toHaveBeenCalled()
      expect(mockActionLogService.log).not.toHaveBeenCalled()
    })

    test('refuses a rejected organization selection for UUID PUT and DELETE writes', async () => {
      const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
      const uuid = '11111111-1111-4111-8111-111111111111'
      const uuidContext = { params: Promise.resolve({ id: uuid }) }

      resolveOrganizationScopeForRequest.mockResolvedValueOnce({ selectedId: organizationId, selectionRejected: true })
      const putRes = await updateDefinition(new NextRequest(
        `http://localhost/api/workflows/definitions/${uuid}`,
        { method: 'PUT', body: JSON.stringify({ enabled: false }) },
      ), uuidContext)
      expect(putRes.status).toBe(422)
      expect(await putRes.json()).toEqual({ error: 'api.errors.organizationSelectionInvalid', code: 'organization_selection_invalid' })

      resolveOrganizationScopeForRequest.mockResolvedValueOnce({ selectedId: organizationId, selectionRejected: true })
      const delRes = await deleteDefinition(new NextRequest(
        `http://localhost/api/workflows/definitions/${uuid}`,
        { method: 'DELETE' },
      ), uuidContext)
      expect(delRes.status).toBe(422)
      expect(await delRes.json()).toEqual({ error: 'api.errors.organizationSelectionInvalid', code: 'organization_selection_invalid' })

      expect(mockEm.transactional).not.toHaveBeenCalled()
      expect(mockActionLogService.log).not.toHaveBeenCalled()
    })

    test('validates the guard-modified definition before starting the override write', async () => {
      registerTestGuard({ validate: async () => ({ ok: true, modifiedPayload: { definition: { steps: [] } } }) })

      expect((await putOverride()).status).toBe(400)

      expect(mockEm.transactional).not.toHaveBeenCalled()
      expect(mockActionLogService.log).not.toHaveBeenCalled()
    })

    test('persists and audits the guarded override before emitting its customization event', async () => {
      const afterSuccess = jest.fn()
      registerTestGuard({
        validate: async () => ({ ok: true, modifiedPayload: { enabled: true }, shouldRunAfterSuccess: true }),
        afterSuccess,
      })
      mockEm.findOne.mockResolvedValueOnce(null)

      const response = await putOverride()

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ data: { enabled: true, workflowId: codeWorkflowId } })
      expect(mockEm.findOne).toHaveBeenCalledWith(
        WorkflowDefinition,
        { tenantId, organizationId, workflowId: codeWorkflowId },
        expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }),
      )
      expect(mockActionLogService.log).toHaveBeenCalledTimes(1)
      expect(mockActionLogService.log).toHaveBeenCalledWith(expect.objectContaining({
        commandId: 'workflows.definitions.update', resourceId: 'def-new', tenantId, organizationId,
      }))
      expect(mockEventBus.emitEvent).toHaveBeenCalledTimes(1)
      expect(mockEventBus.emitEvent).toHaveBeenCalledWith(
        'workflows.definition.customized',
        expect.objectContaining({ workflowId: codeWorkflowId, codeWorkflowId, tenantId, organizationId }),
        expect.objectContaining({ tenantId, organizationId, persistent: true }),
      )
      expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'def-new', organizationId, tenantId }))
      expect(afterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(mockActionLogService.log.mock.invocationCallOrder[0])
    })

    test('updates an existing override in the approved organization', async () => {
      const existing = Object.assign(new WorkflowDefinition(), {
        id: 'existing-override',
        workflowId: codeWorkflowId,
        codeWorkflowId,
        tenantId,
        organizationId,
        deletedAt: new Date('2026-01-01'),
      })
      mockEm.findOne.mockResolvedValueOnce(existing)

      expect((await putOverride()).status).toBe(200)

      expect(mockEm.create).not.toHaveBeenCalled()
      expect(mockEm.persist).toHaveBeenCalledWith(existing)
      expect(existing).toMatchObject({ organizationId, enabled: false, deletedAt: null, updatedBy: userId })
      expect(mockActionLogService.log).toHaveBeenCalledWith(expect.objectContaining({ resourceId: existing.id }))
    })
  })

  describe.each(['customize', 'put'] as const)('%s organization isolation', (operation) => {
    test.each([false, true])('creates its own override without exposing or reviving a sibling (deleted=%s)', async (deleted) => {
      const sibling = Object.assign(new WorkflowDefinition(), {
        id: 'sibling-definition',
        workflowId: codeWorkflowId,
        workflowName: 'Private sibling workflow',
        tenantId,
        organizationId: 'sibling-org',
        definition: { steps: [], transitions: [] },
        deletedAt: deleted ? new Date('2026-01-01') : null,
        enabled: false,
      })
      const original = { ...sibling }
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) =>
        Object.entries(where).every(([key, value]) => Reflect.get(sibling, key) === value) ? sibling : null,
      )
      const context = { params: Promise.resolve({ id: `code:${codeWorkflowId}` }) }
      const request = new NextRequest(`http://localhost/api/workflows/definitions/code:${codeWorkflowId}`, {
        method: operation === 'put' ? 'PUT' : 'POST',
        ...(operation === 'put' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) } : {}),
      })
      const response = operation === 'put'
        ? await updateDefinition(request, context)
        : await customizeDefinition(request, context)
      const body = await response.json()

      expect(response.status).toBe(200)
      expect(body.data.id).toBe('def-new')
      expect(body.data.organizationId).toBe(organizationId)
      expect(sibling).toEqual(original)
      expect(mockEm.create).toHaveBeenCalledWith(WorkflowDefinition, expect.objectContaining({ tenantId, organizationId }))
      expect(mockEventBus.emitEvent).toHaveBeenCalledWith(
        'workflows.definition.customized',
        expect.objectContaining({ id: 'def-new', organizationId }),
        expect.objectContaining({ tenantId, organizationId }),
      )
    })

    test('revives only the caller organization override', async () => {
      const own = Object.assign(new WorkflowDefinition(), {
        id: 'own-definition', workflowId: codeWorkflowId, tenantId, organizationId,
        deletedAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'),
      })
      mockEm.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) =>
        Object.entries(where).every(([key, value]) => Reflect.get(own, key) === value) ? own : null,
      )
      const context = { params: Promise.resolve({ id: `code:${codeWorkflowId}` }) }
      const request = new NextRequest(`http://localhost/api/workflows/definitions/code:${codeWorkflowId}`, {
        method: operation === 'put' ? 'PUT' : 'POST',
        ...(operation === 'put' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) } : {}),
      })
      const response = operation === 'put'
        ? await updateDefinition(request, context)
        : await customizeDefinition(request, context)

      expect(response.status).toBe(200)
      expect(own.deletedAt).toBeNull()
      expect(own.organizationId).toBe(organizationId)
      expect(mockEm.create).not.toHaveBeenCalled()
    })
  })

  describe('POST /api/workflows/definitions/[id]/reset-to-code', () => {
    test('emits workflows.definition.reset_to_code after deleting override', async () => {
      const existing = new WorkflowDefinition()
      existing.id = '12222222-2222-4222-8222-222222222220'
      existing.workflowId = codeWorkflowId
      existing.tenantId = tenantId
      existing.organizationId = organizationId
      existing.codeWorkflowId = codeWorkflowId
      mockEm.findOne.mockResolvedValue(existing)

      const request = new NextRequest(
        'http://localhost/api/workflows/definitions/def-existing/reset-to-code',
        { method: 'POST' },
      )
      const response = await resetDefinitionToCode(request, {
        params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }),
      })

      expect(response.status).toBe(200)
      expect(existing.deletedAt).toBeInstanceOf(Date)
      expect(mockEm.remove).not.toHaveBeenCalled()
      expect(mockEventBus.emitEvent).toHaveBeenCalledTimes(1)
      const [eventName, payload, options] = mockEventBus.emitEvent.mock.calls[0]
      expect(eventName).toBe('workflows.definition.reset_to_code')
      expect(payload).toMatchObject({
        id: '12222222-2222-4222-8222-222222222220',
        workflowId: codeWorkflowId,
        codeWorkflowId,
        tenantId,
        organizationId,
        userId,
      })
      expect(options).toMatchObject({ tenantId, organizationId, persistent: true })
    })

    test('does not emit reset_to_code when there are active instances', async () => {
      const existing = new WorkflowDefinition()
      existing.id = '12222222-2222-4222-8222-222222222220'
      existing.workflowId = codeWorkflowId
      existing.tenantId = tenantId
      existing.organizationId = organizationId
      existing.codeWorkflowId = codeWorkflowId
      mockEm.findOne.mockResolvedValue(existing)
      mockEm.count.mockResolvedValueOnce(2)

      const request = new NextRequest(
        'http://localhost/api/workflows/definitions/def-existing/reset-to-code',
        { method: 'POST' },
      )
      const response = await resetDefinitionToCode(request, {
        params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }),
      })

      expect(response.status).toBe(409)
      expect(mockEventBus.emitEvent).not.toHaveBeenCalled()
      expect(mockEm.remove).not.toHaveBeenCalled()
    })

    test('does not throw when eventBus is not available', async () => {
      mockContainer.hasRegistration = (name: string) => ['em', 'commandBus', 'actionLogService', 'rbacService'].includes(name)
      mockContainer.resolve = jest.fn((name: string) => {
        if (name === 'em') return mockEm
        if (name === 'commandBus') return commandBus
        if (name === 'actionLogService') return mockActionLogService
        if (name === 'rbacService') return mockRbacService
        return null
      })

      const existing = new WorkflowDefinition()
      existing.id = '12222222-2222-4222-8222-222222222220'
      existing.workflowId = codeWorkflowId
      existing.tenantId = tenantId
      existing.organizationId = organizationId
      existing.codeWorkflowId = codeWorkflowId
      mockEm.findOne.mockResolvedValue(existing)

      const request = new NextRequest(
        'http://localhost/api/workflows/definitions/def-existing/reset-to-code',
        { method: 'POST' },
      )
      const response = await resetDefinitionToCode(request, {
        params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }),
      })

      expect(response.status).toBe(200)
    })
  })
})
