import { asValue, createContainer } from 'awilix'
import { Readable } from 'node:stream'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import {
  projectGdprReturnRecord,
  validateDataExitDeclaration,
  type DataExitContext,
} from '@open-mercato/shared/modules/data-exit'
import agentOrchestratorDataExit from '../data-exit'
import agentOrchestratorPrivacy from '../privacy'
import { register as registerAgentOrchestratorDi } from '../di'
import { AGENT_OWNED_STORAGE_NAMESPACES } from '../lib/privacyStorage'
import {
  AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY,
  createAgentArtifactDataExitService,
  isValidAgentArtifactStorageKey,
} from '../lib/runtime/artifactDataExitService'
import { AGENT_ARTIFACT_FILE_NAMESPACE, putArtifactBytes } from '../lib/runtime/artifactFileStore'
import {
  AGENT_TRACE_ARTIFACT_NAMESPACE,
  AGENT_TRACE_CONTENT_NAMESPACE,
} from '../lib/trace/artifactStore'
import { createTestArtifactEncryption } from './support/artifactEncryption'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock
const findOneWithDecryptionMock = findMod.findOneWithDecryption as jest.Mock

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ART_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const ART_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const ART_FOREIGN_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3'
const ART_FOREIGN_TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4'
const ART_DELETED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5'

function makeContainer(registrations: Record<string, unknown>) {
  const container = createContainer()
  for (const [key, value] of Object.entries(registrations)) {
    container.register(key, asValue(value))
  }
  return container
}

function makeContext(
  scope: { tenantId: string; organizationId: string | null },
  registrations: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal,
): DataExitContext {
  return {
    scope,
    mode: 'plain',
    cursor: null,
    em: {} as DataExitContext['em'],
    container: makeContainer(registrations) as unknown as DataExitContext['container'],
    signal,
    readRows: async () => ({ rows: [], cursor: null }),
  }
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

describe('agent_orchestrator data-exit GDPR return declaration & owner enumeration', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
  })

  it('validates against the shared contract and covers every non-credential entity', () => {
    const validated = validateDataExitDeclaration('agent_orchestrator', agentOrchestratorDataExit)
    const declaredEntities = Object.keys(validated.gdprReturn?.entities ?? {}).sort()
    expect(declaredEntities).toEqual([
      'agent_orchestrator:agent_context_bundle',
      'agent_orchestrator:agent_correction',
      'agent_orchestrator:agent_definition',
      'agent_orchestrator:agent_delegation_grant',
      'agent_orchestrator:agent_eval_assertion',
      'agent_orchestrator:agent_eval_case',
      'agent_orchestrator:agent_eval_case_run',
      'agent_orchestrator:agent_eval_result',
      'agent_orchestrator:agent_eval_set_snapshot',
      'agent_orchestrator:agent_eval_suite_run',
      'agent_orchestrator:agent_guardrail_check',
      'agent_orchestrator:agent_guardrail_set',
      'agent_orchestrator:agent_metric_rollup',
      'agent_orchestrator:agent_model_price_schedule',
      'agent_orchestrator:agent_pricing_discrepancy_review',
      'agent_orchestrator:agent_pricing_watched_model',
      'agent_orchestrator:agent_principal',
      'agent_orchestrator:agent_proposal',
      'agent_orchestrator:agent_run',
      'agent_orchestrator:agent_run_artifact',
      'agent_orchestrator:agent_run_review',
      'agent_orchestrator:agent_setting',
      'agent_orchestrator:agent_span',
      'agent_orchestrator:agent_tool_call',
      'agent_orchestrator:agent_trace_content_retention_cursor',
      'agent_orchestrator:agent_trace_export',
      'agent_orchestrator:process_definition',
      'agent_orchestrator:process_instance',
    ])
    expect(validated.gdprReturn?.externalObjects?.map((source) => [source.id, source.kind])).toEqual([
      ['agent_orchestrator.run_artifacts', 'artifact'],
    ])
  })

  it('projects allowlisted fields and nested leaves while omitting storage keys and opaque payloads', () => {
    const artifactPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_run_artifact']
    const artifactProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        tenant_id: TENANT_A,
        organization_id: ORG_A,
        run_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        file_name: 'summary.pdf',
        mime_type: 'application/pdf',
        file_size: 1024,
        sha256: 'deadbeef',
        storage_key: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/123_summary.pdf.enc`,
        caption: 'Decrypted customer summary',
        source: 'agent_output',
        promoted_attachment_id: null,
        created_at: '2026-12-01T10:00:00.000Z',
        deleted_at: null,
      },
      artifactPolicy,
    )
    expect(artifactProjected.projected).toMatchObject({
      id: ART_1,
      organization_id: ORG_A,
      file_name: 'summary.pdf',
      caption: 'Decrypted customer summary',
    })
    expect(artifactProjected.projected).not.toHaveProperty('storage_key')
    expect(artifactProjected.projected).not.toHaveProperty('tenant_id')
    expect(artifactProjected.omittedFields).toEqual(['storage_key', 'tenant_id'])

    const runPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_run']
    const runProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        tenant_id: TENANT_A,
        organization_id: ORG_A,
        agent_id: 'deal_health',
        source: 'workflow',
        status: 'completed',
        output_artifact_key: 'agent-trace-artifacts/org_x/tenant_y/blob.json',
        input: { prompt: 'opaque' },
        output: { kind: 'artifact', summary: 'Generated PDF summary', internalBlob: { token: 'x' } },
      },
      runPolicy,
    )
    expect(runProjected.projected).toMatchObject({
      id: ART_1,
      agent_id: 'deal_health',
      output: { kind: 'artifact', summary: 'Generated PDF summary' },
    })
    expect(runProjected.omittedFields).toEqual(
      expect.arrayContaining(['input', 'output_artifact_key', 'tenant_id']),
    )
    expect(runProjected.omittedNestedPaths).toEqual(['output.internalBlob.token'])

    const proposalPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_proposal']
    const proposalProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        organization_id: ORG_A,
        agent_id: 'deal_health',
        run_id: ART_2,
        source: 'native',
        disposition: 'approved',
        payload: { rationale: 'Customer requested renewal quote', options: [{ id: 'opt-1' }] },
        guard_results: { passed: true },
      },
      proposalPolicy,
    )
    expect(proposalProjected.projected).toMatchObject({
      payload: { rationale: 'Customer requested renewal quote' },
    })
    expect(proposalProjected.omittedFields).toContain('guard_results')
    expect(proposalProjected.omittedNestedPaths).toContain('payload.options')

    const processPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:process_instance']
    const processProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        organization_id: ORG_A,
        status: 'completed',
        idempotency_key: 'internal-dedupe-1',
        triggered_by: { kind: 'event', ref: 'sales.order.created', secretHint: 'omit' },
        input: { raw: 'opaque' },
      },
      processPolicy,
    )
    expect(processProjected.projected).toMatchObject({
      triggered_by: { kind: 'event', ref: 'sales.order.created' },
    })
    expect(processProjected.omittedFields).toEqual(expect.arrayContaining(['idempotency_key', 'input']))
    expect(processProjected.omittedNestedPaths).toEqual(['triggered_by.secretHint'])

    const toolCallPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_tool_call']
    const toolCallProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        organization_id: ORG_A,
        span_id: ART_2,
        agent_run_id: ART_2,
        tool_name: 'search_customers',
        status: 'ok',
        request_summary: { secretArg: 'omit-me' },
        response_summary: { foreignRecord: 'omit-me' },
        request_artifact_key: `${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/tool-req.json`,
        response_artifact_key: `${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/tool-res.json`,
      },
      toolCallPolicy,
    )
    expect(toolCallProjected.omittedFields).toEqual(
      expect.arrayContaining([
        'request_artifact_key',
        'request_summary',
        'response_artifact_key',
        'response_summary',
      ]),
    )

    const spanPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_span']
    const spanProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        organization_id: ORG_A,
        agent_run_id: ART_2,
        external_span_id: 'span-1',
        sequence: 1,
        name: 'llm.call',
        kind: 'llm',
        status: 'ok',
        attributes: {
          'om.content.request.key': `${AGENT_TRACE_CONTENT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/req.json`,
          'om.content.response.key': `${AGENT_TRACE_CONTENT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/res.json`,
          'om.integrity.raw_output_key': `${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/raw.json`,
        },
      },
      spanPolicy,
    )
    expect(spanProjected.projected).not.toHaveProperty('attributes')
    expect(spanProjected.omittedFields).toContain('attributes')

    const guardrailPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_guardrail_check']
    const guardrailProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        organization_id: ORG_A,
        agent_run_id: ART_2,
        guardrail_set_version: 'v1',
        capability: 'customer.summary',
        phase: 'output',
        kind: 'grounding',
        result: 'warn',
        evidence: {
          rawOutput: {
            key: `${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/raw-output.json`,
          },
        },
      },
      guardrailPolicy,
    )
    expect(guardrailProjected.projected).not.toHaveProperty('evidence')
    expect(guardrailProjected.omittedFields).toContain('evidence')

    const bundlePolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_context_bundle']
    const bundleProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        organization_id: ORG_A,
        agent_run_id: ART_2,
        capability: 'customer.summary',
        token_budget: 4000,
        tokens_used: 320,
        routed_sources: [{ kind: 'record', ref: 'secret' }],
        pruned_sources: [{ kind: 'record', ref: 'pruned' }],
        sources: [{ factId: 'f1' }],
        redaction_applied: [{ field: 'email', rule: 'mask' }],
        payload_ref: `${AGENT_TRACE_CONTENT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/ctx.json`,
      },
      bundlePolicy,
    )
    expect(bundleProjected.omittedFields).toEqual(
      expect.arrayContaining([
        'payload_ref',
        'pruned_sources',
        'redaction_applied',
        'routed_sources',
        'sources',
      ]),
    )

    const defPolicy = agentOrchestratorDataExit.gdprReturn!.entities!['agent_orchestrator:agent_definition']
    const defProjected = projectGdprReturnRecord(
      {
        id: ART_1,
        tenant_id: TENANT_A,
        organization_id: ORG_A,
        agent_id: 'custom.triage',
        slug: 'triage',
        version: 1,
        lifecycle: 'published',
        definition_hash: 'sha256:abc',
        label: 'Triage Agent',
        description: 'Triages tickets',
        agent_type: 'researcher',
        result_kind: 'research',
        instructions: 'Secret prompt instructions',
        sample_input: { customer: 'Alice' },
        tools: [],
        skills: [],
        required_features: ['agent_orchestrator.agents.run'],
      },
      defPolicy,
    )
    expect(defProjected.projected).toMatchObject({
      id: ART_1,
      agent_id: 'custom.triage',
      slug: 'triage',
      version: 1,
    })
    expect(defProjected.projected).not.toHaveProperty('instructions')
    expect(defProjected.projected).not.toHaveProperty('sample_input')
    expect(defProjected.omittedFields).toEqual(expect.arrayContaining(['instructions', 'sample_input', 'tenant_id']))
  })

  it('keeps privacy derivedStores in lockstep with data-exit externalObjects (only agent-run-artifacts streams)', () => {
    const runsClass = agentOrchestratorPrivacy.dataClasses.find((entry) => entry.id === 'agent_orchestrator.runs')
    expect(runsClass).toBeDefined()
    expect(runsClass?.derivedStores).toEqual([
      AGENT_ARTIFACT_FILE_NAMESPACE,
      AGENT_TRACE_ARTIFACT_NAMESPACE,
      AGENT_TRACE_CONTENT_NAMESPACE,
    ])
    expect(runsClass?.derivedStores).toEqual([...AGENT_OWNED_STORAGE_NAMESPACES])

    const externalSources = agentOrchestratorDataExit.gdprReturn?.externalObjects ?? []
    expect(externalSources).toHaveLength(1)
    expect(externalSources[0]?.id).toBe('agent_orchestrator.run_artifacts')
    expect(externalSources[0]?.kind).toBe('artifact')
    expect(externalSources.some((source) => source.id.includes('trace'))).toBe(false)
  })

  it('enumerates strictly scoped live artifacts via DI and never exposes raw S3 storage keys or prefixes', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: ART_2,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        mimeType: 'application/pdf',
        fileSize: 4096,
        storageKey: `prod-prefix/${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/1700_abcd_secret-name.pdf.enc`,
        deletedAt: null,
      },
      {
        id: ART_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        mimeType: 'text/csv',
        fileSize: 512,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/1701_ef01_report.csv.enc`,
        deletedAt: null,
      },
      {
        id: ART_FOREIGN_ORG,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        mimeType: 'text/plain',
        fileSize: 100,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_B}/tenant_${TENANT_A}/foreign.txt.enc`,
        deletedAt: null,
      },
      {
        id: ART_FOREIGN_TENANT,
        tenantId: TENANT_B,
        organizationId: ORG_A,
        mimeType: 'text/plain',
        fileSize: 100,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_B}/other.txt.enc`,
        deletedAt: null,
      },
      {
        id: ART_DELETED,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        mimeType: 'text/plain',
        fileSize: 100,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/deleted.txt.enc`,
        deletedAt: new Date('2026-12-01T10:00:00.000Z'),
      },
    ])

    const resolveService = jest.fn(async () => ({ download: jest.fn() }))
    const container = makeContainer({
      em: {},
      storageService: { _resolveService: resolveService },
    })
    const service = createAgentArtifactDataExitService(container)
    const source = agentOrchestratorDataExit.gdprReturn!.externalObjects![0]
    const refs = await source.enumerate(
      makeContext(
        { tenantId: TENANT_A, organizationId: ORG_A },
        { [AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY]: service },
      ),
    )

    expect(refs).toEqual([
      {
        id: ART_1,
        path: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/${ART_1}`,
        contentType: 'text/csv',
        sizeBytes: 512,
      },
      {
        id: ART_2,
        path: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/${ART_2}`,
        contentType: 'application/pdf',
        sizeBytes: 4096,
      },
    ])
    expect(JSON.stringify(refs)).not.toContain('prod-prefix')
    expect(JSON.stringify(refs)).not.toContain('1700_abcd_secret-name.pdf.enc')
    expect(resolveService).toHaveBeenCalledTimes(1)
    expect(resolveService).toHaveBeenCalledWith({ tenantId: TENANT_A, organizationId: ORG_A })
  })

  it('supports tenant-wide enumeration across organizations while checking storage per org', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: ART_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        mimeType: 'text/plain',
        fileSize: 10,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/a.txt.enc`,
        deletedAt: null,
      },
      {
        id: ART_2,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        mimeType: 'text/plain',
        fileSize: 20,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_B}/tenant_${TENANT_A}/b.txt.enc`,
        deletedAt: null,
      },
      {
        id: ART_FOREIGN_TENANT,
        tenantId: TENANT_B,
        organizationId: ORG_B,
        mimeType: 'text/plain',
        fileSize: 30,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_B}/tenant_${TENANT_B}/c.txt.enc`,
        deletedAt: null,
      },
    ])

    const resolveService = jest.fn(async () => ({ download: jest.fn() }))
    const service = createAgentArtifactDataExitService(
      makeContainer({ em: {}, storageService: { _resolveService: resolveService } }),
    )
    const refs = await service.enumerateForDataExit({ tenantId: TENANT_A, organizationId: null })

    expect(refs.map((ref) => ref.id)).toEqual([ART_1, ART_2])
    expect(resolveService).toHaveBeenCalledTimes(2)
    expect(resolveService).toHaveBeenCalledWith({ tenantId: TENANT_A, organizationId: ORG_A })
    expect(resolveService).toHaveBeenCalledWith({ tenantId: TENANT_A, organizationId: ORG_B })
  })

  it('rejects in-scope rows with invalid, traversal, or cross-scope storage keys without leaking raw keys', async () => {
    const badKeys = [
      '../../../etc/passwd',
      `/abs/${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/a.enc`,
      `data_exit/org_${ORG_A}/tenant_${TENANT_A}/part-0001.zip`,
      `prefix/data_exit/${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/a.enc`,
      `other-namespace/org_${ORG_A}/tenant_${TENANT_A}/a.enc`,
      `${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/1700_a_run-output.json`,
      `prod-prefix/${AGENT_TRACE_ARTIFACT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/1700_a_tool-req.json`,
      `${AGENT_TRACE_CONTENT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/1700_a_llm-request.json`,
      `prod-prefix/${AGENT_TRACE_CONTENT_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/1700_a_context.json`,
      `${AGENT_TRACE_ARTIFACT_NAMESPACE}/${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/nested.enc`,
      `${AGENT_TRACE_CONTENT_NAMESPACE}/${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/nested.enc`,
      `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_shared/tenant_shared/shared.enc`,
      `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_shared/tenant_${TENANT_A}/shared-org.enc`,
      `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_shared/shared-tenant.enc`,
      `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/nested/extra.enc`,
      `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_B}/tenant_${TENANT_A}/cross-org.enc`,
      `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_B}/cross-tenant.enc`,
      `s3://AKIA_SECRET:PASS@bucket/${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/a.enc`,
    ]

    // Explicitly reject org_shared/tenant_shared even if caller supplies literal "shared" IDs.
    expect(
      isValidAgentArtifactStorageKey(
        `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_shared/tenant_shared/shared.enc`,
        'shared',
        'shared',
      ),
    ).toBe(false)
    expect(
      isValidAgentArtifactStorageKey(
        `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/ok.enc`,
        TENANT_A,
        ORG_A,
      ),
    ).toBe(true)
    expect(
      isValidAgentArtifactStorageKey(
        `prod-prefix/${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/ok.enc`,
        TENANT_A,
        ORG_A,
      ),
    ).toBe(true)

    const resolveService = jest.fn(async () => ({ download: jest.fn() }))
    const service = createAgentArtifactDataExitService(
      makeContainer({ em: {}, storageService: { _resolveService: resolveService } }),
    )

    for (const badKey of badKeys) {
      expect(isValidAgentArtifactStorageKey(badKey, TENANT_A, ORG_A)).toBe(false)
      findWithDecryptionMock.mockResolvedValueOnce([
        {
          id: ART_1,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          mimeType: 'application/pdf',
          fileSize: 64,
          storageKey: badKey,
          deletedAt: null,
        },
      ])
      let thrown: Error | null = null
      try {
        await service.enumerateForDataExit({ tenantId: TENANT_A, organizationId: ORG_A })
      } catch (error) {
        thrown = error as Error
      }
      expect(thrown?.message).toBe('[internal] agent_artifact_storage_boundary_violation')
      expect(thrown?.message).not.toContain(badKey)

      findOneWithDecryptionMock.mockResolvedValueOnce({
        id: ART_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        fileName: 'blocked.enc',
        mimeType: 'application/octet-stream',
        fileSize: 64,
        storageKey: badKey,
        deletedAt: null,
      })
      let openThrown: Error | null = null
      try {
        await service.openArtifactStream({ tenantId: TENANT_A, organizationId: ORG_A }, ART_1)
      } catch (error) {
        openThrown = error as Error
      }
      expect(openThrown?.message).toBe('[internal] agent_artifact_storage_boundary_violation')
      expect(openThrown?.message).not.toContain(badKey)
    }
    expect(resolveService).not.toHaveBeenCalled()
  })

  it('fails closed on missing DI service and missing or failing storage without leaking secrets', async () => {
    const source = agentOrchestratorDataExit.gdprReturn!.externalObjects![0]
    await expect(
      source.enumerate(makeContext({ tenantId: TENANT_A, organizationId: ORG_A }, {})),
    ).rejects.toThrow('[internal] agent_orchestrator_data_exit_service_unavailable')

    // Zero artifacts in scope succeeds even when storageService is not registered.
    findWithDecryptionMock.mockResolvedValueOnce([])
    const noStorageService = createAgentArtifactDataExitService(makeContainer({ em: {} }))
    expect(await noStorageService.enumerateForDataExit({ tenantId: TENANT_A, organizationId: ORG_A })).toEqual([])

    // In-scope artifact with missing storageService fails closed.
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: ART_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        mimeType: 'application/pdf',
        fileSize: 64,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/report.pdf.enc`,
        deletedAt: null,
      },
    ])
    await expect(
      noStorageService.enumerateForDataExit({ tenantId: TENANT_A, organizationId: ORG_A }),
    ).rejects.toThrow('[internal] agent_artifact_storage_unavailable')

    // In-scope artifact with failing storageService._resolveService fails closed without leaking credentials.
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: ART_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        mimeType: 'application/pdf',
        fileSize: 64,
        storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/report.pdf.enc`,
        deletedAt: null,
      },
    ])
    const failingService = createAgentArtifactDataExitService(
      makeContainer({
        em: {},
        storageService: {
          _resolveService: async () => {
            throw new Error('S3_SECRET_ACCESS_KEY=super-secret-value endpoint=https://internal.s3')
          },
        },
      }),
    )
    let thrown: Error | null = null
    try {
      await failingService.enumerateForDataExit({ tenantId: TENANT_A, organizationId: ORG_A })
    } catch (error) {
      thrown = error as Error
    }
    expect(thrown?.message).toBe('[internal] agent_artifact_storage_unavailable')
    expect(thrown?.message).not.toContain('super-secret-value')
    expect(thrown?.message).not.toContain('internal.s3')
  })

  it('streams decrypted artifact bytes through openArtifactStream and enforces scope and unreadable storage checks', async () => {
    const encryption = createTestArtifactEncryption()
    const blobs = new Map<string, Buffer>()
    const key = `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_A}/tenant_${TENANT_A}/1700_statement.pdf.enc`
    const storageProxy = {
      _resolveService: async () => ({
        async upload({ buffer }: { buffer: Buffer }) {
          blobs.set(key, buffer)
          return { key }
        },
        async download({ key: requestedKey }: { key: string }) {
          const buffer = blobs.get(requestedKey)
          if (!buffer) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' })
          return { buffer }
        },
        async delete() {},
      }),
    }
    const container = makeContainer({
      em: {},
      storageService: storageProxy,
      tenantEncryptionService: encryption.service,
    })

    const payload = Buffer.from('%PDF-1.7 Decrypted GDPR artifact payload', 'utf8')
    const storedKey = await putArtifactBytes(container, { tenantId: TENANT_A, organizationId: ORG_A }, {
      buffer: payload,
      fileName: 'statement.pdf',
      mimeType: 'application/pdf',
    })
    expect(storedKey).toBe(key)

    const service = createAgentArtifactDataExitService(container)

    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: ART_1,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      fileName: 'statement.pdf',
      mimeType: 'application/pdf',
      fileSize: payload.length,
      storageKey: key,
      deletedAt: null,
    })
    const opened = await service.openArtifactStream({ tenantId: TENANT_A, organizationId: ORG_A }, ART_1)
    expect(opened.id).toBe(ART_1)
    expect(opened.fileName).toBe('statement.pdf')
    expect(await readStreamToBuffer(opened.stream)).toEqual(payload)

    // Cross-org row returned defensively is rejected.
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: ART_FOREIGN_ORG,
      tenantId: TENANT_A,
      organizationId: ORG_B,
      fileName: 'secret.pdf',
      mimeType: 'application/pdf',
      fileSize: 10,
      storageKey: `${AGENT_ARTIFACT_FILE_NAMESPACE}/org_${ORG_B}/tenant_${TENANT_A}/secret.pdf.enc`,
      deletedAt: null,
    })
    await expect(
      service.openArtifactStream({ tenantId: TENANT_A, organizationId: ORG_A }, ART_FOREIGN_ORG),
    ).rejects.toThrow('[internal] agent_artifact_not_found')

    // Missing object in storage fails closed as unreadable.
    blobs.delete(key)
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: ART_1,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      fileName: 'statement.pdf',
      mimeType: 'application/pdf',
      fileSize: payload.length,
      storageKey: key,
      deletedAt: null,
    })
    await expect(
      service.openArtifactStream({ tenantId: TENANT_A, organizationId: ORG_A }, ART_1),
    ).rejects.toThrow('[internal] agent_artifact_unreadable')
  })

  it('registers agentArtifactDataExitService through agent_orchestrator module DI', () => {
    const container = createContainer()
    registerAgentOrchestratorDi(container)
    expect(container.hasRegistration(AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY)).toBe(true)
  })
})
