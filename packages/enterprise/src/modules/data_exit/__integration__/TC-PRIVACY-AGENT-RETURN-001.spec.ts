import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { encryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { createKmsService, resolveWriteDek } from '@open-mercato/shared/lib/encryption/kms'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { DataExitManifest } from '../lib/manifest'
import { readZip } from '../__tests__/helpers/zip-reader'
import {
  cleanupRun,
  createExportOrganization,
  createRun,
  getRunDetail,
  removeFixtures,
  waitForTerminal,
  type RunDetail,
} from './helpers/dataExit'
import { startDisposableS3Emulator, type DisposableS3Emulator } from './tandemPrivacyFixtures'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'agent_orchestrator', 'storage_s3', 'integrations', 'directory', 'auth'],
  requiredEnvVars: [
    'OM_ENABLE_ENTERPRISE_MODULES',
    'OM_ENABLE_ENTERPRISE_MODULES_AGENTS',
    'OM_ENABLE_STORAGE_S3',
    'OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS',
  ],
}

type CleanupCallback = (request: APIRequestContext) => Promise<unknown>

async function createScopedReturnUser(
  request: APIRequestContext,
  superToken: string,
  organization: { id: string; tenantId: string },
  features: string[],
  cleanup: CleanupCallback[],
): Promise<string> {
  const roleName = `qa-agent-return-${randomUUID()}`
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

type EstimateResponse = {
  profile?: string
  incomplete?: boolean
  policyExemptions?: Array<{ table: string; reason: string }>
  unresolvedSources?: Array<{ kind: string; moduleId: string; target: string; reason: string }>
  externalObjectSources?: Array<{
    sourceId: string
    moduleId: string
    kind: string
    objects: number
    bytes: number
    status: string
  }>
}

type SeededContext = {
  superToken: string
  ownReturnToken: string
  ownOrg: { id: string; name: string; tenantId: string }
  foreignOrg: { id: string; name: string; tenantId: string }
  s3Emulator: DisposableS3Emulator
  s3AccessKeyId: string
  s3SecretAccessKey: string
  suffix: string
  encryptionEnabled: boolean
  ownRunId: string
  ownArtifactId: string
  ownArtifactS3Key: string
  ownArtifactBytes: Buffer
  ownArtifactCaption: string
  ownRunSummary: string
  foreignArtifactId: string
  foreignArtifactS3Key: string
  forbiddenNeedles: string[]
}

async function sealFieldValue(
  tenantId: string,
  plaintext: string,
): Promise<{ value: string; encrypted: boolean }> {
  if (!isTenantDataEncryptionEnabled()) {
    return { value: plaintext, encrypted: false }
  }
  const dek = await resolveWriteDek(createKmsService(), tenantId, { createIfMissing: true })
  if (!dek?.key) {
    throw new Error('[internal] Expected tenant DEK when TENANT_DATA_ENCRYPTION is enabled')
  }
  const sealed = encryptWithAesGcm(plaintext, dek.key)
  const sealedValue = sealed.value
  if (!isEncryptedPayloadShape(sealedValue)) {
    throw new Error('[internal] Sealed payload did not produce a valid AES-GCM envelope')
  }
  return { value: sealedValue, encrypted: true }
}

function parseJsonlRows(entries: Map<string, Buffer>, pathPrefix: string): Array<Record<string, unknown>> {
  return [...entries]
    .filter(([name]) => name.startsWith(pathPrefix) && name.endsWith('.jsonl'))
    .flatMap(([, data]) => data.toString('utf8').trim().split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function downloadRunArchiveEntries(
  request: APIRequestContext,
  token: string,
  runId: string,
  detail: RunDetail,
  cleanup: CleanupCallback[],
): Promise<{ entries: Map<string, Buffer>; manifestRaw: string; manifest: DataExitManifest }> {
  const archiveDir = await mkdtemp(join(tmpdir(), 'tc-privacy-agent-return-'))
  cleanup.unshift(() => rm(archiveDir, { recursive: true, force: true }))
  const entries = new Map<string, Buffer>()
  for (const part of detail.parts) {
    const download = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/${part.seq}`, { token })
    expect(download.status(), `GET /api/data_exit/runs/${runId}/parts/${part.seq} failed`).toBe(200)
    expect(download.headers()['content-type']).toContain('application/zip')
    const zipPath = join(archiveDir, `part-${part.seq}.zip`)
    await writeFile(zipPath, await download.body())
    for (const entry of readZip(zipPath)) {
      if (entry.name === 'README.txt') continue
      entries.set(entry.name, entry.data)
    }
  }
  const manifestRaw = entries.get('manifest.json')?.toString('utf8') ?? ''
  expect(manifestRaw, `Run ${runId} archive must include manifest.json`).toBeTruthy()
  return { entries, manifestRaw, manifest: JSON.parse(manifestRaw) as DataExitManifest }
}

async function configureLoopbackS3ForOrg(
  request: APIRequestContext,
  superToken: string,
  org: { id: string; tenantId: string },
  emulator: DisposableS3Emulator,
  accessKeyId: string,
  secretAccessKey: string,
  cleanup: CleanupCallback[],
): Promise<void> {
  const saveRes = await apiRequestWithSelectedOrg(request, 'PUT', '/api/integrations/storage_s3/credentials', {
    token: superToken,
    selectedOrgId: org.id,
    data: {
      credentials: {
        authMode: 'access_keys',
        accessKeyId,
        secretAccessKey,
        region: 'us-east-1',
        bucket: emulator.bucket,
        endpoint: emulator.endpoint,
        forcePathStyle: true,
      },
    },
  })
  const saveBody = await readJsonSafe<Record<string, unknown>>(saveRes)
  expect(
    saveRes.ok(),
    `PUT /api/integrations/storage_s3/credentials failed (${saveRes.status()}): ${JSON.stringify(saveBody)}`,
  ).toBeTruthy()

  cleanup.unshift(() =>
    withClient(async (client) => {
      await client.query(
        `delete from integration_logs where integration_id = 'storage_s3' and organization_id = $1 and tenant_id = $2`,
        [org.id, org.tenantId],
      )
      await client.query(
        `delete from integration_credentials where integration_id = 'storage_s3' and organization_id = $1 and tenant_id = $2`,
        [org.id, org.tenantId],
      )
    }),
  )

  const healthRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/integrations/storage_s3/health', {
    token: superToken,
    selectedOrgId: org.id,
    data: {},
  })
  const healthBody = await readJsonSafe<{ status?: string; message?: string }>(healthRes)
  expect(
    healthRes.status(),
    `POST /api/integrations/storage_s3/health failed: ${JSON.stringify(healthBody)}`,
  ).toBe(200)
  expect(
    healthBody?.status,
    `storage_s3 health check must be healthy against loopback fixture (ensure OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true): ${JSON.stringify(healthBody)}`,
  ).toBe('healthy')
}

async function deleteObjectFromLoopbackS3(emulator: DisposableS3Emulator, key: string): Promise<void> {
  const encodedKey = key.split('/').map(encodeURIComponent).join('/')
  const res = await fetch(`${emulator.endpoint}/${encodeURIComponent(emulator.bucket)}/${encodedKey}`, {
    method: 'DELETE',
  })
  expect(res.status, `DELETE ${key} against loopback S3 emulator failed`).toBe(204)
  expect(emulator.hasObject(key), `Key ${key} must be absent from loopback S3 after DELETE`).toBe(false)
}

test.describe.serial(
  'TC-PRIVACY-AGENT-RETURN-001: opt-in live S3 agent_orchestrator GDPR return, trace/content exclusion, and fail-closed missing artifact',
  () => {
    const cleanup: CleanupCallback[] = []
    let ctx: SeededContext | null = null

    test.beforeAll(async ({ request }) => {
      const superToken = await getAuthToken(request, 'superadmin')
      const requireLive =
        parseBooleanToken(process.env.OM_ENABLE_ENTERPRISE_MODULES_AGENTS) === true
        && parseBooleanToken(process.env.OM_ENABLE_STORAGE_S3) === true

      const [agentsProbe, s3Probe] = await Promise.all([
        apiRequest(request, 'GET', '/api/agent_orchestrator/executions', { token: superToken }),
        apiRequest(request, 'GET', '/api/integrations/storage_s3', { token: superToken }),
      ])
      const agentsActive = agentsProbe.status() !== 404
      const s3Active = s3Probe.status() === 200

      if (!agentsActive || !s3Active) {
        const missing = [
          ...(!agentsActive ? ['agent_orchestrator'] : []),
          ...(!s3Active ? ['storage_s3'] : []),
        ].join(', ')
        if (requireLive) {
          expect(
            agentsActive && s3Active,
            `Opt-in live S3 agent return test requires ${missing} active on the server (set OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true, OM_ENABLE_STORAGE_S3=true, OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true)`,
          ).toBe(true)
        }
        test.skip(
          true,
          `Optional modules unavailable on live server (${missing}); enable OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true, OM_ENABLE_STORAGE_S3=true, OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS=true to run`,
        )
        return
      }

      const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
      const epoch = Date.now()
      const bucket = `qa-agent-return-${suffix}`
      const s3Emulator = await startDisposableS3Emulator(bucket)
      // Close loopback S3 server last so every cleanup step can finish cleanly.
      cleanup.push(() => s3Emulator.close())

      const ownOrg = await createExportOrganization(request, superToken)
      cleanup.unshift((cleanupRequest) => deleteOrganizationIfExists(cleanupRequest, superToken, ownOrg.id))
      const foreignOrg = await createExportOrganization(request, superToken)
      cleanup.unshift((cleanupRequest) => deleteOrganizationIfExists(cleanupRequest, superToken, foreignOrg.id))

      const ownReturnToken = await createScopedReturnUser(
        request,
        superToken,
        ownOrg,
        ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_plain', 'data_exit.download'],
        cleanup,
      )

      const s3AccessKeyId = `qa-agent-return-ak-${suffix}`
      const s3SecretAccessKey = `qa-agent-return-sk-${suffix}`
      await configureLoopbackS3ForOrg(request, superToken, ownOrg, s3Emulator, s3AccessKeyId, s3SecretAccessKey, cleanup)
      await configureLoopbackS3ForOrg(request, superToken, foreignOrg, s3Emulator, s3AccessKeyId, s3SecretAccessKey, cleanup)

      const ownRunId = randomUUID()
      const ownSpanId = randomUUID()
      const ownToolCallId = randomUUID()
      const ownGuardrailId = randomUUID()
      const ownBundleId = randomUUID()
      const ownArtifactId = randomUUID()
      const ownSessionId = randomUUID()
      const foreignRunId = randomUUID()
      const foreignArtifactId = randomUUID()

      const ownRunSummary = `SAFE_RUN_SUMMARY_${suffix}`
      const ownArtifactCaption = `Decrypted owner artifact caption ${suffix}`
      const ownArtifactBytes = Buffer.from(`DECRYPTED_OWNER_AGENT_ARTIFACT_${suffix}\nline-2`, 'utf8')
      const foreignArtifactBytes = Buffer.from(`FOREIGN_ORG_ARTIFACT_SECRET_SENTINEL_${suffix}`, 'utf8')

      const ownArtifactS3Key = `agent-run-artifacts/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_a_summary.txt.enc`
      const foreignArtifactS3Key = `agent-run-artifacts/org_${foreignOrg.id}/tenant_${foreignOrg.tenantId}/${epoch}_f_foreign.txt.enc`
      const traceRunOutputS3Key = `agent-trace-artifacts/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_b_agent_orchestrator_agent_run-output.json`
      const traceToolReqS3Key = `agent-trace-artifacts/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_c_agent_orchestrator_agent_tool_call-request_summary.json`
      const traceToolResS3Key = `agent-trace-artifacts/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_d_agent_orchestrator_agent_tool_call-response_summary.json`
      const traceRawOutputS3Key = `agent-trace-artifacts/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_e_agent_orchestrator_agent_run-output.json`
      const traceLlmReqS3Key = `agent-trace-content/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_g_agent_orchestrator_agent_run-input.json`
      const traceLlmResS3Key = `agent-trace-content/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_h_agent_orchestrator_agent_run-output.json`
      const traceContextS3Key = `agent-trace-content/org_${ownOrg.id}/tenant_${ownOrg.tenantId}/${epoch}_i_agent_orchestrator_agent_run-input.json`
      const sharedTraceS3Key = `agent-trace-content/org_shared/tenant_shared/${epoch}_shared_context.json`
      const sharedArtifactS3Key = `agent-run-artifacts/org_shared/tenant_shared/${epoch}_shared_artifact.enc`

      const traceSentinels = {
        runOutput: `TRACE_RUN_OUTPUT_SECRET_SENTINEL_${suffix}`,
        toolReq: `TRACE_TOOL_ARG_SECRET_SENTINEL_${suffix}`,
        toolRes: `TRACE_TOOL_RES_SECRET_SENTINEL_${suffix}`,
        rawOutput: `TRACE_RAW_OUTPUT_SECRET_SENTINEL_${suffix}`,
        llmPrompt: `TRACE_LLM_PROMPT_SECRET_SENTINEL_${suffix}`,
        llmResponse: `TRACE_LLM_RESPONSE_SECRET_SENTINEL_${suffix}`,
        contextPayload: `TRACE_CONTEXT_PAYLOAD_SECRET_SENTINEL_${suffix}`,
        orgSharedTrace: `ORG_SHARED_TRACE_SECRET_SENTINEL_${suffix}`,
        orgSharedArtifact: `ORG_SHARED_ARTIFACT_SECRET_SENTINEL_${suffix}`,
        inlineRunInput: `INLINE_RUN_INPUT_SECRET_SENTINEL_${suffix}`,
        inlineContextRouting: `INLINE_CONTEXT_ROUTING_SECRET_SENTINEL_${suffix}`,
        nestedRunOutputSecret: `NESTED_RUN_OUTPUT_SECRET_SENTINEL_${suffix}`,
        spanAttrSecret: `SPAN_ATTR_SECRET_SENTINEL_${suffix}`,
        inlineToolReq: `INLINE_TOOL_REQ_SECRET_SENTINEL_${suffix}`,
        inlineToolRes: `INLINE_TOOL_RES_SECRET_SENTINEL_${suffix}`,
        inlineGuardrailEvidence: `INLINE_GUARDRAIL_EVIDENCE_SECRET_SENTINEL_${suffix}`,
        inlineRoutedSource: `INLINE_ROUTED_SOURCE_SECRET_SENTINEL_${suffix}`,
        inlineSource: `INLINE_SOURCE_SECRET_SENTINEL_${suffix}`,
        sessionToken: `SESSION_TOKEN_SECRET_SENTINEL_${suffix}`,
        foreignOrgSecret: `FOREIGN_ORG_ARTIFACT_SECRET_SENTINEL_${suffix}`,
      }

      // Encrypt owner artifact bytes, caption, and run output using the tenant's real KMS DEK when encryption is enabled.
      const [sealedOwnArtifactBytes, sealedOwnCaption, sealedForeignBytes] = await Promise.all([
        sealFieldValue(ownOrg.tenantId, ownArtifactBytes.toString('base64')),
        sealFieldValue(ownOrg.tenantId, ownArtifactCaption),
        sealFieldValue(foreignOrg.tenantId, foreignArtifactBytes.toString('base64')),
      ])
      const ownRunOutputPlain = {
        kind: 'artifact',
        summary: ownRunSummary,
        internalSecret: traceSentinels.nestedRunOutputSecret,
      }
      const sealedOwnRunOutput = await sealFieldValue(ownOrg.tenantId, JSON.stringify(ownRunOutputPlain))

      const ownArtifactStorageBuffer = Buffer.from(
        JSON.stringify({ caption: sealedOwnArtifactBytes.value }),
        'utf8',
      )
      if (sealedOwnArtifactBytes.encrypted) {
        expect(ownArtifactStorageBuffer.toString('utf8')).not.toContain(ownArtifactBytes.toString('utf8'))
        expect(ownArtifactStorageBuffer.toString('utf8')).not.toContain(ownArtifactBytes.toString('base64'))
      }

      // Populate loopback S3 across all 3 namespaces plus org_shared/tenant_shared and foreign org.
      s3Emulator.putFixtureObject(ownArtifactS3Key, ownArtifactStorageBuffer, 'application/octet-stream')
      s3Emulator.putFixtureObject(
        foreignArtifactS3Key,
        Buffer.from(JSON.stringify({ caption: sealedForeignBytes.value }), 'utf8'),
        'application/octet-stream',
      )
      s3Emulator.putFixtureObject(
        traceRunOutputS3Key,
        Buffer.from(JSON.stringify({ output: JSON.stringify({ secret: traceSentinels.runOutput }) }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        traceToolReqS3Key,
        Buffer.from(JSON.stringify({ request_summary: JSON.stringify({ arg: traceSentinels.toolReq }) }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        traceToolResS3Key,
        Buffer.from(JSON.stringify({ response_summary: JSON.stringify({ res: traceSentinels.toolRes }) }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        traceRawOutputS3Key,
        Buffer.from(JSON.stringify({ output: JSON.stringify({ raw: traceSentinels.rawOutput }) }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        traceLlmReqS3Key,
        Buffer.from(JSON.stringify({ input: JSON.stringify({ system: traceSentinels.llmPrompt }) }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        traceLlmResS3Key,
        Buffer.from(JSON.stringify({ output: JSON.stringify({ reasoning: traceSentinels.llmResponse }) }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        traceContextS3Key,
        Buffer.from(JSON.stringify({ input: JSON.stringify({ records: [traceSentinels.contextPayload] }) }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        sharedTraceS3Key,
        Buffer.from(JSON.stringify({ input: traceSentinels.orgSharedTrace }), 'utf8'),
        'application/json',
      )
      s3Emulator.putFixtureObject(
        sharedArtifactS3Key,
        Buffer.from(
          JSON.stringify({ caption: Buffer.from(traceSentinels.orgSharedArtifact, 'utf8').toString('base64') }),
          'utf8',
        ),
        'application/octet-stream',
      )

      await withClient(async (client) => {
        await client.query(
          `insert into agent_runs (id, tenant_id, organization_id, agent_id, source, status, input, output, output_artifact_key, context_routing, result_kind, completed_at, created_at, updated_at)
           values ($1, $2, $3, 'qa-agent-return', 'runtime', 'completed', $4::jsonb, $5::jsonb, $6, $7::jsonb, 'artifact', now(), now(), now())`,
          [
            ownRunId,
            ownOrg.tenantId,
            ownOrg.id,
            JSON.stringify({ prompt: traceSentinels.inlineRunInput }),
            JSON.stringify(sealedOwnRunOutput.encrypted ? sealedOwnRunOutput.value : ownRunOutputPlain),
            traceRunOutputS3Key,
            JSON.stringify({ internal: traceSentinels.inlineContextRouting }),
          ],
        )
        await client.query(
          `insert into agent_run_artifacts (id, tenant_id, organization_id, run_id, file_name, mime_type, file_size, sha256, storage_key, caption, source, created_at)
           values ($1, $2, $3, $4, $5, 'text/plain', $6, $7, $8, $9, 'agent_output', now())`,
          [
            ownArtifactId,
            ownOrg.tenantId,
            ownOrg.id,
            ownRunId,
            `owner-summary-${suffix}.txt`,
            ownArtifactBytes.length,
            createHash('sha256').update(ownArtifactBytes).digest('hex'),
            ownArtifactS3Key,
            sealedOwnCaption.value,
          ],
        )
        await client.query(
          `insert into agent_spans (id, tenant_id, organization_id, agent_run_id, external_span_id, sequence, name, kind, started_at, status, attributes, created_at)
           values ($1, $2, $3, $4, $5, 1, 'llm.call', 'llm', now(), 'ok', $6::jsonb, now())`,
          [
            ownSpanId,
            ownOrg.tenantId,
            ownOrg.id,
            ownRunId,
            `span-${suffix}`,
            JSON.stringify({
              'om.content.request.key': traceLlmReqS3Key,
              'om.content.response.key': traceLlmResS3Key,
              'om.integrity.raw_output_key': traceRawOutputS3Key,
              'om.secret': traceSentinels.spanAttrSecret,
            }),
          ],
        )
        await client.query(
          `insert into agent_tool_calls (id, tenant_id, organization_id, span_id, agent_run_id, tool_name, request_summary, response_summary, request_artifact_key, response_artifact_key, status, created_at)
           values ($1, $2, $3, $4, $5, 'search_customers', $6::jsonb, $7::jsonb, $8, $9, 'ok', now())`,
          [
            ownToolCallId,
            ownOrg.tenantId,
            ownOrg.id,
            ownSpanId,
            ownRunId,
            JSON.stringify({ token: traceSentinels.inlineToolReq }),
            JSON.stringify({ secret: traceSentinels.inlineToolRes }),
            traceToolReqS3Key,
            traceToolResS3Key,
          ],
        )
        await client.query(
          `insert into agent_guardrail_checks (id, tenant_id, organization_id, agent_run_id, guardrail_set_version, capability, phase, kind, result, evidence, created_at)
           values ($1, $2, $3, $4, 'v1', 'customer.summary', 'output', 'grounding', 'warn', $5::jsonb, now())`,
          [
            ownGuardrailId,
            ownOrg.tenantId,
            ownOrg.id,
            ownRunId,
            JSON.stringify({
              rawOutput: { key: traceRawOutputS3Key },
              leak: traceSentinels.inlineGuardrailEvidence,
            }),
          ],
        )
        await client.query(
          `insert into agent_context_bundles (id, tenant_id, organization_id, agent_run_id, capability, routed_sources, sources, token_budget, tokens_used, payload_ref, created_at)
           values ($1, $2, $3, $4, 'customer.summary', $5::jsonb, $6::jsonb, 4000, 120, $7, now())`,
          [
            ownBundleId,
            ownOrg.tenantId,
            ownOrg.id,
            ownRunId,
            JSON.stringify([{ kind: 'record', ref: traceSentinels.inlineRoutedSource }]),
            JSON.stringify([{ factId: traceSentinels.inlineSource }]),
            traceContextS3Key,
          ],
        )
        await client.query(
          `insert into agent_run_sessions (id, session_token, agent_id, run_id, tenant_id, organization_id, outcome, status, created_at, updated_at)
           values ($1, $2, 'qa-agent-return', $3, $4, $5, $6::jsonb, 'completed', now(), now())`,
          [
            ownSessionId,
            traceSentinels.sessionToken,
            ownRunId,
            ownOrg.tenantId,
            ownOrg.id,
            JSON.stringify({ token: traceSentinels.sessionToken }),
          ],
        )
        // Foreign organization run + artifact to prove strict cross-org isolation.
        await client.query(
          `insert into agent_runs (id, tenant_id, organization_id, agent_id, source, status, input, output, result_kind, completed_at, created_at, updated_at)
           values ($1, $2, $3, 'qa-agent-return-foreign', 'runtime', 'completed', '{}'::jsonb, '{}'::jsonb, 'artifact', now(), now(), now())`,
          [foreignRunId, foreignOrg.tenantId, foreignOrg.id],
        )
        await client.query(
          `insert into agent_run_artifacts (id, tenant_id, organization_id, run_id, file_name, mime_type, file_size, sha256, storage_key, caption, source, created_at)
           values ($1, $2, $3, $4, $5, 'text/plain', $6, $7, $8, $9, 'agent_output', now())`,
          [
            foreignArtifactId,
            foreignOrg.tenantId,
            foreignOrg.id,
            foreignRunId,
            `foreign-summary-${suffix}.txt`,
            foreignArtifactBytes.length,
            createHash('sha256').update(foreignArtifactBytes).digest('hex'),
            foreignArtifactS3Key,
            `Foreign org caption ${traceSentinels.foreignOrgSecret}`,
          ],
        )
      })

      cleanup.unshift(() =>
        withClient(async (client) => {
          await client.query('delete from agent_run_sessions where id = $1', [ownSessionId])
          await client.query('delete from agent_context_bundles where id = $1', [ownBundleId])
          await client.query('delete from agent_guardrail_checks where id = $1', [ownGuardrailId])
          await client.query('delete from agent_tool_calls where id = $1', [ownToolCallId])
          await client.query('delete from agent_spans where id = $1', [ownSpanId])
          await client.query('delete from agent_run_artifacts where id = any($1::uuid[])', [
            [ownArtifactId, foreignArtifactId],
          ])
          await client.query('delete from agent_runs where id = any($1::uuid[])', [[ownRunId, foreignRunId]])
        }),
      )

      const forbiddenNeedles = [
        ...Object.values(traceSentinels),
        foreignArtifactId,
        ownArtifactS3Key,
        foreignArtifactS3Key,
        traceRunOutputS3Key,
        traceToolReqS3Key,
        traceToolResS3Key,
        traceRawOutputS3Key,
        traceLlmReqS3Key,
        traceLlmResS3Key,
        traceContextS3Key,
        sharedTraceS3Key,
        sharedArtifactS3Key,
        'org_shared',
        'tenant_shared',
        s3Emulator.endpoint,
        s3Emulator.bucket,
        s3AccessKeyId,
        s3SecretAccessKey,
      ]

      ctx = {
        superToken,
        ownReturnToken,
        ownOrg,
        foreignOrg,
        s3Emulator,
        s3AccessKeyId,
        s3SecretAccessKey,
        suffix,
        encryptionEnabled: sealedOwnArtifactBytes.encrypted,
        ownRunId,
        ownArtifactId,
        ownArtifactS3Key,
        ownArtifactBytes,
        ownArtifactCaption,
        ownRunSummary,
        foreignArtifactId,
        foreignArtifactS3Key,
        forbiddenNeedles,
      }
    })

    test.afterAll(async ({ request }) => {
      await removeFixtures(cleanup.map((fn) => () => fn(request)))
      cleanup.length = 0
    })

    test('1. streams decrypted owner agent-run-artifacts bytes while excluding trace/content stores, shared keys, and foreign org data', async ({
      request,
    }) => {
      expect(ctx).not.toBeNull()
      const state = ctx!

      // Dry-run estimate reports only agent_orchestrator.run_artifacts (1 object) with zero unresolved sources.
      const estimateRes = await apiRequest(request, 'POST', '/api/data_exit/estimate', {
        token: state.ownReturnToken,
        data: {
          organizationId: state.ownOrg.id,
          profile: 'gdpr_return',
          includeFiles: true,
          moduleIds: ['agent_orchestrator'],
        },
      })
      expect(estimateRes.status()).toBe(200)
      const estimateBody = await readJsonSafe<EstimateResponse>(estimateRes)
      expect(estimateBody?.profile).toBe('gdpr_return')
      expect(estimateBody?.incomplete).toBe(false)
      expect(estimateBody?.unresolvedSources ?? []).toEqual([])
      expect(estimateBody?.policyExemptions).toEqual(
        expect.arrayContaining([expect.objectContaining({ table: 'agent_run_sessions', reason: 'credential_table' })]),
      )
      expect(estimateBody?.externalObjectSources).toEqual([
        expect.objectContaining({
          sourceId: 'agent_orchestrator.run_artifacts',
          moduleId: 'agent_orchestrator',
          kind: 'artifact',
          objects: 1,
          status: 'ok',
        }),
      ])

      // Execute live org-scoped GDPR return for agent_orchestrator.
      const created = await createRun(request, state.ownReturnToken, {
        organizationId: state.ownOrg.id,
        profile: 'gdpr_return',
        includeFiles: true,
        moduleIds: ['agent_orchestrator'],
      })
      const runId = created.body?.runId
      if (runId) cleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, state.superToken, runId))
      expect(created.status).toBe(202)
      if (!runId) throw new Error('[internal] Expected GDPR return run ID for agent_orchestrator')

      await drainIntegrationQueue('data-exit-run')
      const detail = await waitForTerminal(request, state.ownReturnToken, runId)
      expect(detail.run.status).toBe('completed')
      expect(detail.parts.length).toBeGreaterThan(0)

      const { entries, manifest } = await downloadRunArchiveEntries(
        request,
        state.ownReturnToken,
        runId,
        detail,
        cleanup,
      )

      expect(manifest.profile).toBe('gdpr_return')
      expect(manifest.mode).toBe('plain')
      expect(manifest.status).toBe('complete')
      expect(manifest.unresolvedSources ?? []).toEqual([])
      expect(manifest.policyExemptions).toEqual(
        expect.arrayContaining([expect.objectContaining({ table: 'agent_run_sessions', reason: 'credential_table' })]),
      )
      expect(manifest.externalObjects).toEqual([
        {
          sourceId: 'agent_orchestrator.run_artifacts',
          moduleId: 'agent_orchestrator',
          kind: 'artifact',
          ok: 1,
          failed: [],
        },
      ])

      // Verify manifest.omittedColumns records every DB pointer and inline opaque payload column.
      expect(manifest.omittedColumns['agent_orchestrator:agent_run']).toEqual(
        expect.arrayContaining(['context_routing', 'input', 'output_artifact_key']),
      )
      expect(manifest.omittedColumns['agent_orchestrator:agent_tool_call']).toEqual(
        expect.arrayContaining([
          'request_artifact_key',
          'request_summary',
          'response_artifact_key',
          'response_summary',
        ]),
      )
      expect(manifest.omittedColumns['agent_orchestrator:agent_guardrail_check']).toEqual(
        expect.arrayContaining(['evidence']),
      )
      expect(manifest.omittedColumns['agent_orchestrator:agent_span']).toEqual(
        expect.arrayContaining(['attributes']),
      )
      expect(manifest.omittedColumns['agent_orchestrator:agent_context_bundle']).toEqual(
        expect.arrayContaining(['payload_ref', 'routed_sources', 'sources']),
      )
      expect(manifest.omittedColumns['agent_orchestrator:agent_run_artifact']).toEqual(
        expect.arrayContaining(['storage_key']),
      )
      expect(manifest.omittedNestedPaths?.['agent_orchestrator:agent_run']).toEqual(
        expect.arrayContaining(['output.internalSecret']),
      )

      // Verify decrypted structured projections in JSONL.
      const runRows = parseJsonlRows(entries, 'modules/agent_orchestrator/agent_run.')
      const ownRunRow = runRows.find((row) => row.id === state.ownRunId)
      expect(ownRunRow).toBeDefined()
      expect(ownRunRow?.output).toEqual({ kind: 'artifact', summary: state.ownRunSummary })
      expect(ownRunRow).not.toHaveProperty('output_artifact_key')
      expect(ownRunRow).not.toHaveProperty('input')
      expect(ownRunRow).not.toHaveProperty('context_routing')

      const artifactRows = parseJsonlRows(entries, 'modules/agent_orchestrator/agent_run_artifact.')
      const ownArtifactRow = artifactRows.find((row) => row.id === state.ownArtifactId)
      expect(ownArtifactRow).toBeDefined()
      expect(ownArtifactRow?.caption).toBe(state.ownArtifactCaption)
      expect(ownArtifactRow).not.toHaveProperty('storage_key')

      // Verify exact decrypted owner artifact bytes are streamed and NO foreign or trace/content external objects exist.
      const expectedExternalPath = `external/agent_orchestrator/run_artifacts/${state.ownArtifactId}`
      const returnedBytes = entries.get(expectedExternalPath)
      expect(returnedBytes, `Expected decrypted owner artifact at ${expectedExternalPath}`).toBeDefined()
      expect(returnedBytes).toEqual(state.ownArtifactBytes)
      expect(entries.has(`external/agent_orchestrator/run_artifacts/${state.foreignArtifactId}`)).toBe(false)

      const agentExternalPaths = [...entries.keys()]
        .filter((name) => name.startsWith('external/agent_orchestrator/'))
        .sort()
      expect(agentExternalPaths).toEqual([expectedExternalPath, `${expectedExternalPath}.json`])

      // Verify zero leakage of trace/content sentinels, shared keys, foreign org, credential table, or S3 secrets.
      for (const [entryName, data] of entries) {
        const text = data.toString('utf8')
        for (const needle of state.forbiddenNeedles) {
          expect(text, `Archive entry ${entryName} leaked forbidden sentinel or S3 secret`).not.toContain(needle)
        }
      }
    })

    test('2. fails closed with incomplete manifest when an owner artifact object is missing from S3', async ({
      request,
    }) => {
      expect(ctx).not.toBeNull()
      const state = ctx!

      // Remove the owner artifact object from loopback S3 while keeping its DB metadata row intact.
      await deleteObjectFromLoopbackS3(state.s3Emulator, state.ownArtifactS3Key)

      const created = await createRun(request, state.ownReturnToken, {
        organizationId: state.ownOrg.id,
        profile: 'gdpr_return',
        includeFiles: true,
        moduleIds: ['agent_orchestrator'],
      })
      const runId = created.body?.runId
      if (runId) cleanup.unshift((cleanupRequest) => cleanupRun(cleanupRequest, state.superToken, runId))
      expect(created.status).toBe(202)
      if (!runId) throw new Error('[internal] Expected second GDPR return run ID for missing-object verification')

      await drainIntegrationQueue('data-exit-run')
      const detail = await waitForTerminal(request, state.ownReturnToken, runId)
      expect(detail.run.status).toBe('incomplete')
      expect(detail.parts.length).toBeGreaterThan(0)

      const detailJson = JSON.stringify((await getRunDetail(request, state.ownReturnToken, runId)).body)
      for (const secret of [
        state.ownArtifactS3Key,
        state.s3Emulator.endpoint,
        state.s3Emulator.bucket,
        state.s3AccessKeyId,
        state.s3SecretAccessKey,
      ]) {
        expect(detailJson, 'Run detail response must not leak S3 key, endpoint, bucket, or credentials').not.toContain(
          secret,
        )
      }

      const { entries, manifestRaw, manifest } = await downloadRunArchiveEntries(
        request,
        state.ownReturnToken,
        runId,
        detail,
        cleanup,
      )

      expect(manifest.status).toBe('incomplete')
      expect(manifest.unresolvedSources).toEqual(
        expect.arrayContaining([
          {
            kind: 'external_object',
            moduleId: 'agent_orchestrator',
            target: 'agent_orchestrator.run_artifacts',
            reason: 'unreadable',
          },
        ]),
      )
      expect(manifest.externalObjects).toEqual([
        {
          sourceId: 'agent_orchestrator.run_artifacts',
          moduleId: 'agent_orchestrator',
          kind: 'artifact',
          ok: 0,
          failed: [{ objectId: state.ownArtifactId, reason: 'unreadable' }],
        },
      ])
      expect(entries.has(`external/agent_orchestrator/run_artifacts/${state.ownArtifactId}`)).toBe(false)

      for (const needle of state.forbiddenNeedles) {
        expect(manifestRaw, 'Incomplete manifest must not leak forbidden sentinels or S3 secrets').not.toContain(needle)
      }
    })
  },
)
