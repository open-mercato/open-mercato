import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createProductFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import type { AiAgentDefinition } from '../../lib/ai-agent-definition'
import type { AiToolDefinition, McpToolContext } from '../../lib/types'

const ownerFeatures = ['ai_assistant.view', 'ai_assistant.settings.manage', 'catalog.products.view', 'catalog.products.manage']
const toolsFeature = 'catalog.products.manage'
type Scope = ReturnType<typeof getTokenScope>

export async function loadRegisteredMutationRuntime() {
  const { installNextSubpathResolveHook } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')>(
    '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook',
  )
  installNextSubpathResolveHook()
  const { bootstrapFromAppRoot } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
    '@open-mercato/shared/lib/bootstrap/dynamicLoader',
  )
  await bootstrapFromAppRoot(resolveAppRoot())

  const [{ createRequestContainer }, { prepareMutation }, agents, tools, toolLoader, confirm, { NextRequest }, { AiPendingActionRepository }] = await Promise.all([
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container'),
    importFromAppRuntime<typeof import('../../lib/prepare-mutation')>('@open-mercato/ai-assistant/modules/ai_assistant/lib/prepare-mutation'),
    importFromAppRuntime<typeof import('../../lib/agent-registry')>('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry'),
    importFromAppRuntime<typeof import('../../lib/tool-registry')>('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'),
    importFromAppRuntime<typeof import('../../lib/tool-loader')>('@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-loader'),
    importFromAppRuntime<typeof import('../../api/ai/actions/[id]/confirm/route')>('@open-mercato/ai-assistant/modules/ai_assistant/api/ai/actions/[id]/confirm/route'),
    importFromAppRuntime<typeof import('next/server.js')>('next/server.js'),
    importFromAppRuntime<typeof import('../../data/repositories/AiPendingActionRepository')>(
      '@open-mercato/ai-assistant/modules/ai_assistant/data/repositories/AiPendingActionRepository',
    ),
  ])
  await toolLoader.loadAllModuleTools()
  return { createRequestContainer, prepareMutation, agents, tools, confirm: confirm.POST, NextRequest, AiPendingActionRepository }
}

type Runtime = Awaited<ReturnType<typeof loadRegisteredMutationRuntime>>

function makeSchema(suffix: string, attachmentId: string) {
  return z.object({
    title: z.string().min(1),
    quantity: z.coerce.number().int().positive(),
    unit: z.string().default('pcs'),
  }).transform((input) => ({
    ...input,
    title: `${input.title.trim()} [${input.quantity} ${input.unit}${suffix}]`,
    attachmentIds: [attachmentId],
  }))
}

type EffectiveInput = z.output<ReturnType<typeof makeSchema>>

async function insertAttachment(scope: Scope, productId: string, id: string, organizationId: string) {
  await withClient((client) => client.query(
    `insert into attachments (
      id, entity_id, record_id, organization_id, tenant_id, partition_code,
      file_name, mime_type, file_size, storage_driver, storage_path, url, created_at
    ) values ($1, 'attachments:library', $2, $3, $4, 'private',
      'approval-fixture.txt', 'text/plain', 1, 'local', $5, '/approval-fixture.txt', now())`,
    [id, productId, organizationId, scope.tenantId, `it-approval/${id}`],
  ))
}

const productResultSchema = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string(), description: z.string().nullable() })).length(1),
})

async function readProduct(request: APIRequestContext, token: string, productId: string, scope: Scope) {
  const result = await apiRequest(request, 'GET', `/api/catalog/products?id=${productId}`, { token })
  expect(result.ok(), 'read the scoped catalog product').toBe(true)
  const { items: [product] } = productResultSchema.parse(await result.json())
  const row = await withClient(async (client) => {
    const { rows } = await client.query<{ version: Date; unaffected: Record<string, unknown> }>(
      `select updated_at as version, to_jsonb(product) - 'updated_at' - 'title' as unaffected
        from catalog_products as product where id = $1 and tenant_id = $2 and organization_id = $3`,
      [productId, scope.tenantId, scope.organizationId],
    )
    expect(rows).toHaveLength(1)
    return rows[0]
  })
  return { ...product, version: row.version.toISOString(), unaffected: row.unaffected }
}

export async function createRegisteredMutationFixture(request: APIRequestContext, runtime: Runtime) {
  expect(['1', 'true']).toContain(process.env.OM_INTEGRATION_TEST)
  expect(process.env.DATABASE_URL).toBeTruthy()

  const admin = await getAuthToken(request, 'admin')
  const adminScope = getTokenScope(admin)
  const stamp = randomUUID()
  const cleanup: Array<() => unknown> = []
  const previews: EffectiveInput[] = []
  const writes: EffectiveInput[] = []
  const attachmentId = randomUUID()
  const foreignAttachmentId = randomUUID()
  const toolName = `it_registered_approval_${stamp.replaceAll('-', '')}`
  const submitted = { title: '  Approved title  ', quantity: '07' }
  const expected = { title: 'Approved title [7 pcs]', quantity: 7, unit: 'pcs', attachmentIds: [attachmentId] }

  async function deleteFixture(path: string, id: string) {
    const response = await apiRequest(request, 'DELETE', `${path}?id=${id}`, { token: admin })
    expect(response.ok() || response.status() === 404, `delete ${path} fixture: HTTP ${response.status()}`).toBe(true)
  }

  async function dispose() {
    const failures: unknown[] = []
    for (const remove of cleanup.reverse()) {
      try {
        await remove()
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw new AggregateError(failures, '[internal] Could not clean up registered mutation fixtures')
  }

  try {
    const role = await createRoleFixture(request, admin, { name: `IT approval ${stamp}` })
    cleanup.push(() => deleteFixture('/api/auth/roles', role))
    await setRoleAclFeatures(request, admin, { roleId: role, features: ownerFeatures, organizations: [adminScope.organizationId] })
    async function createActor(label: string) {
      const email = `it-approval-${label}-${stamp}@example.com`
      const password = `Qa!${randomUUID()}0a`
      const userId = await createUserFixture(request, admin, {
        email,
        password,
        organizationId: adminScope.organizationId,
        roles: [role],
      })
      cleanup.push(async () => {
        try {
          await deleteUserAclInDb(userId)
        } finally {
          await deleteFixture('/api/auth/users', userId)
        }
      })
      return getAuthToken(request, email, password)
    }
    const token = await createActor('owner')
    const scope = getTokenScope(token)

    const productId = await createProductFixture(request, admin, {
      title: `IT approval ${stamp}`,
      sku: `IT-APPROVAL-${stamp}`,
    })
    cleanup.push(() => deleteFixture('/api/catalog/products', productId))

    const foreignOrganizationId = randomUUID()
    cleanup.push(() => withClient((client) => client.query(
      'delete from attachments where id = any($1::uuid[]) and tenant_id = $2 and organization_id = any($3::uuid[]) and record_id = $4',
      [[attachmentId, foreignAttachmentId], scope.tenantId, [scope.organizationId, foreignOrganizationId], productId],
    )))
    await insertAttachment(scope, productId, attachmentId, scope.organizationId)
    await insertAttachment(scope, productId, foreignAttachmentId, foreignOrganizationId)

    cleanup.push(() => withClient(async (client) => {
      await client.query(
        `delete from notifications where tenant_id = $1 and organization_id = $2 and source_entity_id in (
          select id from ai_pending_actions where tenant_id = $1 and organization_id = $2
            and created_by_user_id = $3 and tool_name = $4
        )`,
        [scope.tenantId, scope.organizationId, scope.userId, toolName],
      )
      await client.query('delete from ai_pending_actions where tenant_id = $1 and organization_id = $2 and created_by_user_id = $3 and tool_name = $4',
        [scope.tenantId, scope.organizationId, scope.userId, toolName])
    }))

    const agent: AiAgentDefinition = {
      id: toolName,
      moduleId: 'ai_assistant',
      label: 'Registered approval fixture',
      description: 'Disposable registered approval fixture',
      systemPrompt: 'Registered approval fixture',
      executionMode: 'chat',
      mutationPolicy: 'confirm-required',
      allowedTools: [toolName],
      requiredFeatures: ['ai_assistant.view'],
    }
    cleanup.push(() => runtime.agents.resetAgentRegistryForTests())
    runtime.agents.seedAgentRegistryForTests([agent])
    cleanup.push(() => runtime.tools.unregisterMcpTool(toolName))

    const product = () => readProduct(request, token, productId, scope)
    async function updateProduct(actor: string, version: string, patch: { title: string } | { description: string }) {
      const result = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token: actor,
        headers: buildOptimisticLockHeader(version),
        data: { id: productId, ...patch },
        retryTransport: false,
      })
      expect(result.ok(), 'update the scoped fixture product').toBe(true)
    }

    function registerTool(suffix = '', selectedAttachmentId = attachmentId) {
      runtime.tools.unregisterMcpTool(toolName)
      const inputSchema = makeSchema(suffix, selectedAttachmentId)
      const tool: AiToolDefinition = {
        name: toolName,
        description: 'Updates the disposable product after approval',
        inputSchema,
        isMutation: true,
        requiredFeatures: [toolsFeature],
        loadBeforeRecord: async (input: unknown) => {
          const effective = inputSchema.parse(input)
          previews.push(effective)
          const before = await product()
          return {
            recordId: productId,
            entityType: 'catalog.product',
            recordVersion: before.version,
            before: { title: before.title },
            after: { title: effective.title },
          }
        },
        handler: async (input: unknown, context: McpToolContext) => {
          expect(context).toMatchObject({
            userId: scope.userId,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
          })
          const effective = inputSchema.parse(input)
          writes.push(effective)
          const version = context.expectedRecordVersions?.[productId]
          if (!version) throw new Error('[internal] Missing approved product version')
          await updateProduct(token, version, { title: effective.title })
          return { recordId: productId }
        },
      }
      runtime.tools.registerMcpTool(tool, { moduleId: 'ai_assistant' })
    }
    registerTool()

    async function propose() {
      const tool = runtime.tools.getToolRegistry().getTool(toolName)
      if (!tool) throw new Error('[internal] Missing registered mutation fixture tool')
      const container = await runtime.createRequestContainer()
      try {
        const { pendingAction } = await runtime.prepareMutation({ agent, tool, toolCallArgs: submitted }, {
          ...scope,
          features: ownerFeatures,
          isSuperAdmin: false,
          container,
        })
        return pendingAction.id
      } finally {
        await container.dispose()
      }
    }

    async function readAction(id: string) {
      const container = await runtime.createRequestContainer()
      try {
        const repository = new runtime.AiPendingActionRepository(container.resolve<EntityManager>('em'))
        const row = await repository.getById(id, scope)
        if (!row) throw new Error('[internal] Missing scoped pending action fixture')
        const { status, normalizedInput, idempotencyKey, fieldDiff, attachmentIds } = row
        return { status, normalizedInput, idempotencyKey, fieldDiff, attachmentIds }
      } finally {
        await container.dispose()
      }
    }

    return {
      agent, token, scope, submitted, expected, product, previews, writes, propose, readAction, dispose,
      changeSchema: () => registerTool(' v2'),
      changeAttachmentScope: () => registerTool('', foreignAttachmentId),
      async editProductAsAnotherActor() {
        const other = await createActor('editor')
        expect(getTokenScope(other).userId).not.toBe(scope.userId)
        await updateProduct(other, (await product()).version, { description: 'Changed independently after the approval preview.' })
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}
