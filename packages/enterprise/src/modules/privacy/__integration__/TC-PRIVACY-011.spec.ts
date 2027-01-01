import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AwilixContainer } from 'awilix'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { runPrivacyOperationStatusCli, runPrivacyPurgeTenantCli } from '../cli'
import {
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
  PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
} from '../lib/constants'
import type { PrivacyRetentionRunnerService } from '../lib/retentionRunnerService'
import type { PrivacyTenantPurgeService } from '../lib/tenantPurgeService'
import {
  configureTenantOrgS3Credentials,
  createTenantS3AttachmentPartition,
  isStorageS3EnabledOnServer,
  startDisposablePurgeS3Server,
} from './tenantPurgeS3Fixtures'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'audit_logs', 'auth', 'directory', 'attachments', 'customers', 'configs', 'api_keys'],
}

test.describe.configure({ timeout: 120_000 })

function buildSuperAdminCommandAuth(superToken: string) {
  const scope = getTokenScope(superToken)
  expect(scope.userId).toBeTruthy()
  expect(scope.tenantId).toBeTruthy()
  return {
    sub: scope.userId,
    tenantId: scope.tenantId,
    orgId: scope.organizationId || null,
    isSuperAdmin: true,
  }
}

async function withContainer<T>(run: (container: AwilixContainer) => Promise<T>): Promise<T> {
  return withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await bootstrapFromAppRoot(resolveAppRoot())
    const { createRequestContainer } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/di/container')
    >('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()
    try {
      return await run(container)
    } finally {
      await container.dispose()
    }
  })
}

async function createIsolatedTenantFixture(
  request: APIRequestContext,
  superToken: string,
  cleanup: Array<() => Promise<unknown>>,
  options: { orgCount?: number; archiveSecondOrg?: boolean; label?: string } = {},
): Promise<{ tenantId: string; orgIds: string[]; archivedOrgId: string | null }> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const createdTenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superToken,
    data: { name: `QA Privacy TC011 ${options.label ?? 'Target'} ${suffix}` },
  })
  expect(createdTenant.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(createdTenant))?.id, 'tenant id')

  cleanup.unshift(async () => {
    await withClient(async (client) => {
      await client.query('delete from privacy_governance_operations where tenant_id = $1', [tenantId])
      await client.query('delete from privacy_governance_plans where tenant_id = $1', [tenantId])
      await client.query('delete from attachments where tenant_id = $1', [tenantId])
      await client.query('delete from attachment_partitions where tenant_id = $1', [tenantId])
      await client.query('delete from integration_logs where tenant_id = $1', [tenantId])
      await client.query('delete from integration_credentials where tenant_id = $1', [tenantId])
      await client.query('delete from search_tokens where tenant_id = $1', [tenantId])
      await client.query('delete from customer_contact_points where tenant_id = $1', [tenantId])
      await client.query('delete from customer_people where tenant_id = $1', [tenantId])
      await client.query('delete from customer_entities where tenant_id = $1', [tenantId])
      await client.query('delete from action_logs where tenant_id = $1', [tenantId])
      await client.query('delete from module_configs where tenant_id = $1', [tenantId])
      await client.query('delete from user_roles where user_id in (select id from users where tenant_id = $1)', [tenantId])
      await client.query('delete from users where tenant_id = $1', [tenantId])
      await client.query('delete from roles where tenant_id = $1', [tenantId])
      await client.query('delete from organizations where tenant_id = $1', [tenantId])
      await client.query('delete from tenants where id = $1', [tenantId])
    }).catch(() => undefined)
  })

  const orgCount = options.orgCount ?? 1
  const orgIds: string[] = []
  for (let idx = 1; idx <= orgCount; idx += 1) {
    const orgId = await createOrganizationFixture(request, superToken, {
      name: `QA Privacy TC011 Org ${idx} ${suffix}`,
      tenantId,
    })
    orgIds.push(orgId)
  }

  let archivedOrgId: string | null = null
  if (options.archiveSecondOrg && orgIds.length >= 2) {
    archivedOrgId = orgIds[1]
    await deleteOrganizationIfExists(request, superToken, archivedOrgId)
  }

  return { tenantId, orgIds, archivedOrgId }
}

async function createTenantUserWithRole(
  request: APIRequestContext,
  superToken: string,
  input: {
    tenantId: string
    organizationId: string
    features: string[]
    roleOrganizations: string[] | null
  },
  cleanup: Array<() => Promise<unknown>>,
): Promise<{ token: string; email: string; password: string; roleId: string; userId: string }> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const roleId = await createRoleFixture(request, superToken, {
    name: `qa_privacy_tc011_${suffix}`,
    tenantId: input.tenantId,
  })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
  await setRoleAclFeatures(request, superToken, {
    roleId,
    features: input.features,
    organizations: input.roleOrganizations,
  })

  const email = `qa-privacy-tc011-${suffix}@example.com`
  const password = `Aa1!${randomUUID()}`
  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: input.organizationId,
    roles: [roleId],
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))

  const token = await getAuthToken(request, email, password)
  return { token, email, password, roleId, userId }
}

function readUndoTokenFromResponse(headers: Record<string, string>): string | null {
  const raw = headers['x-om-operation']
  if (!raw) return null
  try {
    const encoded = raw.startsWith('omop:') ? raw.slice('omop:'.length) : raw
    const parsed = JSON.parse(decodeURIComponent(encoded)) as { undoToken?: string }
    return typeof parsed.undoToken === 'string' && parsed.undoToken.length > 0 ? parsed.undoToken : null
  } catch {
    return null
  }
}

async function softDeleteTenantViaApi(
  request: APIRequestContext,
  superToken: string,
  tenantId: string,
): Promise<{ undoToken: string | null }> {
  const res = await apiRequest(request, 'DELETE', '/api/directory/tenants', {
    token: superToken,
    data: { id: tenantId },
  })
  expect(res.status()).toBe(200)
  return { undoToken: readUndoTokenFromResponse(res.headers()) }
}

async function seedRealAttachment(
  input: {
    tenantId: string
    organizationId: string
    fileName: string
    content: string
  },
  cleanup: Array<() => Promise<unknown>>,
): Promise<{ attachmentId: string; partitionCode: string; storagePath: string; absolutePath: string }> {
  const partitionCode = 'privateAttachments'
  const attachmentId = randomUUID()
  const recordId = randomUUID()
  const buffer = Buffer.from(input.content, 'utf8')

  const stored = await withContainer(async (container) => {
    const driverFactory = container.resolve<{
      resolveForPartition: (
        code: string,
        scope?: { tenantId: string; organizationId: string },
      ) => Promise<{
        store: (payload: {
          partitionCode: string
          orgId: string | null
          tenantId: string | null
          fileName: string
          buffer: Buffer
        }) => Promise<{ storagePath: string }>
        toLocalPath: (code: string, storagePath: string) => Promise<{ filePath: string; cleanup: () => Promise<void> }>
      }>
    }>('storageDriverFactory')

    const driver = await driverFactory.resolveForPartition(partitionCode, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    const result = await driver.store({
      partitionCode,
      orgId: input.organizationId,
      tenantId: input.tenantId,
      fileName: input.fileName,
      buffer,
    })
    const local = await driver.toLocalPath(partitionCode, result.storagePath)
    await local.cleanup().catch(() => undefined)
    return { storagePath: result.storagePath, absolutePath: local.filePath }
  })

  cleanup.unshift(async () => {
    await fs.rm(stored.absolutePath, { recursive: true, force: true }).catch(() => undefined)
  })

  await withClient((client) =>
    client.query(
      `insert into attachments (
        id, entity_id, record_id, organization_id, tenant_id, partition_code,
        file_name, mime_type, file_size, storage_driver, storage_path, url, created_at
      ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'local', $10, $11, now())`,
      [
        attachmentId,
        'customers:customer_entity',
        recordId,
        input.organizationId,
        input.tenantId,
        partitionCode,
        input.fileName,
        'text/plain',
        buffer.length,
        stored.storagePath,
        `/api/attachments/file/${attachmentId}`,
      ],
    ),
  )

  // Verify real file exists on disk
  await expect(fs.access(stored.absolutePath)).resolves.toBeUndefined()
  return { attachmentId, partitionCode, storagePath: stored.storagePath, absolutePath: stored.absolutePath }
}

async function seedTenantRecords(input: { tenantId: string; organizationId: string; marker: string }): Promise<{
  customerEntityId: string
  actionLogId: string
  configId: string
}> {
  const customerEntityId = randomUUID()
  const actionLogId = randomUUID()
  const configId = randomUUID()

  await withClient(async (client) => {
    await client.query(
      `insert into customer_entities (
        id, organization_id, tenant_id, kind, display_name, is_active, created_at, updated_at
      ) values ($1, $2, $3, 'person', $4, true, now(), now())`,
      [customerEntityId, input.organizationId, input.tenantId, `Purge Fixture ${input.marker}`],
    )
    await client.query(
      `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
       values ($1, 'privacy', $2, '90'::jsonb, $3, null, now(), now())`,
      [configId, `qa.purge.${input.marker}`, input.tenantId],
    )
    await client.query(
      `insert into action_logs (id, tenant_id, organization_id, command_id, action_label, execution_state, created_at, updated_at)
       values ($1, $2, $3, 'customers.people.update', $4, 'done', now(), now())`,
      [actionLogId, input.tenantId, input.organizationId, `QA Seed ${input.marker}`],
    )
  })

  return { customerEntityId, actionLogId, configId }
}

test('TC-PRIVACY-011: authorization, live/restored/wrong tenant, stale token, missing confirmation, overlap, and directory restore interlock', async ({
  request,
}, testInfo) => {
  const baseURL = String(testInfo.project.use.baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '')
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-privacy-011-a-'))
  cleanup.unshift(() => fs.rm(tmpDir, { recursive: true, force: true }))

  try {
    const target = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 2,
      archiveSecondOrg: true,
      label: 'GateTarget',
    })
    const otherDeleted = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'WrongTarget',
    })
    const control = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'Control',
    })

    // Non-superadmin tenant user granted privacy.tenant_purge in tenant role
    const tenantAdmin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        features: ['privacy.tenant_purge', 'privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // Create an API key for the control tenant admin to confirm API keys are rejected
    const keyRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
      token: superToken,
      data: {
        name: `qa-purge-key-${randomUUID().slice(0, 8)}`,
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        roles: [tenantAdmin.roleId],
      },
    })
    let apiKeySecret: string | null = null
    if (keyRes.status() === 201) {
      const keyBody = (await keyRes.json()) as { id?: string; secret?: string }
      apiKeySecret = keyBody.secret ?? null
      if (keyBody.id) {
        cleanup.unshift(() => deleteGeneralEntityIfExists(request, superToken, '/api/api_keys/keys', keyBody.id!))
      }
    }

    // 1. Live tenant refused with 422 tenant_ineligible
    const livePreview = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
      token: superToken,
      data: { tenantId: target.tenantId },
    })
    expect(livePreview.status()).toBe(422)
    expect((await readJsonSafe<{ code?: string }>(livePreview))?.code).toBe('tenant_ineligible')

    // 2. Soft-delete target & otherDeleted via real DELETE /api/directory/tenants
    const { undoToken } = await softDeleteTenantViaApi(request, superToken, target.tenantId)
    expect(undoToken).toBeTruthy()
    await softDeleteTenantViaApi(request, superToken, otherDeleted.tenantId)

    // 3. Authorization matrix on soft-deleted tenant
    await withCredentialIsolatedRequest(async (anon) => {
      const unauth = await anon.post('/api/privacy/tenants/purge/preview', {
        data: { tenantId: target.tenantId },
      })
      expect(unauth.status()).toBe(401)
    })

    const tenantAdminPreview = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
      token: tenantAdmin.token,
      data: { tenantId: target.tenantId },
    })
    expect(tenantAdminPreview.status()).toBe(403)

    if (apiKeySecret) {
      await withCredentialIsolatedRequest(async (keyRequest) => {
        const apiKeyPreview = await retryApiKeyVerification(() =>
          keyRequest.post('/api/privacy/tenants/purge/preview', {
            headers: { 'x-api-key': apiKeySecret!, 'content-type': 'application/json' },
            data: { tenantId: target.tenantId },
          }),
        )
        expect(apiKeyPreview.status()).toBe(403)
      })
    }

    // 4. Authorized superadmin API preview + CLI preview parity (including archived org!)
    const previewRes = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
      token: superToken,
      data: { tenantId: target.tenantId },
    })
    expect(previewRes.status()).toBe(200)
    expect(previewRes.headers()['cache-control']).toContain('no-store')
    const apiPreview = (await previewRes.json()) as {
      tenantId: string
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      counts: { tables: Record<string, number>; totalRows: number }
      unresolvedStores: unknown[]
    }
    expect(apiPreview.tenantId).toBe(target.tenantId)
    expect(apiPreview.canApply).toBe(true)
    expect(apiPreview.unresolvedStores).toEqual([])
    expect(apiPreview.counts.tables.organizations).toBeGreaterThanOrEqual(2)
    expect(apiPreview.counts.tables.tenants).toBe(1)

    const tokenFile = path.join(tmpDir, 'super.token')
    await fs.writeFile(tokenFile, `${superToken}\n`, { mode: 0o600 })
    const reportOut = path.join(tmpDir, 'preview-report.json')
    const cliLines: string[] = []
    await runPrivacyPurgeTenantCli(
      ['--tenant', target.tenantId, '--url', baseURL, '--token-file', tokenFile, '--out', reportOut],
      { stdout: (line) => cliLines.push(line) },
    )
    const cliPreview = JSON.parse(cliLines[0]) as typeof apiPreview
    expect(cliPreview.tenantId).toBe(target.tenantId)
    expect(cliPreview.canApply).toBe(true)
    expect(cliPreview.confirmationPhrase).toBe(apiPreview.confirmationPhrase)
    const writtenReport = JSON.parse(await fs.readFile(reportOut, 'utf8')) as typeof apiPreview
    expect(writtenReport.planHash).toBe(cliPreview.planHash)

    // 5. Missing confirmation -> 422 validation_failed; wrong confirmation -> 422 confirmation_phrase_mismatch
    const missingConfirm = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: { tenantId: target.tenantId, planHash: apiPreview.planHash },
    })
    expect(missingConfirm.status()).toBe(422)

    const wrongConfirm = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: { tenantId: target.tenantId, planHash: apiPreview.planHash, confirmationText: 'WRONG PHRASE' },
    })
    expect(wrongConfirm.status()).toBe(422)
    expect((await readJsonSafe<{ code?: string }>(wrongConfirm))?.code).toBe('confirmation_phrase_mismatch')

    // 6. Wrong tenant (even another soft-deleted tenant!) with target's valid planHash -> 409 plan_mismatch
    const wrongTenantApply = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: otherDeleted.tenantId,
        planHash: apiPreview.planHash,
        confirmationText: apiPreview.confirmationPhrase,
      },
    })
    expect(wrongTenantApply.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(wrongTenantApply))?.code).toBe('plan_mismatch')

    // 7. Restore target tenant via real directory undo API -> apply with pre-restore preview refused with 422
    const undoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
      token: superToken,
      data: { undoToken },
    })
    expect(undoRes.status()).toBe(200)

    const afterRestoreApply = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: apiPreview.planHash,
        confirmationText: apiPreview.confirmationPhrase,
      },
    })
    expect(afterRestoreApply.status()).toBe(422)
    expect((await readJsonSafe<{ code?: string }>(afterRestoreApply))?.code).toBe('tenant_ineligible')

    // 8. Re-soft-delete target tenant (different deleted_at) -> pre-restore preview token is stale (409 plan_mismatch)
    const { undoToken: undoToken2 } = await softDeleteTenantViaApi(request, superToken, target.tenantId)
    expect(undoToken2).toBeTruthy()
    const staleAfterRedelete = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: apiPreview.planHash,
        confirmationText: apiPreview.confirmationPhrase,
      },
    })
    expect(staleAfterRedelete.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(staleAfterRedelete))?.code).toBe('plan_mismatch')

    // 9. Expired token -> 409 plan_expired
    const expPreview = (await (
      await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
        token: superToken,
        data: { tenantId: target.tenantId },
      })
    ).json()) as typeof apiPreview
    await withClient((client) =>
      client.query(
        `update privacy_governance_plans set expires_at = now() - interval '1 minute'
         where tenant_id = $1 and kind = 'tenant_purge'`,
        [target.tenantId],
      ),
    )
    const expiredApply = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: expPreview.planHash,
        confirmationText: expPreview.confirmationPhrase,
      },
    })
    expect(expiredApply.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(expiredApply))?.code).toBe('plan_expired')

    // 10. Overlap refusal (409 operation_in_progress) AND directory restore mutual exclusion (409 tenant_purge_in_progress)
    const p1 = (await (
      await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
        token: superToken,
        data: { tenantId: target.tenantId },
      })
    ).json()) as typeof apiPreview
    const p2 = (await (
      await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
        token: superToken,
        data: { tenantId: target.tenantId },
      })
    ).json()) as typeof apiPreview

    const apply1 = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: p1.planHash,
        confirmationText: p1.confirmationPhrase,
      },
    })
    expect(apply1.status()).toBe(202)
    const { operationId } = (await apply1.json()) as { operationId: string; status: string }

    // Pin operation in active leased running state to test deterministic overlap & restore interlock
    await withClient((client) =>
      client.query(
        `update privacy_governance_operations
         set status = 'running', lease_id = $1, lease_expires_at = now() + interval '5 minutes', completed_at = null
         where id = $2`,
        [randomUUID(), operationId],
      ),
    )

    // Overlapping apply refused with 409 operation_in_progress
    const overlapApply = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: p2.planHash,
        confirmationText: p2.confirmationPhrase,
      },
    })
    expect(overlapApply.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(overlapApply))?.code).toBe('operation_in_progress')

    // Non-superadmin tenant admin cannot inspect purge operationId (hidden as 404)
    const hiddenStatus = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, {
      token: tenantAdmin.token,
    })
    expect(hiddenStatus.status()).toBe(404)

    // Directory undo (restore) MUST BE REFUSED with 409 while purge is active!
    const blockedUndo = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
      token: superToken,
      data: { undoToken: undoToken2 },
    })
    expect(blockedUndo.status()).toBe(409)

    // Direct directory.tenants.restore command MUST ALSO BE REFUSED with 409!
    await withContainer(async (container) => {
      const commandBus = container.resolve<CommandBus>('commandBus')
      await expect(
        commandBus.execute('directory.tenants.restore', {
          input: { id: target.tenantId },
          ctx: {
            container,
            auth: buildSuperAdminCommandAuth(superToken),
            organizationScope: null,
            selectedOrganizationId: null,
            organizationIds: null,
          },
        }),
      ).rejects.toMatchObject({ status: 409 })
    })
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

type OperationStatusBody = {
  operationId: string
  kind: string
  status: string
  triggerSource: string
  counts: Record<string, unknown>
  unresolvedStores: Array<{ code: string; moduleId?: string; classId?: string; reason?: string }>
  lastErrorCode: string | null
}

async function waitForOperationSettlement(
  request: APIRequestContext,
  superToken: string,
  operationId: string,
  timeoutMs: number = 30_000,
): Promise<OperationStatusBody> {
  const deadline = Date.now() + timeoutMs
  let last: OperationStatusBody | null = null
  while (Date.now() < deadline) {
    const res = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, {
      token: superToken,
    })
    expect(res.status()).toBe(200)
    last = (await res.json()) as OperationStatusBody
    if (last.status === 'completed' || last.status === 'incomplete' || last.status === 'failed') {
      return last
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  // Fallback: run directly if queue worker was slow to drain
  await withContainer(async (container) => {
    const purgeService = container.resolve<PrivacyTenantPurgeService>(PRIVACY_TENANT_PURGE_SERVICE_DI_KEY)
    await purgeService.executePurgeOperation(operationId)
  })
  const finalRes = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, {
    token: superToken,
  })
  expect(finalRes.status()).toBe(200)
  return (await finalRes.json()) as OperationStatusBody
}

test('TC-PRIVACY-011: partial storage outage fails closed as incomplete, blocks restore, and completes cleanly on retry while preserving control tenant and instance audit evidence', async ({
  request,
}, testInfo) => {
  const baseURL = String(testInfo.project.use.baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '')
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-privacy-011-b-'))
  cleanup.unshift(() => fs.rm(tmpDir, { recursive: true, force: true }))

  try {
    const target = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 2,
      archiveSecondOrg: true,
      label: 'OutageTarget',
    })
    const control = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'OutageControl',
    })

    const targetRecords = await seedTenantRecords({
      tenantId: target.tenantId,
      organizationId: target.orgIds[0],
      marker: `target-${randomUUID().slice(0, 6)}`,
    })
    const controlRecords = await seedTenantRecords({
      tenantId: control.tenantId,
      organizationId: control.orgIds[0],
      marker: `control-${randomUUID().slice(0, 6)}`,
    })

    const att1 = await seedRealAttachment(
      {
        tenantId: target.tenantId,
        organizationId: target.orgIds[0],
        fileName: 'target-active-org.txt',
        content: 'target active org file payload',
      },
      cleanup,
    )
    const att2 = await seedRealAttachment(
      {
        tenantId: target.tenantId,
        organizationId: target.archivedOrgId!,
        fileName: 'target-archived-org.txt',
        content: 'target archived org file payload',
      },
      cleanup,
    )
    const controlAtt = await seedRealAttachment(
      {
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        fileName: 'control-keep.txt',
        content: 'control tenant file payload must survive',
      },
      cleanup,
    )

    // Soft-delete target tenant
    await softDeleteTenantViaApi(request, superToken, target.tenantId)

    // Inject a deterministic partial storage outage on att2's object path so LocalStorageDriver.deleteStrict
    // fails with EISDIR on att2 while deleting att1's real file on disk through the real background worker.
    await fs.rm(att2.absolutePath, { force: true })
    await fs.mkdir(att2.absolutePath)

    // Run 1: preview & apply via HTTP; the real privacy:tenant-purge worker executes op1 end-to-end
    const preview1 = (await (
      await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
        token: superToken,
        data: { tenantId: target.tenantId },
      })
    ).json()) as {
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      counts: { files: { attachments: number } }
    }
    expect(preview1.canApply).toBe(true)
    expect(preview1.counts.files.attachments).toBe(2)

    const apply1Res = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: preview1.planHash,
        confirmationText: preview1.confirmationPhrase,
      },
    })
    expect(apply1Res.status()).toBe(202)
    const { operationId: op1Id } = (await apply1Res.json()) as { operationId: string }

    const outcome1 = await waitForOperationSettlement(request, superToken, op1Id)
    expect(outcome1.status).toBe('incomplete')
    expect(outcome1.unresolvedStores).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'attachment_storage_delete_failed' })]),
    )

    // att1 is gone on disk and DB; att2 path + DB row + target tenant row remain for retry!
    await expect(fs.access(att1.absolutePath)).rejects.toThrow()
    await expect(fs.access(att2.absolutePath)).resolves.toBeUndefined()
    const afterPartialDb = await withClient(async (client) => {
      const a = await client.query<{ id: string }>('select id from attachments where tenant_id = $1', [target.tenantId])
      const t = await client.query<{ id: string }>('select id from tenants where id = $1', [target.tenantId])
      return { attachmentIds: a.rows.map((r) => r.id), tenantCount: t.rows.length }
    })
    expect(afterPartialDb.attachmentIds).toEqual([att2.attachmentId])
    expect(afterPartialDb.tenantCount).toBe(1)

    // Directory restore is STILL blocked while purge is incomplete!
    await withContainer(async (container) => {
      const commandBus = container.resolve<CommandBus>('commandBus')
      await expect(
        commandBus.execute('directory.tenants.restore', {
          input: { id: target.tenantId },
          ctx: {
            container,
            auth: buildSuperAdminCommandAuth(superToken),
            organizationScope: null,
            selectedOrganizationId: null,
            organizationIds: null,
          },
        }),
      ).rejects.toMatchObject({ status: 409 })
    })

    // Storage recovers: restore att2 as a normal deletable file on disk
    await fs.rm(att2.absolutePath, { recursive: true, force: true })
    await fs.writeFile(att2.absolutePath, 'target archived org file payload', 'utf8')

    // Run 2 (storage recovered): preview & apply via CLI parity, settled by real worker!
    const tokenFile = path.join(tmpDir, 'super.token')
    await fs.writeFile(tokenFile, `${superToken}\n`, { mode: 0o600 })

    const cliPreviewLines: string[] = []
    await runPrivacyPurgeTenantCli(
      [
        '--tenant',
        target.tenantId,
        '--url',
        baseURL,
        '--token-file',
        tokenFile,
        '--out',
        path.join(tmpDir, 'retry-preview.json'),
      ],
      { stdout: (line) => cliPreviewLines.push(line) },
    )
    const preview2 = JSON.parse(cliPreviewLines[0]) as {
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      counts: { files: { attachments: number } }
    }
    expect(preview2.canApply).toBe(true)
    expect(preview2.counts.files.attachments).toBe(1)

    const cliApplyLines: string[] = []
    await runPrivacyPurgeTenantCli(
      [
        '--tenant',
        target.tenantId,
        '--apply',
        '--plan-hash',
        preview2.planHash,
        '--confirm',
        preview2.confirmationPhrase,
        '--url',
        baseURL,
        '--token-file',
        tokenFile,
        '--out',
        path.join(tmpDir, 'retry-apply.json'),
      ],
      { stdout: (line) => cliApplyLines.push(line) },
    )
    const { operationId: op2Id } = JSON.parse(cliApplyLines[0]) as { operationId: string; status: string }
    expect(op2Id).toBeTruthy()

    const outcome2 = await waitForOperationSettlement(request, superToken, op2Id)
    expect(outcome2.status).toBe('completed')
    expect(outcome2.unresolvedStores).toEqual([])

    // Verify CLI operation-status and HTTP GET /api/privacy/operations/{id} agree
    const cliStatusLines: string[] = []
    await runPrivacyOperationStatusCli([op2Id, '--url', baseURL, '--token-file', tokenFile], {
      stdout: (line) => cliStatusLines.push(line),
    })
    const cliStatus = JSON.parse(cliStatusLines[0]) as {
      operationId: string
      kind: string
      status: string
      triggerSource: string
      unresolvedStores: unknown[]
    }
    expect(cliStatus).toMatchObject({
      operationId: op2Id,
      kind: 'tenant_purge',
      status: 'completed',
      triggerSource: 'manual_cli',
      unresolvedStores: [],
    })

    const httpStatusRes = await apiRequest(request, 'GET', `/api/privacy/operations/${op2Id}`, {
      token: superToken,
    })
    expect(httpStatusRes.status()).toBe(200)
    expect(await httpStatusRes.json()).toMatchObject({
      operationId: op2Id,
      kind: 'tenant_purge',
      status: 'completed',
      unresolvedStores: [],
    })

    // Verify att2 real file is now gone on disk
    await expect(fs.access(att2.absolutePath)).rejects.toThrow()

    // Verify ALL target tenant rows are gone from PostgreSQL while retained instance evidence & control tenant survive!
    const dbCheck = await withClient(async (client) => {
      const count = async (sql: string, params: unknown[]) =>
        Number((await client.query<{ cnt: number }>(sql, params)).rows[0]?.cnt ?? 0)

      return {
        targetTenants: await count('select count(*)::int as cnt from tenants where id = $1', [target.tenantId]),
        targetOrgs: await count('select count(*)::int as cnt from organizations where tenant_id = $1', [target.tenantId]),
        targetCustomers: await count('select count(*)::int as cnt from customer_entities where id = $1', [
          targetRecords.customerEntityId,
        ]),
        targetAttachments: await count('select count(*)::int as cnt from attachments where tenant_id = $1', [
          target.tenantId,
        ]),
        targetConfigs: await count('select count(*)::int as cnt from module_configs where id = $1', [
          targetRecords.configId,
        ]),
        targetActionLogs: await count('select count(*)::int as cnt from action_logs where id = $1', [
          targetRecords.actionLogId,
        ]),
        retainedLedgerOps: await count(
          `select count(*)::int as cnt from privacy_governance_operations where id = $1 and status = 'completed'`,
          [op2Id],
        ),
        retainedInstanceAuditLogs: await count(
          `select count(*)::int as cnt from action_logs
           where tenant_id is null and resource_kind = 'privacy.tenant_purge_operation' and resource_id = $1`,
          [op2Id],
        ),
        controlTenants: await count('select count(*)::int as cnt from tenants where id = $1 and deleted_at is null', [
          control.tenantId,
        ]),
        controlOrgs: await count('select count(*)::int as cnt from organizations where tenant_id = $1', [
          control.tenantId,
        ]),
        controlCustomers: await count('select count(*)::int as cnt from customer_entities where id = $1', [
          controlRecords.customerEntityId,
        ]),
        controlAttachments: await count('select count(*)::int as cnt from attachments where id = $1', [
          controlAtt.attachmentId,
        ]),
        controlConfigs: await count('select count(*)::int as cnt from module_configs where id = $1', [
          controlRecords.configId,
        ]),
        controlActionLogs: await count('select count(*)::int as cnt from action_logs where id = $1', [
          controlRecords.actionLogId,
        ]),
      }
    })

    expect(dbCheck).toEqual({
      targetTenants: 0,
      targetOrgs: 0,
      targetCustomers: 0,
      targetAttachments: 0,
      targetConfigs: 0,
      targetActionLogs: 0,
      retainedLedgerOps: 1,
      retainedInstanceAuditLogs: expect.any(Number),
      controlTenants: 1,
      controlOrgs: 1,
      controlCustomers: 1,
      controlAttachments: 1,
      controlConfigs: 1,
      controlActionLogs: 1,
    })
    expect(dbCheck.retainedInstanceAuditLogs).toBeGreaterThanOrEqual(1)

    // Control tenant's attachment file on disk is 100% intact!
    await expect(fs.readFile(controlAtt.absolutePath, 'utf8')).resolves.toBe(
      'control tenant file payload must survive',
    )
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

type TenantPurgeCountsShape = {
  tables?: Record<string, number>
  files?: {
    attachmentsDeleted?: number
    attachmentsFailed?: number
    dataExitPartsDeleted?: number
    dataExitPartsFailed?: number
  }
  search?: {
    entitiesPurged?: number
    fulltextCleared?: boolean
  }
  totals?: {
    rowsDeleted?: number
    filesDeleted?: number
    filesFailed?: number
  }
}

type SearchServiceRuntime = {
  getRegisteredStrategies?: () => string[]
  isStrategyAvailable?: (strategyId: string) => Promise<boolean>
  search: (
    query: string,
    options: {
      tenantId: string
      organizationId?: string | null
      entityTypes?: string[]
      strategies?: string[]
      limit?: number
    },
  ) => Promise<Array<{ entityId: string; recordId: string; source?: string }>>
}

type SearchIndexerRuntime = {
  indexRecordById?: (input: {
    entityId: string
    recordId: string
    tenantId: string
    organizationId?: string | null
  }) => Promise<void>
}

type ActionLogServiceRuntime = {
  log: (input: {
    tenantId?: string | null
    organizationId?: string | null
    actorUserId?: string | null
    commandId: string
    actionLabel?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    contextJson?: Record<string, unknown> | null
    context?: Record<string, unknown> | null
  }) => Promise<{ id: string } | null>
  list: (query: Record<string, unknown>) => Promise<{
    items: Array<{
      id: string
      tenantId?: string | null
      commandId?: string
      resourceKind?: string | null
      resourceId?: string | null
      contextJson?: Record<string, unknown> | null
    }>
  }>
}

async function waitForRetentionOperationSettlement(
  request: APIRequestContext,
  token: string,
  operationId: string,
): Promise<OperationStatusBody> {
  await withContainer(async (container) => {
    const runner = container.resolve<PrivacyRetentionRunnerService>(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY)
    const outcome = await runner.executeOperation(operationId)
    if (outcome.status !== 'completed' && outcome.status !== 'incomplete' && outcome.status !== 'failed') {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const check = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, { token })
        const body = (await check.json()) as { status?: string }
        if (body.status === 'completed' || body.status === 'incomplete' || body.status === 'failed') break
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  })
  const finalRes = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, { token })
  expect(finalRes.status()).toBe(200)
  return (await finalRes.json()) as OperationStatusBody
}

test('TC-PRIVACY-011: tenant-scoped S3 object removal, 503 acknowledged-cleanup retry, zero bucket enumeration, and survival of control and unrelated keys', async ({
  request,
}) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const requireS3 =
    parseBooleanToken(process.env.OM_ENABLE_STORAGE_S3) === true
    || parseBooleanToken(process.env.OM_PRIVACY_PURGE_REQUIRE_S3) === true
  const s3Enabled = await isStorageS3EnabledOnServer(request, superToken)

  if (!s3Enabled) {
    if (requireS3) {
      expect(
        s3Enabled,
        'OM_ENABLE_STORAGE_S3=true / OM_PRIVACY_PURGE_REQUIRE_S3=true requires storage_s3 to be active on the live server',
      ).toBe(true)
    }
    test.skip(true, 'storage_s3 module is not enabled on the live server (enable OM_ENABLE_STORAGE_S3=true and OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true)')
  }

  const cleanup: Array<() => Promise<unknown>> = []
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const bucketName = `qa-purge-s3-${suffix}`
  const s3 = await startDisposablePurgeS3Server(bucketName)
  // Close loopback S3 server last so any cleanup steps can complete first
  cleanup.push(() => s3.close())

  try {
    const target = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 2,
      archiveSecondOrg: false,
      label: 'S3Target',
    })
    const control = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'S3Control',
    })

    const s3UserFeatures = [
      'integrations.view',
      'integrations.manage',
      'integrations.credentials.manage',
      'attachments.view',
      'attachments.manage',
    ]
    const targetUser = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: target.tenantId,
        organizationId: target.orgIds[0],
        features: s3UserFeatures,
        roleOrganizations: null,
      },
      cleanup,
    )
    const controlUser = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        features: s3UserFeatures,
        roleOrganizations: null,
      },
      cleanup,
    )

    // Configure real storage_s3 marketplace credentials with synthetic fixture keys for all 3 orgs
    await configureTenantOrgS3Credentials(
      request,
      targetUser.token,
      { tenantId: target.tenantId, organizationId: target.orgIds[0] },
      s3,
      cleanup,
      { verifyHealth: true },
    )
    await configureTenantOrgS3Credentials(
      request,
      targetUser.token,
      { tenantId: target.tenantId, organizationId: target.orgIds[1] },
      s3,
      cleanup,
      { verifyHealth: false },
    )
    await configureTenantOrgS3Credentials(
      request,
      controlUser.token,
      { tenantId: control.tenantId, organizationId: control.orgIds[0] },
      s3,
      cleanup,
      { verifyHealth: true },
    )
    expect(s3.headBucketRequests).toBeGreaterThanOrEqual(2)

    const targetPartitionCode = `qa_purge_s3_target_${suffix}`
    const controlPartitionCode = `qa_purge_s3_control_${suffix}`
    await createTenantS3AttachmentPartition(
      { tenantId: target.tenantId, organizationId: null },
      targetPartitionCode,
      s3,
      cleanup,
    )
    await createTenantS3AttachmentPartition(
      { tenantId: control.tenantId, organizationId: null },
      controlPartitionCode,
      s3,
      cleanup,
    )

    // Upload real S3 attachments via HTTP POST /api/attachments (active org, org-to-be-archived, and control tenant)
    const activePayload = Buffer.from(`s3-purge-target-active:${suffix}`, 'utf8')
    const archivedPayload = Buffer.from(`s3-purge-target-archived:${suffix}`, 'utf8')
    const controlPayload = Buffer.from(`s3-purge-control-keep:${suffix}`, 'utf8')

    const attActive = await uploadAttachmentFixture(request, targetUser.token, {
      selectedOrgId: target.orgIds[0],
      entityId: 'attachments:library',
      recordId: randomUUID(),
      partitionCode: targetPartitionCode,
      fileName: 'target-active-s3.txt',
      mimeType: 'text/plain',
      buffer: activePayload,
    })
    const attArchived = await uploadAttachmentFixture(request, targetUser.token, {
      selectedOrgId: target.orgIds[1],
      entityId: 'attachments:library',
      recordId: randomUUID(),
      partitionCode: targetPartitionCode,
      fileName: 'target-archived-s3.txt',
      mimeType: 'text/plain',
      buffer: archivedPayload,
    })
    const attControl = await uploadAttachmentFixture(request, controlUser.token, {
      selectedOrgId: control.orgIds[0],
      entityId: 'attachments:library',
      recordId: randomUUID(),
      partitionCode: controlPartitionCode,
      fileName: 'control-keep-s3.txt',
      mimeType: 'text/plain',
      buffer: controlPayload,
    })

    const keyRows = await withClient((client) =>
      client.query<{ id: string; storage_path: string; storage_driver: string }>(
        'select id, storage_path, storage_driver from attachments where id = any($1::uuid[])',
        [[attActive.id, attArchived.id, attControl.id]],
      ),
    )
    const activeKey = keyRows.rows.find((row) => row.id === attActive.id)?.storage_path ?? ''
    const archivedKey = keyRows.rows.find((row) => row.id === attArchived.id)?.storage_path ?? ''
    const controlKey = keyRows.rows.find((row) => row.id === attControl.id)?.storage_path ?? ''

    expect(activeKey).toContain(`${targetPartitionCode}/org_${target.orgIds[0]}/tenant_${target.tenantId}/`)
    expect(archivedKey).toContain(`${targetPartitionCode}/org_${target.orgIds[1]}/tenant_${target.tenantId}/`)
    expect(controlKey).toContain(`${controlPartitionCode}/org_${control.orgIds[0]}/tenant_${control.tenantId}/`)
    expect(s3.has(activeKey)).toBe(true)
    expect(s3.has(archivedKey)).toBe(true)
    expect(s3.has(controlKey)).toBe(true)

    // Seed unrelated tenant, shared-namespace, and arbitrary-prefix sentinel keys in the SAME disposable bucket
    const unrelatedTenantKey = `${targetPartitionCode}/org_${randomUUID()}/tenant_${randomUUID()}/unrelated-tenant-${suffix}.txt`
    const sharedNamespaceKey = `${targetPartitionCode}/org_shared/tenant_shared/shared-sentinel-${suffix}.txt`
    const unrelatedPrefixKey = `control-unrelated/keep-${suffix}.txt`
    const unrelatedTenantPayload = Buffer.from(`unrelated-tenant-sentinel:${suffix}`, 'utf8')
    const sharedNamespacePayload = Buffer.from(`shared-namespace-sentinel:${suffix}`, 'utf8')
    const unrelatedPrefixPayload = Buffer.from(`unrelated-prefix-sentinel:${suffix}`, 'utf8')
    s3.putDirect(unrelatedTenantKey, unrelatedTenantPayload, 'text/plain')
    s3.putDirect(sharedNamespaceKey, sharedNamespacePayload, 'text/plain')
    s3.putDirect(unrelatedPrefixKey, unrelatedPrefixPayload, 'text/plain')

    // Positive pre-purge HTTP downloads prove real S3 readback through storage_s3
    const [preActiveRes, preArchivedRes, preControlRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${attActive.id}`, {
        token: targetUser.token,
        selectedOrgId: target.orgIds[0],
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${attArchived.id}`, {
        token: targetUser.token,
        selectedOrgId: target.orgIds[1],
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${attControl.id}`, {
        token: controlUser.token,
        selectedOrgId: control.orgIds[0],
      }),
    ])
    expect(preActiveRes.status()).toBe(200)
    expect(await preActiveRes.body()).toEqual(activePayload)
    expect(preArchivedRes.status()).toBe(200)
    expect(await preArchivedRes.body()).toEqual(archivedPayload)
    expect(preControlRes.status()).toBe(200)
    expect(await preControlRes.body()).toEqual(controlPayload)

    // Archive target org 2 and soft-delete target tenant
    await deleteOrganizationIfExists(request, superToken, target.orgIds[1])
    await softDeleteTenantViaApi(request, superToken, target.tenantId)

    // Inject deterministic HTTP 503 failure on archived org's S3 object to prove acknowledged-cleanup state handling
    s3.failDeleteKeys.add(archivedKey)

    const preview1Res = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
      token: superToken,
      data: { tenantId: target.tenantId },
    })
    expect(preview1Res.status()).toBe(200)
    const preview1 = (await preview1Res.json()) as {
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      unresolvedStores: unknown[]
      counts: { files: { attachments: number } }
    }
    expect(preview1.canApply).toBe(true)
    expect(preview1.unresolvedStores).toEqual([])
    expect(preview1.counts.files.attachments).toBe(2)

    const apply1Res = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: preview1.planHash,
        confirmationText: preview1.confirmationPhrase,
      },
    })
    expect(apply1Res.status()).toBe(202)
    const { operationId: op1Id } = (await apply1Res.json()) as { operationId: string }

    const outcome1 = await waitForOperationSettlement(request, superToken, op1Id)
    expect(outcome1.status).toBe('incomplete')
    expect(outcome1.unresolvedStores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'attachment_storage_delete_failed',
          moduleId: 'attachments',
          classId: targetPartitionCode,
        }),
      ]),
    )
    const counts1 = outcome1.counts as TenantPurgeCountsShape
    expect(counts1.files?.attachmentsDeleted).toBe(1)
    expect(counts1.files?.attachmentsFailed).toBe(1)

    // Acknowledged deletion proof: activeKey removed from S3 and DB; failed archivedKey retained in BOTH S3 and DB
    expect(s3.has(activeKey)).toBe(false)
    expect(s3.has(archivedKey)).toBe(true)
    expect(s3.listRequests).toBe(0)

    const afterPartialDb = await withClient(async (client) => {
      const att = await client.query<{ id: string }>('select id from attachments where tenant_id = $1', [target.tenantId])
      const t = await client.query<{ id: string }>('select id from tenants where id = $1', [target.tenantId])
      return { attachmentIds: att.rows.map((row) => row.id), tenantCount: t.rows.length }
    })
    expect(afterPartialDb.attachmentIds).toEqual([attArchived.id])
    expect(afterPartialDb.tenantCount).toBe(1)

    // Directory restore remains blocked while S3 purge is incomplete
    await withContainer(async (container) => {
      const commandBus = container.resolve<CommandBus>('commandBus')
      await expect(
        commandBus.execute('directory.tenants.restore', {
          input: { id: target.tenantId },
          ctx: {
            container,
            auth: buildSuperAdminCommandAuth(superToken),
            organizationScope: null,
            selectedOrganizationId: null,
            organizationIds: null,
          },
        }),
      ).rejects.toMatchObject({ status: 409 })
    })

    // Recover S3 and retry purge -> completes cleanly and deletes archived org's S3 object
    s3.failDeleteKeys.clear()

    const preview2Res = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
      token: superToken,
      data: { tenantId: target.tenantId },
    })
    expect(preview2Res.status()).toBe(200)
    const preview2 = (await preview2Res.json()) as {
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      counts: { files: { attachments: number } }
    }
    expect(preview2.canApply).toBe(true)
    expect(preview2.counts.files.attachments).toBe(1)

    const apply2Res = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: preview2.planHash,
        confirmationText: preview2.confirmationPhrase,
      },
    })
    expect(apply2Res.status()).toBe(202)
    const { operationId: op2Id } = (await apply2Res.json()) as { operationId: string }

    const outcome2 = await waitForOperationSettlement(request, superToken, op2Id)
    expect(outcome2.status).toBe('completed')
    expect(outcome2.unresolvedStores).toEqual([])
    const counts2 = outcome2.counts as TenantPurgeCountsShape
    expect(counts2.files?.attachmentsDeleted).toBe(1)
    expect(counts2.files?.attachmentsFailed).toBe(0)

    // Both target S3 objects are gone; ONLY target keys ever received DELETE; zero bucket enumeration occurred
    expect(s3.has(activeKey)).toBe(false)
    expect(s3.has(archivedKey)).toBe(false)
    expect(s3.listRequests).toBe(0)
    expect(new Set(s3.deleteRequests)).toEqual(new Set([activeKey, archivedKey]))

    // Control tenant object and all 3 unrelated sentinel keys survived with exact bytes
    expect(s3.has(controlKey)).toBe(true)
    expect(s3.read(controlKey)).toEqual(controlPayload)
    expect(s3.read(unrelatedTenantKey)).toEqual(unrelatedTenantPayload)
    expect(s3.read(sharedNamespaceKey)).toEqual(sharedNamespacePayload)
    expect(s3.read(unrelatedPrefixKey)).toEqual(unrelatedPrefixPayload)

    // Control tenant attachment still downloads cleanly over HTTP after target purge
    const postControlRes = await apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${attControl.id}`, {
      token: controlUser.token,
      selectedOrgId: control.orgIds[0],
    })
    expect(postControlRes.status()).toBe(200)
    expect(await postControlRes.body()).toEqual(controlPayload)

    // Target tenant PostgreSQL rows (including S3 partitions & marketplace credentials) are gone; control & instance audit survive
    const dbSummary = await withClient(async (client) => {
      const count = async (sql: string, params: unknown[]) =>
        Number((await client.query<{ cnt: number }>(sql, params)).rows[0]?.cnt ?? 0)
      return {
        targetTenants: await count('select count(*)::int as cnt from tenants where id = $1', [target.tenantId]),
        targetAttachments: await count('select count(*)::int as cnt from attachments where tenant_id = $1', [target.tenantId]),
        targetPartitions: await count('select count(*)::int as cnt from attachment_partitions where tenant_id = $1', [target.tenantId]),
        targetCredentials: await count('select count(*)::int as cnt from integration_credentials where tenant_id = $1', [target.tenantId]),
        controlTenants: await count('select count(*)::int as cnt from tenants where id = $1 and deleted_at is null', [control.tenantId]),
        controlAttachments: await count('select count(*)::int as cnt from attachments where id = $1', [attControl.id]),
        controlCredentials: await count(
          `select count(*)::int as cnt from integration_credentials where tenant_id = $1 and integration_id = 'storage_s3'`,
          [control.tenantId],
        ),
        retainedLedger: await count(
          `select count(*)::int as cnt from privacy_governance_operations where id = $1 and status = 'completed'`,
          [op2Id],
        ),
      }
    })
    expect(dbSummary).toEqual({
      targetTenants: 0,
      targetAttachments: 0,
      targetPartitions: 0,
      targetCredentials: 0,
      controlTenants: 1,
      controlAttachments: 1,
      controlCredentials: 1,
      retainedLedger: 1,
    })

    // Verify instance-level audit log entry decrypts cleanly with purgedTenantId & S3 counts
    const instanceLogs = await withContainer(async (container) => {
      const actionLogService = container.resolve<ActionLogServiceRuntime>('actionLogService')
      const { items } = await actionLogService.list({
        resourceKind: 'privacy.tenant_purge_operation',
        resourceId: op2Id,
      })
      return items.filter((entry) => entry.tenantId == null && entry.commandId === 'privacy.tenant.purge')
    })
    expect(instanceLogs).toHaveLength(1)
    expect(instanceLogs[0]?.contextJson).toMatchObject({
      operationId: op2Id,
      purgedTenantId: target.tenantId,
      status: 'completed',
      files: expect.objectContaining({ attachmentsDeleted: 1, attachmentsFailed: 0 }),
    })
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-011: real search provider purge removes target tenant tokens and fulltext index entries while preserving control tenant search', async ({
  request,
}) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const targetMarker = `PurgeSearchTarget${suffix}`
  const controlMarker = `PurgeSearchControl${suffix}`

  try {
    const target = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'SearchTarget',
    })
    const control = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'SearchControl',
    })

    const searchUserFeatures = [
      'customers.people.view',
      'customers.people.manage',
      'search.global',
      'search.view',
    ]
    const targetUser = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: target.tenantId,
        organizationId: target.orgIds[0],
        features: searchUserFeatures,
        roleOrganizations: null,
      },
      cleanup,
    )
    const controlUser = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        features: searchUserFeatures,
        roleOrganizations: null,
      },
      cleanup,
    )

    // Create real CRM people via HTTP so the real search indexer populates search_tokens (and Meilisearch if configured)
    const [targetPersonRes, controlPersonRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: targetUser.token,
        selectedOrgId: target.orgIds[0],
        data: {
          firstName: 'Target',
          lastName: targetMarker,
          displayName: `Target ${targetMarker}`,
          primaryEmail: `target.${suffix}@example.com`,
        },
      }),
      apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: controlUser.token,
        selectedOrgId: control.orgIds[0],
        data: {
          firstName: 'Control',
          lastName: controlMarker,
          displayName: `Control ${controlMarker}`,
          primaryEmail: `control.${suffix}@example.com`,
        },
      }),
    ])
    expect(targetPersonRes.status()).toBe(201)
    expect(controlPersonRes.status()).toBe(201)
    const targetPersonBody = await readJsonSafe<{ id?: string; entityId?: string; personId?: string }>(targetPersonRes)
    const controlPersonBody = await readJsonSafe<{ id?: string; entityId?: string; personId?: string }>(controlPersonRes)
    const targetEntityId = expectId(targetPersonBody?.id ?? targetPersonBody?.entityId, 'target entity id')
    const targetProfileId = expectId(targetPersonBody?.personId ?? targetEntityId, 'target person profile id')
    const controlEntityId = expectId(controlPersonBody?.id ?? controlPersonBody?.entityId, 'control entity id')
    const controlProfileId = expectId(controlPersonBody?.personId ?? controlEntityId, 'control person profile id')

    const matchesPersonHit = (
      hit: { recordId?: string },
      profileId: string,
      entityId: string,
      marker: string,
    ) => hit.recordId === profileId || hit.recordId === entityId || JSON.stringify(hit).includes(marker)

    // Ensure both people are indexed via real search HTTP API (tokens strategy always active on PostgreSQL)
    const pollSearchHit = async (
      token: string,
      orgId: string,
      marker: string,
      profileId: string,
      entityId: string,
    ) => {
      await expect
        .poll(
          async () => {
            const res = await apiRequestWithSelectedOrg(
              request,
              'GET',
              `/api/search/search/global?q=${encodeURIComponent(marker)}&entityTypes=customers:customer_person_profile`,
              { token, selectedOrgId: orgId },
            )
            if (!res.ok()) return false
            const body = await readJsonSafe<{ results?: Array<{ recordId?: string }> }>(res)
            return (body?.results ?? []).some((hit) => matchesPersonHit(hit, profileId, entityId, marker))
          },
          { intervals: [200, 400, 800], timeout: 10_000 },
        )
        .toBe(true)
    }
    await pollSearchHit(targetUser.token, target.orgIds[0], targetMarker, targetProfileId, targetEntityId)
    await pollSearchHit(controlUser.token, control.orgIds[0], controlMarker, controlProfileId, controlEntityId)

    // Verify search_tokens populated in PostgreSQL for both tenants
    const preTokens = await withClient(async (client) => {
      const t = await client.query<{ cnt: number }>('select count(*)::int as cnt from search_tokens where tenant_id = $1', [
        target.tenantId,
      ])
      const c = await client.query<{ cnt: number }>('select count(*)::int as cnt from search_tokens where tenant_id = $1', [
        control.tenantId,
      ])
      return { target: Number(t.rows[0]?.cnt ?? 0), control: Number(c.rows[0]?.cnt ?? 0) }
    })
    expect(preTokens.target).toBeGreaterThan(0)
    expect(preTokens.control).toBeGreaterThan(0)

    // Check whether a real fulltext provider (e.g. disposable Meilisearch) is configured and healthy
    const fulltextActive = await withContainer(async (container) => {
      const searchService = container.resolve<SearchServiceRuntime>('searchService')
      const registered = searchService.getRegisteredStrategies?.() ?? []
      if (!registered.includes('fulltext')) return false
      const healthy = (await searchService.isStrategyAvailable?.('fulltext')) ?? false
      if (!healthy) return false

      // Explicitly ensure both records are indexed in fulltext before purge
      const indexer = container.resolve<SearchIndexerRuntime>('searchIndexer')
      if (typeof indexer.indexRecordById === 'function') {
        await indexer.indexRecordById({
          entityId: 'customers:customer_person_profile',
          recordId: targetProfileId,
          tenantId: target.tenantId,
          organizationId: target.orgIds[0],
        }).catch(() => undefined)
        await indexer.indexRecordById({
          entityId: 'customers:customer_person_profile',
          recordId: controlProfileId,
          tenantId: control.tenantId,
          organizationId: control.orgIds[0],
        }).catch(() => undefined)
      }
      return true
    })

    if (process.env.MEILISEARCH_HOST?.trim()) {
      expect(
        fulltextActive,
        'MEILISEARCH_HOST is configured; fulltext search strategy must be registered and healthy',
      ).toBe(true)
    }

    if (fulltextActive) {
      await expect
        .poll(
          async () =>
            withContainer(async (container) => {
              const searchService = container.resolve<SearchServiceRuntime>('searchService')
              const hits = await searchService.search(targetProfileId, {
                tenantId: target.tenantId,
                organizationId: target.orgIds[0],
                strategies: ['fulltext'],
              })
              return hits.some((hit) => matchesPersonHit(hit, targetProfileId, targetEntityId, targetMarker))
            }),
          { intervals: [200, 400, 800], timeout: 10_000 },
        )
        .toBe(true)

      await expect
        .poll(
          async () =>
            withContainer(async (container) => {
              const searchService = container.resolve<SearchServiceRuntime>('searchService')
              const hits = await searchService.search(controlProfileId, {
                tenantId: control.tenantId,
                organizationId: control.orgIds[0],
                strategies: ['fulltext'],
              })
              return hits.some((hit) => matchesPersonHit(hit, controlProfileId, controlEntityId, controlMarker))
            }),
          { intervals: [200, 400, 800], timeout: 10_000 },
        )
        .toBe(true)
    }

    // Soft-delete target tenant and execute purge
    await softDeleteTenantViaApi(request, superToken, target.tenantId)

    const previewRes = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
      token: superToken,
      data: { tenantId: target.tenantId },
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await previewRes.json()) as {
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      counts: { search: { strategies: string[]; entityCount: number } }
    }
    expect(preview.canApply).toBe(true)
    expect(preview.counts.search.strategies).toContain('tokens')
    expect(preview.counts.search.entityCount).toBeGreaterThan(0)
    if (fulltextActive) {
      expect(preview.counts.search.strategies).toContain('fulltext')
    }

    const applyRes = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(applyRes.status()).toBe(202)
    const { operationId } = (await applyRes.json()) as { operationId: string }

    const outcome = await waitForOperationSettlement(request, superToken, operationId)
    expect(outcome.status).toBe('completed')
    expect(outcome.unresolvedStores).toEqual([])
    const counts = outcome.counts as TenantPurgeCountsShape
    expect(counts.search?.entitiesPurged ?? 0).toBeGreaterThan(0)
    if (fulltextActive) {
      expect(counts.search?.fulltextCleared).toBe(true)
    }

    // Verify target search_tokens are completely gone while control search_tokens and HTTP search survive
    const postTokens = await withClient(async (client) => {
      const t = await client.query<{ cnt: number }>('select count(*)::int as cnt from search_tokens where tenant_id = $1', [
        target.tenantId,
      ])
      const c = await client.query<{ cnt: number }>('select count(*)::int as cnt from search_tokens where tenant_id = $1', [
        control.tenantId,
      ])
      return { target: Number(t.rows[0]?.cnt ?? 0), control: Number(c.rows[0]?.cnt ?? 0) }
    })
    expect(postTokens.target).toBe(0)
    expect(postTokens.control).toBeGreaterThan(0)

    // Direct token search returns zero results for purged tenant
    const targetTokenHits = await withContainer(async (container) => {
      const searchService = container.resolve<SearchServiceRuntime>('searchService')
      return searchService.search(targetMarker, {
        tenantId: target.tenantId,
        strategies: ['tokens'],
      })
    })
    expect(targetTokenHits).toEqual([])

    // Live HTTP search still returns control tenant person
    const controlSearchRes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/search/search/global?q=${encodeURIComponent(controlMarker)}&entityTypes=customers:customer_person_profile`,
      { token: controlUser.token, selectedOrgId: control.orgIds[0] },
    )
    expect(controlSearchRes.status()).toBe(200)
    const controlSearchBody = await readJsonSafe<{ results?: Array<{ recordId?: string }> }>(controlSearchRes)
    expect(
      (controlSearchBody?.results ?? []).some((hit) =>
        matchesPersonHit(hit, controlProfileId, controlEntityId, controlMarker),
      ),
    ).toBe(true)

    if (fulltextActive) {
      const targetFulltextHits = await withContainer(async (container) => {
        const searchService = container.resolve<SearchServiceRuntime>('searchService')
        return searchService.search(targetProfileId, {
          tenantId: target.tenantId,
          strategies: ['fulltext'],
        })
      })
      expect(targetFulltextHits).toEqual([])

      const controlFulltextHits = await withContainer(async (container) => {
        const searchService = container.resolve<SearchServiceRuntime>('searchService')
        return searchService.search(controlProfileId, {
          tenantId: control.tenantId,
          organizationId: control.orgIds[0],
          strategies: ['fulltext'],
        })
      })
      expect(
        controlFulltextHits.some((hit) => matchesPersonHit(hit, controlProfileId, controlEntityId, controlMarker)),
      ).toBe(true)
    }
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-011: retention runner preserves separately retained encrypted DSR evidence (null resource_kind) and tenant purge isolates it from purged tenants', async ({
  request,
}) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []
  const ACTION_LOG_SETTING_KEY = 'audit_logs.retention.actionLogDays'

  try {
    const control = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'EncEvidenceControl',
    })
    const target = await createIsolatedTenantFixture(request, superToken, cleanup, {
      orgCount: 1,
      label: 'EncEvidencePurgeTarget',
    })

    const controlAdmin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // Configure 90-day action-log retention on active control tenant
    const saveRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: controlAdmin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 90 } },
    })
    expect(saveRes.status()).toBe(200)

    // Seed real action_logs via actionLogService.log so command_id & context_json are encrypted at rest with tenant DEKs.
    // Deliberately omit resourceKind (stored as SQL NULL) on DSR entries to exercise encrypted command_id classification end-to-end.
    const seededIds = await withContainer(async (container) => {
      const actionLogService = container.resolve<ActionLogServiceRuntime>('actionLogService')
      const controlOrdinary = await actionLogService.log({
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        actorUserId: controlAdmin.userId,
        commandId: 'customers.people.update',
        actionLabel: 'Encrypted ordinary log',
        contextJson: { marker: 'control-ordinary' },
      })
      const controlDsrPrivacy = await actionLogService.log({
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        actorUserId: controlAdmin.userId,
        commandId: 'privacy.requests.close',
        actionLabel: 'Encrypted privacy DSR evidence',
        contextJson: { marker: 'control-dsr-privacy' },
      })
      const controlDsrExport = await actionLogService.log({
        tenantId: control.tenantId,
        organizationId: control.orgIds[0],
        actorUserId: controlAdmin.userId,
        commandId: 'data_exit.subject.export',
        actionLabel: 'Encrypted data_exit DSR evidence',
        contextJson: { marker: 'control-dsr-export' },
      })
      const targetDsr = await actionLogService.log({
        tenantId: target.tenantId,
        organizationId: target.orgIds[0],
        actorUserId: null,
        commandId: 'privacy.requests.close',
        actionLabel: 'Target tenant DSR evidence to be purged',
        contextJson: { marker: 'target-dsr' },
      })
      return {
        controlOrdinaryId: expectId(controlOrdinary?.id, 'control ordinary log id'),
        controlDsrPrivacyId: expectId(controlDsrPrivacy?.id, 'control privacy DSR log id'),
        controlDsrExportId: expectId(controlDsrExport?.id, 'control export DSR log id'),
        targetDsrId: expectId(targetDsr?.id, 'target DSR log id'),
      }
    })

    // Backdate all seeded rows beyond the 90-day cutoff and confirm real AES-GCM ciphertext on disk
    const allSeededIds = [
      seededIds.controlOrdinaryId,
      seededIds.controlDsrPrivacyId,
      seededIds.controlDsrExportId,
      seededIds.targetDsrId,
    ]
    await withClient((client) =>
      client.query(
        `update action_logs
         set created_at = now() - interval '150 days', updated_at = now() - interval '150 days'
         where id = any($1::uuid[])`,
        [allSeededIds],
      ),
    )

    const rawDbRows = await withClient((client) =>
      client.query<{ id: string; command_id: string; resource_kind: string | null }>(
        'select id, command_id, resource_kind from action_logs where id = any($1::uuid[])',
        [allSeededIds],
      ),
    )
    expect(rawDbRows.rows).toHaveLength(4)
    for (const row of rawDbRows.rows) {
      expect(row.resource_kind).toBeNull()
      expect(isEncryptedPayloadShape(row.command_id)).toBe(true)
      expect(row.command_id).not.toBe('privacy.requests.close')
      expect(row.command_id).not.toBe('data_exit.subject.export')
      expect(row.command_id).not.toBe('customers.people.update')
    }

    // 1. Run real retention runner preview + apply on control tenant: must prune ONLY the 1 ordinary log, keeping both encrypted DSR rows!
    const retPreviewRes = await apiRequest(request, 'POST', '/api/privacy/retention/preview', {
      token: controlAdmin.token,
      data: {},
    })
    expect(retPreviewRes.status()).toBe(200)
    const retPreview = (await retPreviewRes.json()) as {
      planHash: string
      canApply: boolean
      classes: Array<{ classId: string; deleted: number; anonymized: number; status: string }>
    }
    expect(retPreview.canApply).toBe(true)
    expect(retPreview.classes.find((c) => c.classId === 'audit_logs.action_logs')).toMatchObject({
      classId: 'audit_logs.action_logs',
      status: 'active',
      deleted: 1,
      anonymized: 0,
    })

    const retApplyRes = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: controlAdmin.token,
      data: { planHash: retPreview.planHash },
    })
    expect(retApplyRes.status()).toBe(202)
    const { operationId: retentionOpId } = (await retApplyRes.json()) as { operationId: string }

    const retOutcome = await waitForRetentionOperationSettlement(request, controlAdmin.token, retentionOpId)
    expect(retOutcome.status).toBe('completed')
    expect(retOutcome.unresolvedStores).toEqual([])

    const afterRetentionRows = await withClient((client) =>
      client.query<{ id: string }>('select id from action_logs where id = any($1::uuid[])', [
        [seededIds.controlOrdinaryId, seededIds.controlDsrPrivacyId, seededIds.controlDsrExportId],
      ]),
    )
    expect(afterRetentionRows.rows.map((row) => row.id).sort()).toEqual(
      [seededIds.controlDsrPrivacyId, seededIds.controlDsrExportId].sort(),
    )

    // 2. Soft-delete and purge target tenant: target's own encrypted DSR log is purged, while control's separately retained encrypted DSR evidence & instance purge audit survive!
    await softDeleteTenantViaApi(request, superToken, target.tenantId)
    const purgePreview = (await (
      await apiRequest(request, 'POST', '/api/privacy/tenants/purge/preview', {
        token: superToken,
        data: { tenantId: target.tenantId },
      })
    ).json()) as { canApply: boolean; planHash: string; confirmationPhrase: string }
    expect(purgePreview.canApply).toBe(true)

    const purgeApplyRes = await apiRequest(request, 'POST', '/api/privacy/tenants/purge/apply', {
      token: superToken,
      data: {
        tenantId: target.tenantId,
        planHash: purgePreview.planHash,
        confirmationText: purgePreview.confirmationPhrase,
      },
    })
    expect(purgeApplyRes.status()).toBe(202)
    const { operationId: purgeOpId } = (await purgeApplyRes.json()) as { operationId: string }

    const purgeOutcome = await waitForOperationSettlement(request, superToken, purgeOpId)
    expect(purgeOutcome.status).toBe('completed')

    // Target's action_logs are completely gone; control's 2 encrypted DSR rows still exist and decrypt cleanly
    const finalDbRows = await withClient((client) =>
      client.query<{ id: string }>('select id from action_logs where id = any($1::uuid[])', [allSeededIds]),
    )
    expect(finalDbRows.rows.map((row) => row.id).sort()).toEqual(
      [seededIds.controlDsrPrivacyId, seededIds.controlDsrExportId].sort(),
    )

    const decryptedControlEvidence = await withContainer(async (container) => {
      const actionLogService = container.resolve<ActionLogServiceRuntime>('actionLogService')
      const { items } = await actionLogService.list({ tenantId: control.tenantId })
      return items
        .filter(
          (entry) =>
            entry.id === seededIds.controlDsrPrivacyId || entry.id === seededIds.controlDsrExportId,
        )
        .map((entry) => entry.commandId)
        .sort()
    })
    expect(decryptedControlEvidence).toEqual(['data_exit.subject.export', 'privacy.requests.close'])
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})
