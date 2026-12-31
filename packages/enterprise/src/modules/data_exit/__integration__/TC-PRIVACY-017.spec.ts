import type { AwilixContainer } from 'awilix'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'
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
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import type { DataExitContext, ModuleDataExitDeclaration } from '@open-mercato/shared/modules/data-exit'
import { parseExportArgs } from '../lib/cliArgs'
import { moveIntoOutputDir, prepareFreshOutputDir } from '../lib/localOutput'
import type { DataExitManifest } from '../lib/manifest'
import { buildDataExitPlan } from '../lib/planner'
import { executeDataExit } from '../lib/runExecutor'
import { createExternalObjectReader } from '../lib/runtime'
import type { TableDescriptor } from '../lib/scope'
import type { SqlExecutor } from '../lib/tableJsonExporter'
import type { SealedPart } from '../lib/zipPartWriter'
import { readZip } from '../__tests__/helpers/zip-reader'
import {
  DEFAULT_PLAIN_ARCHIVE_PASSWORD,
  cleanupRun,
  createDictionary,
  createExportOrganization,
  createRun,
  getRunArchivePassword,
  createScopedUser,
  deleteDictionary,
  getRunDetail,
  removeFixtures,
  waitForTerminal,
  type RunDetail,
} from './helpers/dataExit'
import {
  OWNER_WAVE_MODULE_IDS,
  seedTenantReturnWaveFixtures,
  seedTenantSharedDeviceFixture,
  seedUnresolvedProviderPhoneCall,
  TENANT_SCOPE_WAVE_MODULE_IDS,
  type CleanupCallback,
  type OrgRef,
  type TenantSharedDeviceFixture,
  type WaveOrgFixtureBundle,
} from './tenantReturnProjectionFixtures'

export const integrationMeta = {
  dependsOnModules: [
    'data_exit',
    'dictionaries',
    'attachments',
    'customers',
    'sales',
    'auth',
    'audit_logs',
    'customer_accounts',
    'staff',
    'checkout',
    'cart',
    'promotions',
    'forms',
    'workflows',
    'messages',
    'communication_channels',
    'phone_calls',
    'inbox_ops',
    'devices',
    'integrations',
    'api_keys',
    'notifications',
    'push_notifications',
  ],
}

function parseJsonlRows(entries: Map<string, Buffer>, pathPrefix: string): Array<Record<string, unknown>> {
  return [...entries]
    .filter(([name]) => name.startsWith(pathPrefix) && name.endsWith('.jsonl'))
    .flatMap(([, data]) => data.toString('utf8').trim().split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function downloadRunArchiveEntries(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  runId: string,
  detail: RunDetail,
  cleanup: CleanupCallback[],
): Promise<{ entries: Map<string, Buffer>; manifestRaw: string; manifest: DataExitManifest }> {
  const archiveDir = await mkdtemp(join(tmpdir(), 'tc-privacy-017-wave-'))
  cleanup.unshift(() => rm(archiveDir, { recursive: true, force: true }))
  const entries = new Map<string, Buffer>()
  for (const part of detail.parts) {
    const download = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/${part.seq}`, { token })
    expect(download.status(), `GET /api/data_exit/runs/${runId}/parts/${part.seq} failed`).toBe(200)
    expect(download.headers()['content-type']).toContain('application/zip')
    const zipPath = join(archiveDir, `part-${part.seq}.zip`)
    await writeFile(zipPath, await download.body())
    const archivePassword = getRunArchivePassword(runId)
    for (const entry of readZip(zipPath, archivePassword ? { password: archivePassword } : undefined)) {
      if (entry.name === 'README.txt') continue
      entries.set(entry.name, entry.data)
    }
  }
  const manifestRaw = entries.get('manifest.json')?.toString('utf8') ?? ''
  expect(manifestRaw, `Run ${runId} archive must include manifest.json`).toBeTruthy()
  return { entries, manifestRaw, manifest: JSON.parse(manifestRaw) as DataExitManifest }
}

async function createScopedReturnUser(
  request: Parameters<typeof apiRequest>[0],
  superToken: string,
  organization: OrgRef,
  features: string[],
  cleanup: CleanupCallback[],
): Promise<string> {
  const roleName = `qa-gdpr17-return-${randomUUID()}`
  const email = `${roleName}@example.com`
  const password = `Aa123!${randomUUID()}`
  const roleId = await createRoleFixture(request, superToken, { name: roleName, tenantId: organization.tenantId })
  cleanup.unshift((cleanupRequest) => deleteRoleIfExists(cleanupRequest, superToken, roleId))
  await setRoleAclFeatures(request, superToken, { roleId, features, organizations: [organization.id] })
  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: organization.id,
    roles: [roleId],
  })
  cleanup.unshift((cleanupRequest) => deleteUserIfExists(cleanupRequest, superToken, userId))
  return getAuthToken(request, email, password)
}

function assertArchiveContainsNone(entries: Map<string, Buffer>, manifestRaw: string, forbidden: readonly string[], context: string): void {
  const buffers = [...entries.values()]
  for (const needle of forbidden) {
    expect(manifestRaw, `${context}: manifest.json must not contain "${needle}"`).not.toContain(needle)
    expect(
      buffers.some((buf) => buf.toString('utf8').includes(needle)),
      `${context}: archive entries must not contain "${needle}"`,
    ).toBe(false)
  }
}

test('TC-PRIVACY-017: GDPR tenant return enforces plain auth, scope isolation, audited download, and incomplete manifest reporting via API', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const ownOrg = await createExportOrganization(request, superToken)
    cleanup.unshift(ownOrg.remove)
    const foreignOrg = await createExportOrganization(request, superToken)
    cleanup.unshift(foreignOrg.remove)

    const createOrgFixtures = async (org: { id: string; tenantId: string }, label: string) => {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
      const displayName = `GDPR ${label} Person ${suffix}`
      const primaryEmail = `gdpr.${label}.${suffix}@example.com`
      const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          firstName: `First${suffix}`,
          lastName: `Last${suffix}`,
          displayName,
          primaryEmail,
        },
      })
      const personBody = await readJsonSafe<{ id?: string; entityId?: string; personId?: string }>(personRes)
      expect(personRes.ok(), `Create person failed (${personRes.status()}): ${JSON.stringify(personBody)}`).toBeTruthy()
      const personId = personBody?.id ?? personBody?.entityId ?? personBody?.personId
      expect(personId).toBeTruthy()
      cleanup.unshift(async () => {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${encodeURIComponent(personId!)}`, {
          token: superToken,
          selectedOrgId: org.id,
        })
      })

      const orderComment = `gdpr-order-comment-${label}-${suffix}`
      const orderMetaSecret = `OMITTED_ORDER_META_${label}_${suffix}`
      const orderRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: superToken,
        selectedOrgId: org.id,
        data: {
          currencyCode: 'EUR',
          customerEntityId: personId,
          comments: orderComment,
          metadata: { internalWebhookSecret: orderMetaSecret },
          lines: [
            {
              currencyCode: 'EUR',
              quantity: 1,
              name: `GDPR Line ${suffix}`,
              unitPriceNet: 100,
              unitPriceGross: 123,
            },
          ],
        },
      })
      const orderBody = await readJsonSafe<{ id?: string; orderId?: string }>(orderRes)
      expect(orderRes.ok(), `Create order failed (${orderRes.status()}): ${JSON.stringify(orderBody)}`).toBeTruthy()
      const orderId = orderBody?.id ?? orderBody?.orderId
      expect(orderId).toBeTruthy()
      cleanup.unshift(async () => {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderId!)}`, {
          token: superToken,
          selectedOrgId: org.id,
        })
      })

      const partitionId = randomUUID()
      const partitionCode = `qa_gdpr17_live_${partitionId.replaceAll('-', '').slice(0, 16)}`
      await withClient((client) =>
        client.query(
          `insert into attachment_partitions
             (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
           values ($1, $2, 'QA GDPR 017 Live', 'local', '{}'::jsonb, false, false, $3, $4, now(), now())`,
          [partitionId, partitionCode, org.tenantId, org.id],
        ),
      )
      cleanup.unshift(() => withClient((client) => client.query('delete from attachment_partitions where id = $1', [partitionId])))
      const fileBytes = Buffer.from(`live-gdpr-bytes-${label}-${suffix}`, 'utf8')
      const attachment = await uploadAttachmentFixture(request, superToken, {
        selectedOrgId: org.id,
        entityId: 'attachments:library',
        partitionCode,
        recordId: randomUUID(),
        fileName: `gdpr-live-${label}.txt`,
        mimeType: 'text/plain',
        buffer: fileBytes,
      })
      cleanup.unshift(async () => {
        const res = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${attachment.id}`, {
          token: superToken,
          selectedOrgId: org.id,
        })
        expect(res.ok()).toBeTruthy()
      })

      return {
        personId: personId!,
        firstName: `First${suffix}`,
        lastName: `Last${suffix}`,
        displayName,
        primaryEmail,
        orderId: orderId!,
        orderComment,
        orderMetaSecret,
        attachment,
        fileBytes,
        fileName: `gdpr-live-${label}.txt`,
      }
    }

    const ownData = await createOrgFixtures(ownOrg, 'own')
    const foreignData = await createOrgFixtures(foreignOrg, 'foreign')

    const encryptedOnlyToken = await createScopedUser(
      request,
      superToken,
      ownOrg,
      ['data_exit.view', 'data_exit.export_organization', 'data_exit.download'],
      cleanup,
    )
    const plainReturnToken = await createScopedUser(
      request,
      superToken,
      ownOrg,
      ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_plain', 'data_exit.download'],
      cleanup,
    )
    const foreignToken = await createScopedUser(
      request,
      superToken,
      foreignOrg,
      ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_plain', 'data_exit.download'],
      cleanup,
    )

    // 1. Plain export authorization is required for both estimate and run creation
    const deniedEstimate = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token: encryptedOnlyToken,
      data: { organizationId: ownOrg.id, profile: 'gdpr_return', moduleIds: ['dictionaries', 'attachments'] },
    })
    expect(deniedEstimate.status()).toBe(403)
    expect((await readJsonSafe<{ code?: string }>(deniedEstimate))?.code).toBe('plain_forbidden')

    const deniedCreate = await createRun(request, encryptedOnlyToken, {
      organizationId: ownOrg.id,
      profile: 'gdpr_return',
      moduleIds: ['dictionaries', 'attachments'],
    })
    expect(deniedCreate.status).toBe(403)
    expect(deniedCreate.body?.code).toBe('plain_forbidden')

    // Encrypted mode is rejected for gdpr_return
    const rejectedEncrypted = await createRun(request, plainReturnToken, {
      organizationId: ownOrg.id,
      profile: 'gdpr_return',
      mode: 'encrypted',
      moduleIds: ['dictionaries'],
    })
    expect(rejectedEncrypted.status).toBe(400)

    // Cross-organization estimate & create denied
    const foreignEstimate = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token: plainReturnToken,
      data: { organizationId: foreignOrg.id, profile: 'gdpr_return', moduleIds: ['dictionaries'] },
    })
    expect(foreignEstimate.status()).toBe(403)

    // 2. Authorized estimate returns GDPR return profile metadata separating exemptions and unresolved sources
    const estimateRes = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token: plainReturnToken,
      data: {
        organizationId: ownOrg.id,
        profile: 'gdpr_return',
        includeFiles: true,
        moduleIds: ['customers', 'sales', 'attachments', 'auth'],
      },
    })
    expect(estimateRes.status()).toBe(200)
    const estimateBody = await readJsonSafe<{
      profile: string
      policyExemptions?: Array<{ table: string; reason: string }>
      unresolvedSources?: Array<{ kind: string; moduleId: string; target: string; reason: string }>
      incomplete?: boolean
    }>(estimateRes)
    expect(estimateBody?.profile).toBe('gdpr_return')
    expect(estimateBody?.policyExemptions).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'credential_table' })]),
    )
    // Covered owners (customers, sales, attachments) have zero missing_projection or missing_external_object_source
    expect(
      (estimateBody?.unresolvedSources ?? []).filter(
        (entry) =>
          (entry.moduleId === 'customers' || entry.moduleId === 'sales' || entry.moduleId === 'attachments') &&
          (entry.reason === 'missing_projection' || entry.reason === 'missing_external_object_source'),
      ),
    ).toEqual([])

    // 3. Queue and execute a GDPR tenant return run via API across covered owners + auth
    const created = await createRun(request, plainReturnToken, {
      organizationId: ownOrg.id,
      profile: 'gdpr_return',
      includeFiles: true,
      moduleIds: ['customers', 'sales', 'attachments', 'auth'],
    })
    const runId = created.body?.runId
    if (runId) cleanup.unshift(() => cleanupRun(request, superToken, runId))
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected a GDPR tenant return run ID')

    await drainIntegrationQueue('data-exit-run')
    const detail = await waitForTerminal(request, plainReturnToken, runId)
    expect(['completed', 'incomplete']).toContain(detail.run.status)
    expect(detail.parts.length).toBeGreaterThan(0)

    const detailBody = (await getRunDetail(request, plainReturnToken, runId)).body as unknown as {
      run: { profile?: string; mode?: string; gdprReturnSummary?: { profile: string } | null }
    }
    expect(detailBody.run.profile).toBe('gdpr_return')
    expect(detailBody.run.mode).toBe('plain')
    expect(detailBody.run.gdprReturnSummary?.profile).toBe('gdpr_return')

    // 4. Download checks: plain permission required, cross-org gets 404, authorized download is audited
    const deniedPlainDownload = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/1`, {
      token: encryptedOnlyToken,
    })
    expect(deniedPlainDownload.status()).toBe(403)

    const foreignDownload = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/1`, {
      token: foreignToken,
    })
    expect(foreignDownload.status()).toBe(404)

    const archiveDir = await mkdtemp(join(tmpdir(), 'tc-privacy-017-api-'))
    cleanup.unshift(() => rm(archiveDir, { recursive: true, force: true }))
    const entries = new Map<string, Buffer>()
    for (const part of detail.parts) {
      const download = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/${part.seq}`, {
        token: plainReturnToken,
      })
      expect(download.status()).toBe(200)
      expect(download.headers()['content-type']).toContain('application/zip')
      const zipPath = join(archiveDir, `part-${part.seq}.zip`)
      await writeFile(zipPath, await download.body())
      const archivePassword = getRunArchivePassword(runId)
      for (const entry of readZip(zipPath, archivePassword ? { password: archivePassword } : undefined)) {
        if (entry.name === 'README.txt') continue
        entries.set(entry.name, entry.data)
      }
    }

    const manifestRaw = entries.get('manifest.json')?.toString('utf8') ?? ''
    expect(manifestRaw).toBeTruthy()
    const manifest = JSON.parse(manifestRaw) as DataExitManifest
    expect(manifest.profile).toBe('gdpr_return')
    expect(manifest.mode).toBe('plain')
    expect(manifest.scope).toEqual({
      tenantId: ownOrg.tenantId,
      organizationId: ownOrg.id,
      kind: 'organization',
    })
    // Credential tables stay policy-exempt and never exported
    expect(manifest.policyExemptions).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'credential_table' })]),
    )
    expect([...entries.keys()].some((name) => name.includes('sessions') || name.includes('api_keys'))).toBe(false)

    // Covered owners (customers, sales, attachments) have zero unresolved projection or external-source gaps
    expect(
      (manifest.unresolvedSources ?? []).filter(
        (entry) => entry.moduleId === 'customers' || entry.moduleId === 'sales' || entry.moduleId === 'attachments',
      ),
    ).toEqual([])

    // Live Customers evidence: declared fields decrypted, hashes & tenant_id omitted
    const customerEntities = parseJsonlRows(entries, 'modules/customers/customer_entity')
    const exportedPerson = customerEntities.find((row) => row.id === ownData.personId)
    expect(exportedPerson, 'Expected live decrypted customer_entity row in archive').toBeTruthy()
    expect(exportedPerson).toMatchObject({
      id: ownData.personId,
      organization_id: ownOrg.id,
      display_name: ownData.displayName,
      primary_email: ownData.primaryEmail,
    })
    expect(exportedPerson?.tenant_id).toBeUndefined()
    expect(exportedPerson?.primary_email_hash).toBeUndefined()
    expect(exportedPerson?.primary_phone_digits_hash).toBeUndefined()
    expect(manifest.omittedColumns['customers:customer_entity']).toEqual(
      expect.arrayContaining(['primary_email_hash', 'primary_phone_digits_hash', 'tenant_id']),
    )

    const personProfiles = parseJsonlRows(entries, 'modules/customers/customer_person_profile')
    const exportedProfile = personProfiles.find((row) => row.entity_id === ownData.personId)
    expect(exportedProfile, 'Expected live decrypted customer_person_profile row in archive').toBeTruthy()
    expect(exportedProfile).toMatchObject({
      entity_id: ownData.personId,
      first_name: ownData.firstName,
      last_name: ownData.lastName,
    })
    expect(exportedProfile?.tenant_id).toBeUndefined()

    // Live Sales evidence: decrypted comments + parsed encrypted JSONB customer_snapshot leaf projection; metadata & tenant_id omitted
    const salesOrders = parseJsonlRows(entries, 'modules/sales/sales_order.')
    const exportedOrder = salesOrders.find((row) => row.id === ownData.orderId)
    expect(exportedOrder, 'Expected live decrypted sales_order row in archive').toBeTruthy()
    expect(exportedOrder).toMatchObject({
      id: ownData.orderId,
      organization_id: ownOrg.id,
      comments: ownData.orderComment,
      customer_snapshot: {
        customer: {
          displayName: ownData.displayName,
          primaryEmail: ownData.primaryEmail,
        },
      },
    })
    expect(exportedOrder?.metadata).toBeUndefined()
    expect(exportedOrder?.tenant_id).toBeUndefined()
    expect(exportedOrder?.address_custom_values).toBeUndefined()
    expect(manifest.omittedColumns['sales:sales_order']).toEqual(
      expect.arrayContaining(['address_custom_values', 'metadata', 'tenant_id']),
    )
    expect(
      [...entries.values()].some((buf) => buf.toString('utf8').includes(ownData.orderMetaSecret)),
      'Omitted sales order metadata secret must never appear in archive',
    ).toBe(false)

    // Live Attachments evidence: exact own bytes under files/<uuid>, display-only sidecar, scope isolation
    expect(entries.get(`files/${ownData.attachment.id}`)).toEqual(ownData.fileBytes)
    expect(entries.has(`files/${foreignData.attachment.id}`)).toBe(false)
    const liveAttMeta = JSON.parse(entries.get(`files/${ownData.attachment.id}.json`)!.toString('utf8')) as Record<string, unknown>
    expect(liveAttMeta).toMatchObject({
      id: ownData.attachment.id,
      file_name: ownData.fileName,
      mime_type: 'text/plain',
      file_size: ownData.fileBytes.length,
    })
    expect(liveAttMeta.storage_path).toBeUndefined()
    expect(liveAttMeta.storage_driver).toBeUndefined()

    const attachmentRows = parseJsonlRows(entries, 'modules/attachments/attachment.')
    const exportedAttachment = attachmentRows.find((row) => row.id === ownData.attachment.id)
    expect(exportedAttachment).toMatchObject({
      id: ownData.attachment.id,
      organization_id: ownOrg.id,
      file_name: ownData.fileName,
      mime_type: 'text/plain',
    })
    expect(exportedAttachment?.storage_path).toBeUndefined()
    expect(exportedAttachment?.storage_driver).toBeUndefined()
    expect(exportedAttachment?.tenant_id).toBeUndefined()
    expect(manifest.omittedColumns['attachments:attachment']).toEqual(
      expect.arrayContaining(['storage_driver', 'storage_path', 'tenant_id']),
    )
    expect(manifest.externalObjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceId: 'attachments.files',
          moduleId: 'attachments',
          kind: 'attachment',
          failed: [],
        }),
      ]),
    )
    const attachmentsExtEntry = manifest.externalObjects?.find((entry) => entry.sourceId === 'attachments.files')
    expect(attachmentsExtEntry?.ok).toBeGreaterThanOrEqual(1)

    // Foreign org data (customer, order, attachment bytes) NEVER appears anywhere in archive
    for (const foreignNeedle of [
      foreignData.personId,
      foreignData.primaryEmail,
      foreignData.orderId,
      foreignData.orderComment,
      foreignData.orderMetaSecret,
      foreignData.attachment.id,
      foreignData.fileBytes.toString('utf8'),
    ]) {
      expect(manifestRaw).not.toContain(foreignNeedle)
      expect([...entries.values()].some((buf) => buf.toString('utf8').includes(foreignNeedle))).toBe(false)
    }
    if ((manifest.unresolvedSources?.length ?? 0) > 0) {
      expect(manifest.status).toBe('incomplete')
      expect(detail.run.status).toBe('incomplete')
    }

    // Verify audited download action log entry via decrypted audit-logs API (action_logs encrypts command_id & context_json at rest)
    const auditApiRes = await apiRequest(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=data_exit.run&resourceId=${encodeURIComponent(runId)}&organizationId=${encodeURIComponent(ownOrg.id)}`,
      { token: superToken },
    )
    expect(auditApiRes.status(), 'GET /api/audit_logs/audit-logs/actions should succeed').toBe(200)
    const auditBody = await readJsonSafe<{
      items?: Array<{
        id: string
        commandId?: string
        resourceKind?: string
        resourceId?: string
        context?: Record<string, unknown> | null
        contextJson?: Record<string, unknown> | null
      }>
    }>(auditApiRes)
    const downloadAudit = (auditBody?.items ?? []).find(
      (item) => item.commandId === 'data_exit.part.download' && item.resourceId === runId,
    )
    expect(downloadAudit, 'Expected decrypted data_exit.part.download audit entry').toBeTruthy()
    expect(downloadAudit?.context ?? downloadAudit?.contextJson).toMatchObject({
      seq: 1,
      mode: 'plain',
      profile: 'gdpr_return',
    })
    cleanup.unshift(() =>
      withClient((client) =>
        client.query(`delete from action_logs where resource_kind = 'data_exit.run' and resource_id = $1`, [runId]),
      ),
    )
  } finally {
    await removeFixtures(cleanup)
  }
})

test('TC-PRIVACY-017: verifies decrypted projections, safe attachment bytes/paths, external object isolation, incomplete manifest and CLI/destination safety', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const ownOrg = await createExportOrganization(request, superToken)
    cleanup.unshift(ownOrg.remove)
    const foreignOrg = await createExportOrganization(request, superToken)
    cleanup.unshift(foreignOrg.remove)

    // Create a private local attachment partition + real stored attachment in ownOrg and foreignOrg
    const createAttachmentInOrg = async (org: { id: string; tenantId: string }, payloadText: string) => {
      const partitionId = randomUUID()
      const partitionCode = `qa_gdpr17_${partitionId.replaceAll('-', '')}`
      await withClient((client) =>
        client.query(
          `insert into attachment_partitions
             (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
           values ($1, $2, 'QA GDPR 017', 'local', '{}'::jsonb, false, false, $3, $4, now(), now())`,
          [partitionId, partitionCode, org.tenantId, org.id],
        ),
      )
      cleanup.unshift(() => withClient((client) => client.query('delete from attachment_partitions where id = $1', [partitionId])))
      const bytes = Buffer.from(payloadText, 'utf8')
      const attachment = await uploadAttachmentFixture(request, superToken, {
        selectedOrgId: org.id,
        entityId: 'attachments:library',
        partitionCode,
        recordId: randomUUID(),
        fileName: 'gdpr-return-doc.txt',
        mimeType: 'text/plain',
        buffer: bytes,
      })
      cleanup.unshift(async () => {
        const res = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${attachment.id}`, {
          token: superToken,
          selectedOrgId: org.id,
        })
        expect(res.ok()).toBeTruthy()
      })
      return { attachment, bytes, partitionCode }
    }

    const ownFile = await createAttachmentInOrg(ownOrg, `own-gdpr-bytes-${randomUUID()}`)
    const foreignFile = await createAttachmentInOrg(foreignOrg, `foreign-gdpr-bytes-${randomUUID()}`)

    // Query real DB attachment row to verify safe-path attachment streaming + foreign isolation
    const workspaceRoot = await mkdtemp(join(realpathSync(tmpdir()), 'tc-privacy-017-ws-'))
    const outRoot = await mkdtemp(join(realpathSync(tmpdir()), 'tc-privacy-017-out-'))
    cleanup.unshift(() => rm(workspaceRoot, { recursive: true, force: true }))
    cleanup.unshift(() => rm(outRoot, { recursive: true, force: true }))

    const scope = { tenantId: ownOrg.tenantId, organizationId: ownOrg.id }
    const sealedArtifactId = randomUUID()
    const sealedArtifactBytes = Buffer.from(`sealed-agent-artifact-${randomUUID()}`, 'utf8')
    const fixtureTables: TableDescriptor[] = [
      {
        entityId: 'customers:customer_person',
        moduleId: 'customers',
        tableName: 'customer_people',
        columns: ['id', 'tenant_id', 'organization_id', 'display_name', 'email', 'email_hash', 'password_hash', 'metadata', 'opaque_json', 'opaque_array_snapshot'],
        primaryKey: ['id'],
        relations: [],
      },
      {
        entityId: 'attachments:attachment',
        moduleId: 'attachments',
        tableName: 'attachments',
        columns: ['id', 'tenant_id', 'organization_id', 'file_name', 'mime_type', 'file_size', 'storage_path'],
        primaryKey: ['id'],
        relations: [],
      },
      {
        entityId: 'agent_orchestrator:agent_run_artifact',
        moduleId: 'agent_orchestrator',
        tableName: 'agent_run_artifacts',
        columns: ['id', 'tenant_id', 'organization_id', 'file_name', 'mime_type', 'file_size'],
        primaryKey: ['id'],
        relations: [],
      },
      {
        entityId: 'auth:session',
        moduleId: 'auth',
        tableName: 'sessions',
        columns: ['id', 'tenant_id', 'token'],
        primaryKey: ['id'],
        relations: [],
      },
    ]

    const declarations: ModuleDataExitDeclaration[] = [
      {
        moduleId: 'customers',
        gdprReturn: {
          entities: {
            'customers:customer_person': {
              allowFields: ['display_name', 'email', 'email_hash', 'password_hash', 'opaque_json'],
              allowNestedPaths: {
                metadata: ['contact.city'],
                opaque_array_snapshot: ['allowed'],
              },
            },
          },
          externalObjects: [
            {
              id: 'customers.required_unavailable',
              kind: 'artifact',
              enumerate: async () => {
                throw new Error('SECRET_BACKEND_DETAILS_MUST_NOT_APPEAR')
              },
            },
          ],
        },
      },
      {
        moduleId: 'attachments',
        gdprReturn: {
          entities: {
            'attachments:attachment': {
              allowFields: ['file_name', 'mime_type', 'file_size'],
            },
          },
          externalObjects: [
            {
              id: 'attachments.files',
              kind: 'attachment',
              enumerate: async () => [
                { id: ownFile.attachment.id, path: `${ownFile.partitionCode}/safe-ref.txt` },
                { id: foreignFile.attachment.id, path: `${foreignFile.partitionCode}/foreign-ref.txt` },
                { id: '../invalid-uuid', path: 'private/bad.txt' },
              ],
            },
          ],
        },
      },
      {
        moduleId: 'agent_orchestrator',
        gdprReturn: {
          entities: {
            'agent_orchestrator:agent_run_artifact': {
              allowFields: ['id', 'organization_id', 'file_name', 'mime_type', 'file_size'],
            },
          },
          externalObjects: [
            {
              id: 'agent_orchestrator.run_artifacts',
              kind: 'artifact',
              enumerate: async () => [
                {
                  id: sealedArtifactId,
                  path: `agent-run-artifacts/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${sealedArtifactId}`,
                  contentType: 'text/plain',
                  sizeBytes: sealedArtifactBytes.length,
                },
              ],
            },
          ],
        },
      },
    ]

    const plan = buildDataExitPlan({
      tables: fixtureTables,
      declarations,
      scope,
      profile: 'gdpr_return',
      includeFiles: true,
      hashFieldsByEntity: { 'customers:customer_person': ['email_hash'] },
    })

    const pgExec: SqlExecutor = async (sql, params) => {
      if (sql.includes('"customer_people"')) {
        return [
          {
            id: randomUUID(),
            organization_id: ownOrg.id,
            display_name: 'ENC:Jan Nowak',
            email: 'ENC:jan@example.com',
            // Simulated encrypted JSONB string that decrypts to a JSON string (parsed via parseDecryptedFieldValue)
            metadata: 'ENC:{"contact":{"city":"Krakow","privateNote":"OMITTED_LEAF_VALUE"},"extra":"OMITTED_EXTRA_VALUE"}',
            // Simulated encrypted JSON array in allowNestedPaths (must be refused as opaque JSON)
            opaque_array_snapshot: 'ENC:[{"allowed":"OMITTED_OPAQUE_ARRAY_VALUE"}]',
            opaque_json: { secret: 'OMITTED_OPAQUE_VALUE' },
          },
        ]
      }
      if (sql.includes('"attachments"')) {
        let paramIdx = 0
        const pgSql = sql.replace(/\?/g, () => `$${++paramIdx}`)
        return withClient(async (client) => (await client.query(pgSql, params)).rows as Record<string, unknown>[])
      }
      return []
    }

    const ownerArtifactCalls: Array<{ scope: { tenantId: string; organizationId: string | null }; id: string }> = []
    const artifactContainer = {
      resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
        if (name === 'agentArtifactDataExitService') {
          return {
            openArtifactStream: async (reqScope: { tenantId: string; organizationId: string | null }, artifactId: string) => {
              ownerArtifactCalls.push({ scope: reqScope, id: artifactId })
              return {
                id: artifactId,
                fileName: 'agent-summary.txt',
                mimeType: 'text/plain',
                fileSize: sealedArtifactBytes.length,
                stream: Readable.from([sealedArtifactBytes]),
              }
            },
          }
        }
        if (options?.allowUnregistered) return undefined
        throw new Error(`Not registered: ${name}`)
      },
    } as unknown as AwilixContainer

    // Read real attachment bytes from local storage driver path or fixture buffer
    const sealed: SealedPart[] = []
    const result = await executeDataExit(
      {
        runId: randomUUID(),
        scope,
        mode: 'plain',
        profile: 'gdpr_return',
        includeFiles: true,
        partSizeBytes: 64 * 1024 * 1024,
        plan,
        workspaceDir: workspaceRoot,
      },
      {
        exec: pgExec,
        decrypt: async (_entityId, row) => ({
          ...row,
          ...(typeof row.display_name === 'string' ? { display_name: row.display_name.replace(/^ENC:/, '') } : {}),
          ...(typeof row.email === 'string' ? { email: row.email.replace(/^ENC:/, '') } : {}),
          ...(typeof row.metadata === 'string' ? { metadata: row.metadata.replace(/^ENC:/, '') } : {}),
          ...(typeof row.opaque_array_snapshot === 'string'
            ? { opaque_array_snapshot: row.opaque_array_snapshot.replace(/^ENC:/, '') }
            : {}),
        }),
        strategyContext: () => ({ scope, mode: 'plain' }) as DataExitContext,
        readAttachment: async (row) => {
          expect(row.id).toBe(ownFile.attachment.id)
          return Readable.from([ownFile.bytes])
        },
        readExternalObject: createExternalObjectReader(artifactContainer),
        onSeal: async (part) => {
          const destDir = await prepareFreshOutputDir(join(outRoot, `run-out-${part.seq}`))
          const moved = await moveIntoOutputDir(part.filePath, destDir, part.fileName)
          sealed.push({ ...part, filePath: moved })
        },
      },
    )

    expect(result.status).toBe('incomplete')
    expect(ownerArtifactCalls).toEqual([{ scope, id: sealedArtifactId }])
    const entries = new Map<string, Buffer>()
    for (const part of sealed) {
      for (const entry of readZip(part.filePath)) {
        if (entry.name === 'README.txt') continue
        entries.set(entry.name, entry.data)
      }
    }

    // Strict post-decryption projection: only allowlisted fields & leaves, no scope/cursor/opaque/credentials
    const personRecord = JSON.parse(entries.get('modules/customers/customer_person.jsonl')!.toString('utf8').trim())
    expect(personRecord).toEqual({
      display_name: 'Jan Nowak',
      email: 'jan@example.com',
      metadata: { contact: { city: 'Krakow' } },
    })

    // Sealed agent artifact bytes streamed via owner DI openArtifactStream(scope, ref.id)
    expect(entries.get(`external/agent_orchestrator/run_artifacts/${sealedArtifactId}`)).toEqual(sealedArtifactBytes)

    // Attachment bytes stored under safe files/<uuid>; foreign attachment excluded
    expect(entries.get(`files/${ownFile.attachment.id}`)).toEqual(ownFile.bytes)
    expect(entries.has(`files/${foreignFile.attachment.id}`)).toBe(false)
    const attMeta = JSON.parse(entries.get(`files/${ownFile.attachment.id}.json`)!.toString('utf8'))
    expect(attMeta.storage_path).toBeUndefined()
    expect(attMeta.storage_driver).toBeUndefined()

    // Visible incomplete manifest with safe reason codes and zero excluded value leakage
    const manifestText = entries.get('manifest.json')!.toString('utf8')
    const manifest = JSON.parse(manifestText) as DataExitManifest
    expect(manifest.profile).toBe('gdpr_return')
    expect(manifest.status).toBe('incomplete')
    expect(manifest.unresolvedSources).toEqual(
      expect.arrayContaining([
        { kind: 'external_object_source', moduleId: 'customers', target: 'customers.required_unavailable', reason: 'source_enumeration_failed' },
        { kind: 'external_object', moduleId: 'attachments', target: 'attachments.files', reason: 'out_of_scope_or_not_found' },
        { kind: 'external_object', moduleId: 'attachments', target: 'attachments.files', reason: 'invalid_object_id' },
      ]),
    )
    for (const leaked of [
      'OMITTED_LEAF_VALUE',
      'OMITTED_EXTRA_VALUE',
      'OMITTED_OPAQUE_VALUE',
      'OMITTED_OPAQUE_ARRAY_VALUE',
      'SECRET_BACKEND_DETAILS_MUST_NOT_APPEAR',
    ]) {
      expect(manifestText).not.toContain(leaked)
    }

    // CLI args & destination safety protections: linked & pre-existing destinations refused, outside files untouched
    expect(() =>
      parseExportArgs(['--tenant', ownOrg.tenantId, '--organization', ownOrg.id, '--profile', 'gdpr_return', '--store']),
    ).toThrow('archive-password')
    expect(
      parseExportArgs([
        '--tenant',
        ownOrg.tenantId,
        '--organization',
        ownOrg.id,
        '--profile',
        'gdpr_return',
        '--store',
        '--archive-password',
        DEFAULT_PLAIN_ARCHIVE_PASSWORD,
      ]),
    ).toMatchObject({
      profile: 'gdpr_return',
      mode: 'plain',
    })
    expect(() =>
      parseExportArgs(['--tenant', ownOrg.tenantId, '--profile', 'gdpr_return', '--mode', 'encrypted', '--store']),
    ).toThrow('data_exit.export.cli.gdprReturnRequiresPlain')

    const outsideDir = join(outRoot, 'outside-protected')
    await mkdir(outsideDir)
    const sentinel = join(outsideDir, 'sentinel.txt')
    await writeFile(sentinel, 'untouched-content', 'utf8')

    const linkedDest = join(outRoot, 'linked-dest')
    await symlink(outsideDir, linkedDest, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(prepareFreshOutputDir(linkedDest)).rejects.toThrow('symbolic link')
    await expect(prepareFreshOutputDir(join(linkedDest, 'nested'))).rejects.toThrow('symbolic link')

    const existingDest = join(outRoot, 'existing-non-empty')
    await mkdir(existingDest)
    const preExistingFile = join(existingDest, 'preexisting.txt')
    await writeFile(preExistingFile, 'keep-existing', 'utf8')
    await expect(prepareFreshOutputDir(existingDest)).rejects.toThrow('must be empty')

    expect(await readFile(sentinel, 'utf8')).toBe('untouched-content')
    expect(await readFile(preExistingFile, 'utf8')).toBe('keep-existing')
  } finally {
    await removeFixtures(cleanup)
  }
})

test('TC-PRIVACY-017: Data Exit workspace supports GDPR tenant return dry run, submission, and completed summary', async ({
  page,
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, superToken)
    cleanup.unshift(org.remove)
    const dictId = await createDictionary(request, superToken, org.id)
    cleanup.unshift(() => deleteDictionary(request, superToken, org.id, dictId))

    await login(page, 'superadmin')
    await page.goto('/backend/config/data-exit/new', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'New data exit' })).toBeVisible()

    // Select GDPR tenant return profile (defaults to all modules + plain mode)
    await page.getByTestId('data-exit-profile').getByRole('radio', { name: 'GDPR tenant return' }).click()
    await expect(page.getByTestId('data-exit-modules').getByRole('radio', { name: 'All modules' })).toBeChecked()
    await page.getByLabel('Organization', { exact: true }).click()
    await page.getByRole('option', { name: org.name, exact: true }).click()

    await page.getByTestId('data-exit-modules').getByRole('radio', { name: 'Pick modules' }).click()
    await page.locator('form').getByRole('button', { name: 'attachments', exact: true }).click()
    await page.locator('form').getByRole('button', { name: 'auth', exact: true }).click()

    // Dry run sends profile: 'gdpr_return'
    const estimatePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/data_exit/estimate',
    )
    await page.getByRole('button', { name: 'Run dry run' }).click()
    const estimateRes = await estimatePromise
    expect(estimateRes.status()).toBe(200)
    expect(estimateRes.request().postDataJSON()).toMatchObject({
      organizationId: org.id,
      profile: 'gdpr_return',
      moduleIds: expect.arrayContaining(['attachments', 'auth']),
    })
    await expect(page.getByTestId('data-exit-dry-run-gdpr-summary')).toBeVisible()

    // Acknowledge custody of decrypted personal data and provide required archive password
    await page.getByLabel('I take custody of the decrypted personal data in these archives').check()
    await page.getByTestId('archive-password-input').fill(DEFAULT_PLAIN_ARCHIVE_PASSWORD)
    await page.getByTestId('archive-password-confirm').fill(DEFAULT_PLAIN_ARCHIVE_PASSWORD)
    const createPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/data_exit/runs',
    )
    await page.locator('form').getByRole('button', { name: 'Start data exit', exact: true }).click()
    const createRes = await createPromise
    expect(createRes.status()).toBe(202)
    expect(createRes.request().postDataJSON()).toMatchObject({
      organizationId: org.id,
      profile: 'gdpr_return',
      mode: 'plain',
      moduleIds: expect.arrayContaining(['attachments', 'auth']),
    })
    const createdBody = (await createRes.json()) as { runId?: string }
    const runId = createdBody.runId
    if (runId) cleanup.unshift(() => cleanupRun(request, superToken, runId))
    expect(runId).toBeTruthy()

    await page.waitForURL(new RegExp(`/backend/config/data-exit/${runId}$`))
    await expect(page.getByTestId('data-exit-profile-badge')).toBeVisible()

    await drainIntegrationQueue('data-exit-run')
    const finished = await waitForTerminal(request, superToken, runId!)
    expect(finished.run.status).toBe('completed')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('data-exit-gdpr-return-summary')).toContainText('0 unresolved source(s)')
    await expect(page.getByTestId('data-exit-gdpr-unresolved')).toHaveCount(0)
  } finally {
    await removeFixtures(cleanup)
  }
})

test.describe.serial('TC-PRIVACY-017: live owner projection waves, tenant/org scope, omissions, and unresolved provider source', () => {
  let superToken = ''
  let ownOrg: OrgRef
  let foreignOrg: OrgRef
  let ownReturnToken = ''
  let foreignReturnToken = ''
  let ownFixtures: WaveOrgFixtureBundle
  let foreignFixtures: WaveOrgFixtureBundle
  let sharedDevice: TenantSharedDeviceFixture
  const sharedCleanup: CleanupCallback[] = []

  test.afterAll(async ({ request }) => {
    await removeFixtures(sharedCleanup.map((fn) => () => fn(request)))
    sharedCleanup.length = 0
  })

  test('1. seeds self-contained fixtures across CRM/attachments and 6 owner projection waves in own and foreign orgs', async ({
    request,
  }) => {
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
    superToken = await getAuthToken(request, 'superadmin')

    const bootstrapToken = superToken
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superToken,
      data: { name: `QA GDPR Return ${randomUUID()}` },
    })
    expect(tenantResponse.status()).toBe(201)
    const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Expected an isolated tenant ID')
    sharedCleanup.unshift((cleanupRequest) =>
      deleteGeneralEntityIfExists(cleanupRequest, bootstrapToken, '/api/directory/tenants', tenantId),
    )
    expect(tenantId).not.toBe(getTokenContext(superToken).tenantId)

    const ownName = `QA GDPR Own ${randomUUID()}`
    ownOrg = {
      id: await createOrganizationFixture(request, superToken, { name: ownName, tenantId }),
      name: ownName,
      tenantId,
    }
    sharedCleanup.unshift((cleanupRequest) => deleteOrganizationIfExists(cleanupRequest, bootstrapToken, ownOrg.id))
    const foreignName = `QA GDPR Foreign ${randomUUID()}`
    foreignOrg = {
      id: await createOrganizationFixture(request, superToken, { name: foreignName, tenantId }),
      name: foreignName,
      tenantId,
    }
    sharedCleanup.unshift((cleanupRequest) => deleteOrganizationIfExists(cleanupRequest, bootstrapToken, foreignOrg.id))

    const operatorName = `qa-gdpr17-operator-${randomUUID()}`
    const operatorRoleId = await createRoleFixture(request, bootstrapToken, { name: operatorName, tenantId })
    sharedCleanup.unshift((cleanupRequest) => deleteRoleIfExists(cleanupRequest, bootstrapToken, operatorRoleId))
    const operatorAcl = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
      token: bootstrapToken,
      data: { roleId: operatorRoleId, tenantId, isSuperAdmin: true, features: ['*'], organizations: null },
    })
    expect(operatorAcl.status()).toBe(200)
    const operatorEmail = `${operatorName}@example.com`
    const operatorPassword = `Aa123!${randomUUID()}`
    const operatorId = await createUserFixture(request, bootstrapToken, {
      email: operatorEmail,
      password: operatorPassword,
      organizationId: ownOrg.id,
      roles: [operatorRoleId],
    })
    sharedCleanup.unshift((cleanupRequest) => deleteUserIfExists(cleanupRequest, bootstrapToken, operatorId))
    superToken = await getAuthToken(request, operatorEmail, operatorPassword)
    expect(getTokenContext(superToken).tenantId).toBe(tenantId)

    ;[ownReturnToken, foreignReturnToken] = await Promise.all([
      createScopedReturnUser(
        request,
        superToken,
        ownOrg,
        ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_plain', 'data_exit.download'],
        sharedCleanup,
      ),
      createScopedReturnUser(
        request,
        superToken,
        foreignOrg,
        ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_plain', 'data_exit.download'],
        sharedCleanup,
      ),
    ])

    ;[ownFixtures, foreignFixtures] = await Promise.all([
      seedTenantReturnWaveFixtures(request, superToken, ownOrg, 'own', sharedCleanup),
      seedTenantReturnWaveFixtures(request, superToken, foreignOrg, 'foreign', sharedCleanup),
    ])
    sharedDevice = await seedTenantSharedDeviceFixture(ownOrg.tenantId, ownFixtures.staffPortal.staffUserId, sharedCleanup)

    // Ensure every declared wave module was explicitly seeded (no silent fixture passes)
    const seededIds = new Set(ownFixtures.writePaths.map((entry) => entry.moduleId))
    for (const moduleId of OWNER_WAVE_MODULE_IDS) {
      expect(seededIds.has(moduleId), `Expected wave module "${moduleId}" to be seeded`).toBe(true)
    }
    expect(ownFixtures.secretSentinels.length).toBeGreaterThanOrEqual(25)
    expect(foreignFixtures.isolationNeedles.length).toBeGreaterThanOrEqual(25)
  })

  test('2. org-scoped GDPR return completes across all 21 owner-wave modules with exact safe fields, omissions, credential exemptions, and scope isolation', async ({
    request,
  }) => {
    const moduleIds = [...OWNER_WAVE_MODULE_IDS]

    // Dry-run estimate must report zero unresolved sources across all 21 covered modules
    const estimateRes = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token: ownReturnToken,
      data: {
        organizationId: ownOrg.id,
        profile: 'gdpr_return',
        includeFiles: true,
        moduleIds,
      },
    })
    expect(estimateRes.status()).toBe(200)
    const estimateBody = await readJsonSafe<{
      profile?: string
      incomplete?: boolean
      modules?: Array<{ moduleId: string; strategyId: string; excludedTenantShared?: number }>
      unresolvedSources?: Array<{ kind: string; moduleId: string; target: string; reason: string }>
      policyExemptions?: Array<{ table: string; reason: string }>
    }>(estimateRes)
    expect(estimateBody?.profile).toBe('gdpr_return')
    expect(estimateBody?.incomplete).toBe(false)
    expect(estimateBody?.unresolvedSources ?? []).toEqual([])
    const devicesEstimate = (estimateBody?.modules ?? []).find(
      (item) => item.moduleId === 'devices' && item.strategyId === 'table-json:devices:user_device',
    )
    expect(
      devicesEstimate?.excludedTenantShared,
      'Dry-run estimate must count tenant-shared (organization_id IS NULL) user_devices rows excluded in org scope',
    ).toBeGreaterThanOrEqual(1)

    // Queue and run full org-scoped GDPR return
    const created = await createRun(request, ownReturnToken, {
      organizationId: ownOrg.id,
      profile: 'gdpr_return',
      includeFiles: true,
      moduleIds,
    })
    const runId = created.body?.runId
    if (runId) sharedCleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, superToken, runId))
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected org-scoped owner-wave run ID')

    await drainIntegrationQueue('data-exit-run')
    const detail = await waitForTerminal(request, ownReturnToken, runId)
    expect(detail.run.status, JSON.stringify(detail)).toBe('completed')
    expect(detail.parts.length).toBeGreaterThan(0)

    const { entries, manifestRaw, manifest } = await downloadRunArchiveEntries(
      request,
      ownReturnToken,
      runId,
      detail,
      sharedCleanup,
    )

    expect(manifest.profile).toBe('gdpr_return')
    expect(manifest.mode).toBe('plain')
    expect(manifest.status).toBe('complete')
    expect(manifest.scope).toEqual({
      tenantId: ownOrg.tenantId,
      organizationId: ownOrg.id,
      kind: 'organization',
    })
    expect(manifest.unresolvedSources ?? []).toEqual([])
    expect(manifest.modules.some((item) => item.status === 'failed')).toBe(false)

    // Every non-credential-only wave module has completed selected tables in manifest.modules
    const completedModules = new Set(
      manifest.modules.filter((item) => item.status === 'done').map((item) => item.moduleId),
    )
    for (const moduleId of OWNER_WAVE_MODULE_IDS) {
      if (moduleId === 'api_keys') continue // api_keys has only policy-exempt credential table api_keys
      expect(completedModules.has(moduleId), `Expected completed tables for module "${moduleId}"`).toBe(true)
    }

    // Credential tables stay policy-exempt and NEVER appear as archive JSONL files
    const exemptByTable = new Map((manifest.policyExemptions ?? []).map((entry) => [entry.table, entry.reason]))
    for (const credTable of [
      'sessions',
      'customer_user_sessions',
      'forms_encryption_key',
      'message_access_tokens',
      'channel_thread_tokens',
      'integration_credentials',
      'api_keys',
    ]) {
      expect(exemptByTable.get(credTable), `Expected credential_table exemption for "${credTable}"`).toBe('credential_table')
      expect(
        [...entries.keys()].some((name) => name.includes(`/${credTable}.`) || name.includes(`/${credTable}_`)),
        `Credential table "${credTable}" must not be written to archive`,
      ).toBe(false)
    }

    // Tenant-only tables are policy-exempt in organization scope
    for (const tenantOnlyTable of ['roles', 'notification_preferences']) {
      expect(
        exemptByTable.get(tenantOnlyTable),
        `Expected tenant_only_in_organization_scope exemption for "${tenantOnlyTable}"`,
      ).toBe('tenant_only_in_organization_scope')
    }

    // --- 0. CRM + Attachments (existing checks preserved) ---
    const exportedPerson = parseJsonlRows(entries, 'modules/customers/customer_entity').find(
      (row) => row.id === ownFixtures.crm.personId,
    )
    expect(exportedPerson).toMatchObject({
      id: ownFixtures.crm.personId,
      organization_id: ownOrg.id,
      display_name: ownFixtures.crm.displayName,
      primary_email: ownFixtures.crm.primaryEmail,
    })
    expect(exportedPerson?.tenant_id).toBeUndefined()
    expect(exportedPerson?.primary_email_hash).toBeUndefined()

    const exportedOrder = parseJsonlRows(entries, 'modules/sales/sales_order.').find(
      (row) => row.id === ownFixtures.crm.orderId,
    )
    expect(exportedOrder).toMatchObject({
      id: ownFixtures.crm.orderId,
      organization_id: ownOrg.id,
      comments: ownFixtures.crm.orderComment,
      customer_snapshot: {
        customer: {
          displayName: ownFixtures.crm.displayName,
          primaryEmail: ownFixtures.crm.primaryEmail,
        },
      },
    })
    expect(exportedOrder?.metadata).toBeUndefined()
    expect(exportedOrder?.tenant_id).toBeUndefined()

    expect(entries.get(`files/${ownFixtures.crm.attachmentId}`)).toEqual(ownFixtures.crm.attachmentBytes)
    expect(entries.has(`files/${foreignFixtures.crm.attachmentId}`)).toBe(false)
    const attSidecar = JSON.parse(entries.get(`files/${ownFixtures.crm.attachmentId}.json`)!.toString('utf8')) as Record<string, unknown>
    expect(attSidecar).toMatchObject({
      id: ownFixtures.crm.attachmentId,
      file_name: ownFixtures.crm.attachmentFileName,
      mime_type: 'text/plain',
    })
    expect(attSidecar.storage_path).toBeUndefined()
    expect(attSidecar.storage_driver).toBeUndefined()

    // --- 1. Staff + Portal (auth, customer_accounts, staff) ---
    const exportedStaffUser = parseJsonlRows(entries, 'modules/auth/user.').find(
      (row) => row.id === ownFixtures.staffPortal.staffUserId,
    )
    expect(exportedStaffUser).toMatchObject({
      id: ownFixtures.staffPortal.staffUserId,
      organization_id: ownOrg.id,
      email: ownFixtures.staffPortal.staffEmail,
    })
    expect(exportedStaffUser?.password_hash).toBeUndefined()
    expect(exportedStaffUser?.email_hash).toBeUndefined()
    expect(exportedStaffUser?.tenant_id).toBeUndefined()

    const exportedSidebar = parseJsonlRows(entries, 'modules/auth/user_sidebar_preference').find(
      (row) => row.user_id === ownFixtures.staffPortal.staffUserId,
    )
    expect(exportedSidebar).toMatchObject({
      user_id: ownFixtures.staffPortal.staffUserId,
      organization_id: ownOrg.id,
      settings_json: {
        version: 1,
        groupOrder: ['customers'],
        hiddenItems: ['example'],
      },
    })
    expect((exportedSidebar?.settings_json as Record<string, unknown> | undefined)?.groupLabels).toBeUndefined()

    const exportedPortalUser = parseJsonlRows(entries, 'modules/customer_accounts/customer_user.').find(
      (row) => row.id === ownFixtures.staffPortal.portalUserId,
    )
    expect(exportedPortalUser).toMatchObject({
      id: ownFixtures.staffPortal.portalUserId,
      organization_id: ownOrg.id,
      email: ownFixtures.staffPortal.portalEmail,
      display_name: ownFixtures.staffPortal.portalDisplayName,
    })
    expect(exportedPortalUser?.password_hash).toBeUndefined()
    expect(exportedPortalUser?.email_hash).toBeUndefined()
    expect(exportedPortalUser?.tenant_id).toBeUndefined()

    const exportedTeamMember = parseJsonlRows(entries, 'modules/staff/staff_team_member.').find(
      (row) => row.id === ownFixtures.staffPortal.teamMemberId,
    )
    expect(exportedTeamMember).toMatchObject({
      id: ownFixtures.staffPortal.teamMemberId,
      organization_id: ownOrg.id,
      display_name: ownFixtures.staffPortal.teamMemberDisplayName,
      user_id: ownFixtures.staffPortal.staffUserId,
    })
    expect(exportedTeamMember?.tenant_id).toBeUndefined()

    const exportedLeave = parseJsonlRows(entries, 'modules/staff/staff_leave_request').find(
      (row) => row.id === ownFixtures.staffPortal.leaveRequestId,
    )
    expect(exportedLeave).toMatchObject({
      id: ownFixtures.staffPortal.leaveRequestId,
      organization_id: ownOrg.id,
      member_id: ownFixtures.staffPortal.teamMemberId,
      note: ownFixtures.staffPortal.leaveNote,
      decision_comment: ownFixtures.staffPortal.leaveDecisionComment,
    })
    expect(exportedLeave?.tenant_id).toBeUndefined()

    // --- 2. Checkout + Cart + Promotions ---
    const checkoutLinks = parseJsonlRows(entries, 'modules/checkout/checkout_link.')
    const exportedActiveLink = checkoutLinks.find((row) => row.id === ownFixtures.checkoutCart.checkoutLinkId)
    expect(exportedActiveLink).toMatchObject({
      id: ownFixtures.checkoutCart.checkoutLinkId,
      organization_id: ownOrg.id,
      name: ownFixtures.checkoutCart.checkoutLinkName,
      legal_documents: {
        terms: { title: ownFixtures.checkoutCart.checkoutTermsTitle, required: true },
      },
    })
    expect(exportedActiveLink?.gateway_settings).toBeUndefined()
    expect(exportedActiveLink?.customer_fields_schema).toBeUndefined()
    expect(exportedActiveLink?.password_hash).toBeUndefined()
    expect(exportedActiveLink?.tenant_id).toBeUndefined()

    const exportedDraftLink = checkoutLinks.find((row) => row.id === ownFixtures.checkoutCart.checkoutDraftLinkId)
    expect(exportedDraftLink?.id).toBe(ownFixtures.checkoutCart.checkoutDraftLinkId)
    expect(exportedDraftLink?.password_hash).toBeUndefined()

    const exportedTx = parseJsonlRows(entries, 'modules/checkout/checkout_transaction').find(
      (row) => row.id === ownFixtures.checkoutCart.checkoutTransactionId,
    )
    expect(exportedTx).toMatchObject({
      id: ownFixtures.checkoutCart.checkoutTransactionId,
      organization_id: ownOrg.id,
      email: ownFixtures.checkoutCart.checkoutTxEmail,
      customer_data: {
        firstName: ownFixtures.crm.firstName,
        email: ownFixtures.checkoutCart.checkoutTxEmail,
      },
      accepted_legal_consents: {
        terms: { title: ownFixtures.checkoutCart.checkoutTermsTitle, required: true },
      },
    })
    expect(exportedTx?.idempotency_key).toBeUndefined()
    expect((exportedTx?.customer_data as Record<string, unknown> | undefined)?.unreviewedMerchantSecret).toBeUndefined()
    expect(
      ((exportedTx?.accepted_legal_consents as Record<string, Record<string, unknown>> | undefined)?.terms)?.markdownHash,
    ).toBeUndefined()

    const exportedCart = parseJsonlRows(entries, 'modules/cart/cart.').find(
      (row) => row.id === ownFixtures.checkoutCart.cartId,
    )
    expect(exportedCart).toMatchObject({
      id: ownFixtures.checkoutCart.cartId,
      organization_id: ownOrg.id,
      email: ownFixtures.checkoutCart.cartEmail,
      note: ownFixtures.checkoutCart.cartNote,
      totals: { grandTotalGrossAmount: 123 },
    })
    expect(exportedCart?.token_hash).toBeUndefined()
    expect(exportedCart?.buyer_digest).toBeUndefined()
    expect(exportedCart?.metadata).toBeUndefined()
    expect((exportedCart?.totals as Record<string, unknown> | undefined)?.unreviewedTotalKey).toBeUndefined()

    const exportedPromo = parseJsonlRows(entries, 'modules/promotions/promotion.').find(
      (row) => row.id === ownFixtures.checkoutCart.promotionId,
    )
    expect(exportedPromo).toMatchObject({
      id: ownFixtures.checkoutCart.promotionId,
      organization_id: ownOrg.id,
      name: ownFixtures.checkoutCart.promotionName,
    })
    expect(exportedPromo?.tenant_id).toBeUndefined()

    // --- 3. Dictionaries + Forms + Workflows ---
    const exportedDict = parseJsonlRows(entries, 'modules/dictionaries/dictionary.').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.dictionaryId,
    )
    expect(exportedDict).toMatchObject({
      id: ownFixtures.formsDictWorkflow.dictionaryId,
      organization_id: ownOrg.id,
    })
    expect(exportedDict?.tenant_id).toBeUndefined()

    const exportedDictEntry = parseJsonlRows(entries, 'modules/dictionaries/dictionary_entry').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.dictionaryEntryId,
    )
    expect(exportedDictEntry).toMatchObject({
      id: ownFixtures.formsDictWorkflow.dictionaryEntryId,
      dictionary_id: ownFixtures.formsDictWorkflow.dictionaryId,
      value: ownFixtures.formsDictWorkflow.dictionaryEntryValue,
      label: ownFixtures.formsDictWorkflow.dictionaryEntryLabel,
    })
    expect(exportedDictEntry?.tenant_id).toBeUndefined()

    const exportedForm = parseJsonlRows(entries, 'modules/forms/form.').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.formId,
    )
    expect(exportedForm).toMatchObject({
      id: ownFixtures.formsDictWorkflow.formId,
      key: ownFixtures.formsDictWorkflow.formKey,
      name: ownFixtures.formsDictWorkflow.formName,
    })

    const exportedFormVersion = parseJsonlRows(entries, 'modules/forms/form_version').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.formVersionId,
    )
    expect(exportedFormVersion).toMatchObject({
      id: ownFixtures.formsDictWorkflow.formVersionId,
      form_id: ownFixtures.formsDictWorkflow.formId,
      status: 'published',
    })
    expect(exportedFormVersion?.schema).toBeUndefined()
    expect(exportedFormVersion?.ui_schema).toBeUndefined()

    const exportedFormDist = parseJsonlRows(entries, 'modules/forms/form_distribution').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.formDistributionId,
    )
    expect(exportedFormDist).toMatchObject({
      id: ownFixtures.formsDictWorkflow.formDistributionId,
      settings: { completion: { title: ownFixtures.formsDictWorkflow.formCompletionTitle } },
    })
    expect((exportedFormDist?.settings as Record<string, unknown> | undefined)?.unreviewedPassthroughSecret).toBeUndefined()

    const exportedFormInvite = parseJsonlRows(entries, 'modules/forms/form_invitation').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.formInvitationId,
    )
    expect(exportedFormInvite).toMatchObject({
      id: ownFixtures.formsDictWorkflow.formInvitationId,
      recipient_email: ownFixtures.formsDictWorkflow.formInvitationEmail,
      recipient_name: ownFixtures.formsDictWorkflow.formInvitationName,
    })
    expect(exportedFormInvite?.token_hash).toBeUndefined()
    expect(exportedFormInvite?.last_error).toBeUndefined()

    if (ownFixtures.formsDictWorkflow.formSubmissionId) {
      const exportedSub = parseJsonlRows(entries, 'modules/forms/form_submission.').find(
        (row) => row.id === ownFixtures.formsDictWorkflow.formSubmissionId,
      )
      expect(exportedSub?.id).toBe(ownFixtures.formsDictWorkflow.formSubmissionId)
      const exportedRev = parseJsonlRows(entries, 'modules/forms/form_submission_revision').find(
        (row) => row.submission_id === ownFixtures.formsDictWorkflow.formSubmissionId,
      )
      expect(exportedRev?.submission_id).toBe(ownFixtures.formsDictWorkflow.formSubmissionId)
      expect(exportedRev?.data).toBeUndefined()
      expect(exportedRev?.encryption_key_version).toBeUndefined()
    }

    const exportedWfDef = parseJsonlRows(entries, 'modules/workflows/workflow_definition.').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.workflowDefinitionId,
    )
    expect(exportedWfDef).toMatchObject({
      id: ownFixtures.formsDictWorkflow.workflowDefinitionId,
      workflow_id: ownFixtures.formsDictWorkflow.workflowId,
      workflow_name: ownFixtures.formsDictWorkflow.workflowName,
      metadata: { category: ownFixtures.formsDictWorkflow.workflowCategory },
    })
    expect(exportedWfDef?.definition).toBeUndefined()

    const exportedWfInst = parseJsonlRows(entries, 'modules/workflows/workflow_instance').find(
      (row) => row.id === ownFixtures.formsDictWorkflow.workflowInstanceId,
    )
    expect(exportedWfInst).toMatchObject({
      id: ownFixtures.formsDictWorkflow.workflowInstanceId,
      workflow_id: ownFixtures.formsDictWorkflow.workflowId,
      metadata: { entityType: 'customers:person', entityId: ownFixtures.crm.personId },
    })
    expect(exportedWfInst?.context).toBeUndefined()
    expect((exportedWfInst?.metadata as Record<string, unknown> | undefined)?.labels).toBeUndefined()

    // --- 4. Communication (messages, communication_channels, phone_calls, inbox_ops) ---
    const exportedMsg = parseJsonlRows(entries, 'modules/messages/message.').find(
      (row) => row.id === ownFixtures.communication.messageId,
    )
    expect(exportedMsg).toMatchObject({
      id: ownFixtures.communication.messageId,
      organization_id: ownOrg.id,
      subject: ownFixtures.communication.messageSubject,
      body: ownFixtures.communication.messageBody,
      action_data: { primaryActionId: ownFixtures.communication.messagePrimaryActionId },
    })
    expect((exportedMsg?.action_data as Record<string, unknown> | undefined)?.actions).toBeUndefined()
    expect(exportedMsg?.action_result).toBeUndefined()
    expect(exportedMsg?.external_email_hash).toBeUndefined()

    const exportedMsgObj = parseJsonlRows(entries, 'modules/messages/message_object').find(
      (row) => row.message_id === ownFixtures.communication.messageId,
    )
    expect(exportedMsgObj).toMatchObject({
      message_id: ownFixtures.communication.messageId,
      entity_module: 'customers',
      entity_id: ownFixtures.crm.personId,
    })
    expect(exportedMsgObj?.entity_snapshot).toBeUndefined()

    const exportedChannel = parseJsonlRows(entries, 'modules/communication_channels/communication_channel.').find(
      (row) => row.id === ownFixtures.communication.channelId,
    )
    expect(exportedChannel).toMatchObject({
      id: ownFixtures.communication.channelId,
      display_name: ownFixtures.communication.channelDisplayName,
    })
    expect(exportedChannel?.channel_state).toBeUndefined()
    expect(exportedChannel?.credentials_ref).toBeUndefined()

    const exportedSysEmail = parseJsonlRows(entries, 'modules/communication_channels/system_email_delivery').find(
      (row) => row.id === ownFixtures.communication.systemEmailDeliveryId,
    )
    expect(exportedSysEmail).toMatchObject({
      id: ownFixtures.communication.systemEmailDeliveryId,
      recipient: ownFixtures.communication.systemEmailRecipient,
      subject: ownFixtures.communication.systemEmailSubject,
      status: 'pending',
    })
    expect(exportedSysEmail?.html_body).toBeUndefined()
    expect(exportedSysEmail?.text_body).toBeUndefined()
    expect(exportedSysEmail?.attachments).toBeUndefined()

    const exportedPhoneCall = parseJsonlRows(entries, 'modules/phone_calls/phone_call.').find(
      (row) => row.id === ownFixtures.communication.phoneCallId,
    )
    expect(exportedPhoneCall).toMatchObject({
      id: ownFixtures.communication.phoneCallId,
      external_call_id: ownFixtures.communication.phoneExternalCallId,
      recording_attachment_id: ownFixtures.crm.attachmentId,
    })
    expect(exportedPhoneCall?.recording_url).toBeUndefined()
    expect(exportedPhoneCall?.raw_snapshot).toBeUndefined()
    expect(exportedPhoneCall?.provider_facts).toBeUndefined()

    const exportedParticipant = parseJsonlRows(entries, 'modules/phone_calls/phone_call_participant').find(
      (row) => row.id === ownFixtures.communication.phoneParticipantId,
    )
    expect(exportedParticipant).toMatchObject({
      id: ownFixtures.communication.phoneParticipantId,
      display_name: ownFixtures.communication.phoneParticipantName,
      email: ownFixtures.communication.phoneParticipantEmail,
    })
    expect(exportedParticipant?.metadata).toBeUndefined()

    const exportedInboxEmail = parseJsonlRows(entries, 'modules/inbox_ops/inbox_email').find(
      (row) => row.id === ownFixtures.communication.inboxEmailId,
    )
    expect(exportedInboxEmail).toMatchObject({
      id: ownFixtures.communication.inboxEmailId,
      subject: ownFixtures.communication.inboxSubject,
      forwarded_by_address: ownFixtures.communication.inboxSenderEmail,
    })
    expect(exportedInboxEmail?.thread_messages).toBeUndefined()
    expect(exportedInboxEmail?.metadata).toBeUndefined()

    // --- 5. Devices + Integrations + API Keys ---
    const exportedDevices = parseJsonlRows(entries, 'modules/devices/user_device')
    const exportedDevice = exportedDevices.find((row) => row.id === ownFixtures.devicesIntegrations.deviceId)
    expect(exportedDevice).toMatchObject({
      id: ownFixtures.devicesIntegrations.deviceId,
      organization_id: ownOrg.id,
      device_id: ownFixtures.devicesIntegrations.deviceClientId,
      platform: 'ios',
      push_provider: 'fcm',
      locale: 'en-US',
    })
    expect(exportedDevice?.push_token).toBeUndefined()
    expect(exportedDevice?.tenant_id).toBeUndefined()
    // Tenant-shared (organization_id IS NULL) device row MUST be excluded in org scope
    expect(exportedDevices.some((row) => row.id === sharedDevice.id)).toBe(false)
    expect(manifest.excludedTenantShared['devices:user_device']).toBeGreaterThanOrEqual(1)

    const exportedIntState = parseJsonlRows(entries, 'modules/integrations/integration_state').find(
      (row) => row.integration_id === ownFixtures.devicesIntegrations.integrationId && row.organization_id === ownOrg.id,
    )
    expect(exportedIntState).toMatchObject({
      integration_id: ownFixtures.devicesIntegrations.integrationId,
      organization_id: ownOrg.id,
      is_enabled: true,
    })
    expect(exportedIntState?.tenant_id).toBeUndefined()

    const exportedIntLog = parseJsonlRows(entries, 'modules/integrations/integration_log').find(
      (row) => row.id === ownFixtures.devicesIntegrations.integrationLogId,
    )
    expect(exportedIntLog).toMatchObject({
      id: ownFixtures.devicesIntegrations.integrationLogId,
      integration_id: ownFixtures.devicesIntegrations.integrationId,
      level: 'error',
      code: ownFixtures.devicesIntegrations.integrationLogCode,
    })
    expect(exportedIntLog?.message).toBeUndefined()
    expect(exportedIntLog?.payload).toBeUndefined()
    expect(exportedIntLog?.tenant_id).toBeUndefined()

    // --- 6. Notifications + Push Notifications ---
    const exportedNotif = parseJsonlRows(entries, 'modules/notifications/notification.').find(
      (row) => row.id === ownFixtures.notifications.notificationId,
    )
    expect(exportedNotif).toMatchObject({
      id: ownFixtures.notifications.notificationId,
      organization_id: ownOrg.id,
      title: ownFixtures.notifications.notificationTitle,
      body: ownFixtures.notifications.notificationBody,
      severity: 'warning',
      action_data: { primaryActionId: ownFixtures.notifications.notificationPrimaryActionId },
      push_options: { sound: 'chime', badge: 3 },
    })
    expect((exportedNotif?.action_data as Record<string, unknown> | undefined)?.actions).toBeUndefined()
    expect((exportedNotif?.push_options as Record<string, unknown> | undefined)?.vendorExtraSecret).toBeUndefined()
    expect(exportedNotif?.title_variables).toBeUndefined()
    expect(exportedNotif?.body_variables).toBeUndefined()
    expect(exportedNotif?.data).toBeUndefined()
    expect(exportedNotif?.action_result).toBeUndefined()

    const exportedPush = parseJsonlRows(entries, 'modules/push_notifications/push_notification_delivery').find(
      (row) => row.id === ownFixtures.notifications.pushDeliveryId,
    )
    expect(exportedPush).toMatchObject({
      id: ownFixtures.notifications.pushDeliveryId,
      organization_id: ownOrg.id,
      provider: 'fcm',
      status: 'sent',
      payload: {
        title: ownFixtures.notifications.pushTitle,
        body: ownFixtures.notifications.pushBody,
        silent: false,
        options: { sound: 'ping' },
      },
    })
    expect(exportedPush?.token_snapshot).toBeUndefined()
    expect(exportedPush?.last_error).toBeUndefined()
    expect(exportedPush?.provider_response).toBeUndefined()
    expect((exportedPush?.payload as Record<string, unknown> | undefined)?.data).toBeUndefined()
    expect(
      ((exportedPush?.payload as Record<string, Record<string, unknown>> | undefined)?.options)?.vendorExtraKey,
    ).toBeUndefined()

    // Zero leakage of ANY omitted secret sentinel or foreign-org data across the entire archive
    assertArchiveContainsNone(
      entries,
      manifestRaw,
      [...ownFixtures.secretSentinels, sharedDevice.deviceClientId, sharedDevice.pushTokenSecret],
      'org-scoped secret/tenant-shared omission guard',
    )
    assertArchiveContainsNone(
      entries,
      manifestRaw,
      [...foreignFixtures.isolationNeedles, ...foreignFixtures.secretSentinels],
      'org-scoped foreign isolation guard',
    )
  })

  test('3. tenant-scoped GDPR return exports tenant-only tables and tenant-shared rows while omitting credentials and secrets', async ({
    request,
  }) => {
    const created = await createRun(request, superToken, {
      tenantId: ownOrg.tenantId,
      organizationId: null,
      profile: 'gdpr_return',
      includeFiles: false,
      moduleIds: [...TENANT_SCOPE_WAVE_MODULE_IDS],
    })
    const runId = created.body?.runId
    if (runId) sharedCleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, superToken, runId))
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected tenant-scoped run ID')

    await drainIntegrationQueue('data-exit-run')
    const detail = await waitForTerminal(request, superToken, runId)
    expect(detail.run.status).toBe('completed')

    const { entries, manifestRaw, manifest } = await downloadRunArchiveEntries(
      request,
      superToken,
      runId,
      detail,
      sharedCleanup,
    )

    expect(manifest.profile).toBe('gdpr_return')
    expect(manifest.status).toBe('complete')
    expect(manifest.scope).toEqual({
      tenantId: ownOrg.tenantId,
      organizationId: null,
      kind: 'tenant',
    })
    expect(manifest.unresolvedSources ?? []).toEqual([])

    // Tenant-only tables ARE exported in tenant scope (unlike org scope)
    const exportedRoles = parseJsonlRows(entries, 'modules/auth/role.')
    expect(exportedRoles.find((row) => row.id === ownFixtures.staffPortal.staffRoleId)).toMatchObject({
      id: ownFixtures.staffPortal.staffRoleId,
      name: ownFixtures.staffPortal.staffRoleName,
    })

    const exportedNotifPrefs = parseJsonlRows(entries, 'modules/notifications/notification_preference')
    expect(
      exportedNotifPrefs.find(
        (row) =>
          row.user_id === ownFixtures.staffPortal.staffUserId &&
          row.notification_type_id === ownFixtures.notifications.notificationPreferenceTypeId,
      ),
    ).toMatchObject({
      user_id: ownFixtures.staffPortal.staffUserId,
      notification_type_id: ownFixtures.notifications.notificationPreferenceTypeId,
      channel: 'in_app',
      enabled: false,
    })

    // Tenant-shared (organization_id IS NULL) device row IS exported in tenant scope without push_token
    const exportedDevices = parseJsonlRows(entries, 'modules/devices/user_device')
    const exportedSharedDevice = exportedDevices.find((row) => row.id === sharedDevice.id)
    expect(exportedSharedDevice).toMatchObject({
      id: sharedDevice.id,
      organization_id: null,
      device_id: sharedDevice.deviceClientId,
      platform: 'web',
      push_provider: 'fcm',
    })
    expect(exportedSharedDevice?.push_token).toBeUndefined()
    expect(exportedSharedDevice?.tenant_id).toBeUndefined()
    expect(manifest.excludedTenantShared).toEqual({})

    // Both ownOrg and foreignOrg devices are included under tenant scope
    expect(exportedDevices.some((row) => row.id === ownFixtures.devicesIntegrations.deviceId)).toBe(true)
    expect(exportedDevices.some((row) => row.id === foreignFixtures.devicesIntegrations.deviceId)).toBe(true)

    // Credential tables stay policy-exempt and omitted secrets never leak in tenant scope either
    const exemptByTable = new Map((manifest.policyExemptions ?? []).map((entry) => [entry.table, entry.reason]))
    expect(exemptByTable.get('sessions')).toBe('credential_table')
    expect(exemptByTable.get('customer_user_sessions')).toBe('credential_table')
    assertArchiveContainsNone(
      entries,
      manifestRaw,
      [
        sharedDevice.pushTokenSecret,
        ownFixtures.devicesIntegrations.devicePushTokenSecret,
        foreignFixtures.devicesIntegrations.devicePushTokenSecret,
        ownFixtures.staffPortal.sidebarGroupLabelSecret,
        ownFixtures.notifications.notificationTitleVarSecret,
        ownFixtures.notifications.notificationDataSecret,
        ownFixtures.notifications.pushTokenSnapshotSecret,
        ownFixtures.notifications.pushHashSecret,
      ],
      'tenant-scoped secret omission guard',
    )
  })

  test('3b. full organization GDPR return with moduleIds omitted completes across all enabled modules with narrow legacy/derived exemptions', async ({
    request,
  }) => {
    const legacyUnmappedTables = [
      'catalog_product_options',
      'catalog_product_option_values',
      'catalog_product_variant_option_values',
      'catalog_product_relations',
      'upgrade_action_runs',
    ] as const
    const configuredVectorTable = process.env.SEARCH_PGVECTOR_TABLE?.trim() || 'vector_search'

    // Confirm the retired catalog tables and unmapped upgrade_action_runs physically exist in this migrated PostgreSQL schema
    const physicalCheck = await withClient(async (client) => {
      const res = await client.query<{ table_name: string }>(
        `select table_name from information_schema.tables
          where table_schema = current_schema()
            and table_type = 'BASE TABLE'
            and table_name = any($1::text[])`,
        [[...legacyUnmappedTables, configuredVectorTable]],
      )
      return new Set(res.rows.map((row) => row.table_name))
    })
    for (const legacyTable of legacyUnmappedTables) {
      expect(
        physicalCheck.has(legacyTable),
        `Expected physical legacy unmapped table "${legacyTable}" to exist in freshly migrated DB`,
      ).toBe(true)
    }

    // 1. Dry-run estimate with moduleIds OMITTED must complete cleanly with zero unresolved sources
    const estimateRes = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token: ownReturnToken,
      data: {
        organizationId: ownOrg.id,
        profile: 'gdpr_return',
        includeFiles: true,
      },
    })
    expect(estimateRes.status()).toBe(200)
    const estimateBody = await readJsonSafe<{
      profile?: string
      incomplete?: boolean
      modules?: Array<{ moduleId: string; strategyId: string; excludedTenantShared?: number }>
      unresolvedSources?: Array<{ kind: string; moduleId: string; target: string; reason: string }>
      policyExemptions?: Array<{ moduleId: string; table: string; reason: string; detail?: string }>
    }>(estimateRes)
    expect(estimateBody?.profile).toBe('gdpr_return')
    expect(estimateBody?.unresolvedSources ?? []).toEqual([])
    expect(estimateBody?.incomplete).toBe(false)

    const estimateExemptByTable = new Map(
      (estimateBody?.policyExemptions ?? []).map((entry) => [entry.table, entry]),
    )
    for (const legacyTable of legacyUnmappedTables) {
      expect(estimateExemptByTable.get(legacyTable)).toMatchObject({
        moduleId: '_unmapped',
        table: legacyTable,
        reason: 'legacy_unmapped_table',
      })
      expect(estimateExemptByTable.get(legacyTable)?.detail).toBeTruthy()
    }
    if (physicalCheck.has(configuredVectorTable)) {
      expect(estimateExemptByTable.get(configuredVectorTable)).toMatchObject({
        moduleId: '_unmapped',
        table: configuredVectorTable,
        reason: 'derived_unmapped_table',
      })
      expect(estimateExemptByTable.get(configuredVectorTable)?.detail).toBeTruthy()
    }

    // 2. Full organization run with moduleIds OMITTED
    const created = await createRun(request, ownReturnToken, {
      organizationId: ownOrg.id,
      profile: 'gdpr_return',
      includeFiles: true,
    })
    const runId = created.body?.runId
    if (runId) sharedCleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, superToken, runId))
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected full org-scoped run ID')

    await drainIntegrationQueue('data-exit-run')
    const detail = await waitForTerminal(request, ownReturnToken, runId)
    expect(detail.run.status, JSON.stringify(detail)).toBe('completed')
    expect(detail.parts.length).toBeGreaterThan(0)

    const { entries, manifestRaw, manifest } = await downloadRunArchiveEntries(
      request,
      ownReturnToken,
      runId,
      detail,
      sharedCleanup,
    )

    expect(manifest.profile).toBe('gdpr_return')
    expect(manifest.mode).toBe('plain')
    expect(manifest.status).toBe('complete')
    expect(manifest.scope).toEqual({
      tenantId: ownOrg.tenantId,
      organizationId: ownOrg.id,
      kind: 'organization',
    })
    expect(manifest.unresolvedSources ?? []).toEqual([])
    expect(manifest.modules.some((item) => item.status === 'failed')).toBe(false)
    expect(manifest.modules.some((item) => item.moduleId === '_unmapped')).toBe(false)
    expect(manifest.modules.some((item) => item.moduleId === 'data_exit')).toBe(false)
    expect([...entries.keys()].some((name) => name.startsWith('modules/_unmapped/'))).toBe(false)

    // Broad manifest module coverage well beyond the 21 wave modules
    const completedModules = new Set(
      manifest.modules.filter((item) => item.status === 'done').map((item) => item.moduleId),
    )
    for (const expectedModule of [
      ...OWNER_WAVE_MODULE_IDS.filter((id) => id !== 'api_keys'),
      'ai_assistant',
      'assisted_selling',
      'audit_logs',
      'availability',
      'business_rules',
      'catalog',
      'configs',
      'content',
      'currencies',
      'customer_groups',
      'dashboards',
      'data_sync',
      'documents',
      'ecommerce',
      'entities',
      'eudr',
      'guided_tours',
      'ledger',
      'ledger_invoices',
      'onboarding',
      'payment_gateways',
      'perspectives',
      'planner',
      'privacy',
      'progress',
      'resources',
      'scheduler',
      'shipping_carriers',
      'sync_excel',
      'translations',
      'warranty_claims',
      'webhooks',
      'wms',
    ]) {
      expect(completedModules.has(expectedModule), `Full org return missing module "${expectedModule}"`).toBe(true)
    }

    // Verify explicit, narrow policy exemptions in manifest (no blanket exceptions)
    const exemptByTable = new Map((manifest.policyExemptions ?? []).map((entry) => [entry.table, entry]))
    for (const legacyTable of legacyUnmappedTables) {
      expect(exemptByTable.get(legacyTable)).toMatchObject({
        moduleId: '_unmapped',
        table: legacyTable,
        reason: 'legacy_unmapped_table',
      })
      expect(
        [...entries.keys()].some((name) => name.includes(`/${legacyTable}.`)),
        `Legacy unmapped table "${legacyTable}" must not be written to archive`,
      ).toBe(false)
    }
    if (physicalCheck.has(configuredVectorTable)) {
      expect(exemptByTable.get(configuredVectorTable)).toMatchObject({
        moduleId: '_unmapped',
        table: configuredVectorTable,
        reason: 'derived_unmapped_table',
      })
    }
    expect(exemptByTable.get('sessions')?.reason).toBe('credential_table')
    expect(exemptByTable.get('api_keys')?.reason).toBe('credential_table')
    expect(exemptByTable.get('record_locks')?.reason).toBe('credential_table')
    expect(exemptByTable.get('enterprise_kms_bindings')?.reason).toBe('credential_table')
    expect(exemptByTable.get('tenants')?.reason).toBe('global_table')
    expect(exemptByTable.get('feature_toggles')?.reason).toBe('global_table')
    expect(exemptByTable.get('entity_indexes')?.reason).toBe('declared_exclusion')
    expect(exemptByTable.get('roles')?.reason).toBe('tenant_only_in_organization_scope')
    expect(exemptByTable.get('organizations')?.reason).toBe('tenant_only_in_organization_scope')
    expect(exemptByTable.get('branding_profiles')?.reason).toBe('tenant_only_in_organization_scope')

    // Tenant-shared exclusions, own data presence, and strict org/secret isolation all hold on full run
    expect(manifest.excludedTenantShared['devices:user_device']).toBeGreaterThanOrEqual(1)
    const exportedPerson = parseJsonlRows(entries, 'modules/customers/customer_entity').find(
      (row) => row.id === ownFixtures.crm.personId,
    )
    expect(exportedPerson).toMatchObject({
      id: ownFixtures.crm.personId,
      organization_id: ownOrg.id,
      display_name: ownFixtures.crm.displayName,
      primary_email: ownFixtures.crm.primaryEmail,
    })
    expect(entries.get(`files/${ownFixtures.crm.attachmentId}`)).toEqual(ownFixtures.crm.attachmentBytes)
    assertArchiveContainsNone(
      entries,
      manifestRaw,
      [...ownFixtures.secretSentinels, sharedDevice.deviceClientId, sharedDevice.pushTokenSecret],
      'full org-scoped secret/tenant-shared omission guard',
    )
    assertArchiveContainsNone(
      entries,
      manifestRaw,
      [...foreignFixtures.isolationNeedles, ...foreignFixtures.secretSentinels],
      'full org-scoped foreign isolation guard',
    )
  })

  test('3c. full tenant GDPR return with moduleIds omitted completes across all enabled modules including tenant-only tables and tenant-shared rows', async ({
    request,
  }) => {
    const legacyUnmappedTables = [
      'catalog_product_options',
      'catalog_product_option_values',
      'catalog_product_variant_option_values',
      'catalog_product_relations',
      'upgrade_action_runs',
    ] as const
    const configuredVectorTable = process.env.SEARCH_PGVECTOR_TABLE?.trim() || 'vector_search'

    const physicalCheck = await withClient(async (client) => {
      const res = await client.query<{ table_name: string }>(
        `select table_name from information_schema.tables
          where table_schema = current_schema()
            and table_type = 'BASE TABLE'
            and table_name = any($1::text[])`,
        [[...legacyUnmappedTables, configuredVectorTable]],
      )
      return new Set(res.rows.map((row) => row.table_name))
    })

    // 1. Dry-run estimate with moduleIds OMITTED in tenant scope
    const estimateRes = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token: superToken,
      data: {
        tenantId: ownOrg.tenantId,
        organizationId: null,
        profile: 'gdpr_return',
        includeFiles: true,
      },
    })
    expect(estimateRes.status()).toBe(200)
    const estimateBody = await readJsonSafe<{
      profile?: string
      incomplete?: boolean
      unresolvedSources?: Array<{ kind: string; moduleId: string; target: string; reason: string }>
      policyExemptions?: Array<{ moduleId: string; table: string; reason: string; detail?: string }>
    }>(estimateRes)
    expect(estimateBody?.profile).toBe('gdpr_return')
    expect(estimateBody?.unresolvedSources ?? []).toEqual([])
    expect(estimateBody?.incomplete).toBe(false)
    expect(
      (estimateBody?.policyExemptions ?? []).some((entry) => entry.reason === 'tenant_only_in_organization_scope'),
    ).toBe(false)

    // 2. Full tenant run with moduleIds OMITTED
    const created = await createRun(request, superToken, {
      tenantId: ownOrg.tenantId,
      organizationId: null,
      profile: 'gdpr_return',
      includeFiles: true,
    })
    const runId = created.body?.runId
    if (runId) sharedCleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, superToken, runId))
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected full tenant-scoped run ID')

    await drainIntegrationQueue('data-exit-run')
    const detail = await waitForTerminal(request, superToken, runId)
    expect(detail.run.status, JSON.stringify(detail)).toBe('completed')
    expect(detail.parts.length).toBeGreaterThan(0)

    const { entries, manifestRaw, manifest } = await downloadRunArchiveEntries(
      request,
      superToken,
      runId,
      detail,
      sharedCleanup,
    )

    expect(manifest.profile).toBe('gdpr_return')
    expect(manifest.mode).toBe('plain')
    expect(manifest.status).toBe('complete')
    expect(manifest.scope).toEqual({
      tenantId: ownOrg.tenantId,
      organizationId: null,
      kind: 'tenant',
    })
    expect(manifest.unresolvedSources ?? []).toEqual([])
    expect(manifest.modules.some((item) => item.status === 'failed')).toBe(false)
    expect(manifest.modules.some((item) => item.moduleId === '_unmapped')).toBe(false)
    expect(manifest.modules.some((item) => item.moduleId === 'data_exit')).toBe(false)
    expect([...entries.keys()].some((name) => name.startsWith('modules/_unmapped/'))).toBe(false)

    // Full tenant run covers tenant-only modules (directory, branding_profiles, feature_toggles) plus all org-scoped modules
    const completedModules = new Set(
      manifest.modules.filter((item) => item.status === 'done').map((item) => item.moduleId),
    )
    for (const expectedModule of [
      ...OWNER_WAVE_MODULE_IDS.filter((id) => id !== 'api_keys'),
      'branding_profiles',
      'catalog',
      'directory',
      'documents',
      'entities',
      'feature_toggles',
      'privacy',
      'scheduler',
      'webhooks',
      'wms',
    ]) {
      expect(completedModules.has(expectedModule), `Full tenant return missing module "${expectedModule}"`).toBe(true)
    }

    // Tenant scope has zero tenant_only_in_organization_scope exemptions and keeps narrow legacy/derived/credential/global exemptions
    const exemptByTable = new Map((manifest.policyExemptions ?? []).map((entry) => [entry.table, entry]))
    expect(
      (manifest.policyExemptions ?? []).some((entry) => entry.reason === 'tenant_only_in_organization_scope'),
    ).toBe(false)
    for (const legacyTable of legacyUnmappedTables) {
      expect(exemptByTable.get(legacyTable)).toMatchObject({
        moduleId: '_unmapped',
        table: legacyTable,
        reason: 'legacy_unmapped_table',
      })
    }
    if (physicalCheck.has(configuredVectorTable)) {
      expect(exemptByTable.get(configuredVectorTable)).toMatchObject({
        moduleId: '_unmapped',
        table: configuredVectorTable,
        reason: 'derived_unmapped_table',
      })
    }
    expect(exemptByTable.get('sessions')?.reason).toBe('credential_table')
    expect(exemptByTable.get('api_keys')?.reason).toBe('credential_table')
    expect(exemptByTable.get('tenants')?.reason).toBe('global_table')
    expect(exemptByTable.get('entity_indexes')?.reason).toBe('declared_exclusion')

    // Tenant-only tables (organizations, roles) and tenant-shared rows (sharedDevice) ARE exported; excludedTenantShared is empty
    expect(manifest.excludedTenantShared).toEqual({})
    const exportedOrgs = parseJsonlRows(entries, 'modules/directory/organization.')
    expect(exportedOrgs.some((row) => row.id === ownOrg.id)).toBe(true)
    expect(exportedOrgs.some((row) => row.id === foreignOrg.id)).toBe(true)

    const exportedDevices = parseJsonlRows(entries, 'modules/devices/user_device')
    expect(exportedDevices.find((row) => row.id === sharedDevice.id)).toMatchObject({
      id: sharedDevice.id,
      organization_id: null,
      device_id: sharedDevice.deviceClientId,
    })

    const exportedPeople = parseJsonlRows(entries, 'modules/customers/customer_entity')
    expect(exportedPeople.some((row) => row.id === ownFixtures.crm.personId)).toBe(true)
    expect(exportedPeople.some((row) => row.id === foreignFixtures.crm.personId)).toBe(true)

    // Omitted secrets still never leak across the full tenant archive
    assertArchiveContainsNone(
      entries,
      manifestRaw,
      [...ownFixtures.secretSentinels, ...foreignFixtures.secretSentinels, sharedDevice.pushTokenSecret],
      'full tenant-scoped secret omission guard',
    )
  })

  test('4. real provider-only phone recording triggers unresolved phone_calls.provider_recordings in ownOrg without leaking token while foreignOrg completes', async ({
    request,
  }) => {
    const unresolvedCall = await seedUnresolvedProviderPhoneCall(ownOrg, sharedCleanup)

    // Own org run with provider-only recording MUST complete as incomplete with visible unresolved source
    const ownCreated = await createRun(request, ownReturnToken, {
      organizationId: ownOrg.id,
      profile: 'gdpr_return',
      includeFiles: true,
      moduleIds: ['phone_calls', 'attachments'],
    })
    const ownRunId = ownCreated.body?.runId
    if (ownRunId) sharedCleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, superToken, ownRunId))
    expect(ownCreated.status).toBe(202)
    if (!ownRunId) throw new Error('[internal] Expected unresolved phone_calls run ID')

    await drainIntegrationQueue('data-exit-run')
    const ownDetail = await waitForTerminal(request, ownReturnToken, ownRunId)
    expect(ownDetail.run.status).toBe('incomplete')

    const { entries: ownEntries, manifestRaw: ownManifestRaw, manifest: ownManifest } = await downloadRunArchiveEntries(
      request,
      ownReturnToken,
      ownRunId,
      ownDetail,
      sharedCleanup,
    )
    expect(ownManifest.profile).toBe('gdpr_return')
    expect(ownManifest.status).toBe('incomplete')
    expect(ownManifest.unresolvedSources).toEqual(
      expect.arrayContaining([
        {
          kind: 'external_object_source',
          moduleId: 'phone_calls',
          target: 'phone_calls.provider_recordings',
          reason: 'source_enumeration_failed',
        },
      ]),
    )

    // Safe call metadata is still projected; recording_url & provider access token never leak
    const exportedUnresolvedCall = parseJsonlRows(ownEntries, 'modules/phone_calls/phone_call.').find(
      (row) => row.id === unresolvedCall.callId,
    )
    expect(exportedUnresolvedCall).toMatchObject({
      id: unresolvedCall.callId,
      organization_id: ownOrg.id,
      external_call_id: unresolvedCall.externalCallId,
      recording_attachment_id: null,
    })
    expect(exportedUnresolvedCall?.recording_url).toBeUndefined()
    assertArchiveContainsNone(
      ownEntries,
      ownManifestRaw,
      [unresolvedCall.providerTokenSecret, unresolvedCall.recordingUrl],
      'unresolved provider recording token guard',
    )

    // Foreign org has only mirrored calls -> completes cleanly with zero unresolved sources (org-scoped check)
    const foreignCreated = await createRun(request, foreignReturnToken, {
      organizationId: foreignOrg.id,
      profile: 'gdpr_return',
      includeFiles: true,
      moduleIds: ['phone_calls', 'attachments'],
    })
    const foreignRunId = foreignCreated.body?.runId
    if (foreignRunId) sharedCleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, superToken, foreignRunId))
    expect(foreignCreated.status).toBe(202)
    if (!foreignRunId) throw new Error('[internal] Expected foreign phone_calls run ID')

    await drainIntegrationQueue('data-exit-run')
    const foreignDetail = await waitForTerminal(request, foreignReturnToken, foreignRunId)
    expect(foreignDetail.run.status).toBe('completed')

    const { manifest: foreignManifest } = await downloadRunArchiveEntries(
      request,
      foreignReturnToken,
      foreignRunId,
      foreignDetail,
      sharedCleanup,
    )
    expect(foreignManifest.status).toBe('complete')
    expect(foreignManifest.unresolvedSources ?? []).toEqual([])
  })
})
