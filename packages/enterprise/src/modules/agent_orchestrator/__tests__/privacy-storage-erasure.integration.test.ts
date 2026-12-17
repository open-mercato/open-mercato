import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type {
  PrivacyEraseOptions,
  PrivacyEraseReceiptTransaction,
  PrivacyEraseResult,
  PrivacyHandler,
  PrivacyRequest,
} from '@open-mercato/shared/modules/privacy'
import {
  AgentContextBundle,
  AgentCorrection,
  AgentEvalCase,
  AgentEvalCaseRun,
  AgentEvalResult,
  AgentEvalSetSnapshot,
  AgentGuardrailCheck,
  AgentProposal,
  AgentRun,
  AgentRunArtifact,
  AgentRunReview,
  AgentRunSession,
  AgentSpan,
  AgentToolCall,
  ProcessInstance,
} from '../data/entities'
import { register as registerAgentOrchestratorDi } from '../di'
import { attachRawOutputPointer } from '../lib/guardrails/integrity/pipeline'
import { MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE } from '../lib/privacyStorage'
import {
  AGENT_ARTIFACT_FILE_NAMESPACE,
  getArtifactBytes,
  putArtifactBytesResult,
} from '../lib/runtime/artifactFileStore'
import { storeRunRawOutput } from '../lib/runtime/integrityRunSupport'
import { offloadLlmContentEntries } from '../lib/runtime/nativeContentOffload'
import {
  AGENT_TRACE_ARTIFACT_NAMESPACE,
  AGENT_TRACE_CONTENT_NAMESPACE,
  ARTIFACT_REFS,
  putArtifact,
  putArtifactResult,
  readArtifact,
} from '../lib/trace/artifactStore'
import { OM_LLM_ATTRIBUTES } from '../lib/trace/genAiAttributes'
import { createTestArtifactEncryption } from './support/artifactEncryption'

type StorageTenantScope = {
  tenantId: string | null | undefined
  organizationId: string | null | undefined
}

type DiskS3Harness = {
  rootDir: string
  bucket: string
  endpoint: string
  listRequests: number
  deleteRequests: string[]
  failDeleteKeys: Set<string>
  return404OnMissingDelete: boolean
  storageServiceProxy: {
    _resolveService(scope: StorageTenantScope): Promise<{
      upload(input: {
        namespace: string
        fileName: string
        buffer: Buffer
        contentType?: string
        scope: StorageTenantScope
      }): Promise<{ key: string }>
      download(input: { key: string; scope: StorageTenantScope }): Promise<{ buffer: Buffer; contentType?: string }>
      delete(input: { key: string; scope: StorageTenantScope }): Promise<void>
      list(input: { prefix: string; scope: StorageTenantScope }): Promise<{ files: Array<{ key: string }>; truncated: boolean }>
    }>
  }
  putDirect(key: string, body: Buffer): Promise<void>
  existsOnDisk(key: string): Promise<boolean>
  readRawFromDisk(key: string): Promise<Buffer>
  close(): Promise<void>
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => resolveBody(Buffer.concat(chunks)))
    req.on('error', rejectBody)
  })
}

async function streamToBuffer(stream: unknown): Promise<Buffer> {
  if (!stream) return Buffer.alloc(0)
  const candidate = stream as { transformToByteArray?: () => Promise<Uint8Array> }
  if (typeof candidate.transformToByteArray === 'function') {
    return Buffer.from(await candidate.transformToByteArray())
  }
  const chunks: Buffer[] = []
  for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function assertKeyAddressableByScope(key: string, scope: StorageTenantScope, pathPrefix = ''): void {
  const normalized = key.replace(/^\/+/, '')
  const trimmedPrefix = pathPrefix.replace(/^\/+/, '')
  const relative = trimmedPrefix && normalized.startsWith(trimmedPrefix)
    ? normalized.slice(trimmedPrefix.length).replace(/^\/+/, '')
    : normalized
  const parts = relative.split('/').filter(Boolean)
  const scopeIndex = parts.findIndex((part, idx) => part.startsWith('org_') && parts[idx + 1]?.startsWith('tenant_'))
  if (scopeIndex < 0) throw new Error('[internal] S3 key is not scoped to the active tenant')
  const orgSegment = parts[scopeIndex]
  const tenantSegment = parts[scopeIndex + 1]
  if (orgSegment === 'org_shared' && tenantSegment === 'tenant_shared') return
  if (orgSegment !== `org_${scope.organizationId}` || tenantSegment !== `tenant_${scope.tenantId}`) {
    throw new Error('[internal] S3 key is not scoped to the active tenant')
  }
}

/**
 * Real disk-backed HTTP S3-compatible storage harness driven through `@aws-sdk/client-s3`
 * `S3Client` (`PutObjectCommand` / `GetObjectCommand` / `DeleteObjectCommand`) and the
 * exact `storage_s3` key layout (`<prefix><namespace>/org_<orgId>/tenant_<tenantId>/<ts>_<rand>_<file>`).
 * Explicitly tracks any `ListObjectsV2` / `list()` calls so tests prove zero bucket enumeration.
 */
async function createDiskS3Harness(pathPrefix = 'env/test/'): Promise<DiskS3Harness> {
  const rootDir = await mkdtemp(join(tmpdir(), 'om-agent-privacy-s3-'))
  const bucket = 'agent-privacy-bucket'
  const bucketRoot = resolve(rootDir, bucket)
  await mkdir(bucketRoot, { recursive: true })

  let listRequests = 0
  const deleteRequests: string[] = []
  const failDeleteKeys = new Set<string>()
  const harnessState = { return404OnMissingDelete: true }

  const keyToFilePath = (key: string): string => {
    const clean = key.replace(/^\/+/, '')
    const full = resolve(bucketRoot, clean)
    if (!full.startsWith(`${bucketRoot}/`) && full !== bucketRoot) {
      throw new Error('path traversal outside bucket root')
    }
    return full
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const rawPath = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    const slashIndex = rawPath.indexOf('/')
    const reqBucket = slashIndex >= 0 ? rawPath.slice(0, slashIndex) : rawPath
    const objectKey = slashIndex >= 0 ? rawPath.slice(slashIndex + 1) : ''

    if (reqBucket !== bucket) {
      res.writeHead(404, { 'Content-Type': 'application/xml' })
      res.end('<Error><Code>NoSuchBucket</Code></Error>')
      return
    }

    if (req.method === 'GET' && (!objectKey || url.searchParams.has('list-type'))) {
      listRequests += 1
      res.writeHead(403, { 'Content-Type': 'application/xml' })
      res.end('<Error><Code>AccessDenied</Code><Message>Bucket enumeration is forbidden</Message></Error>')
      return
    }

    const filePath = keyToFilePath(objectKey)

    if (req.method === 'PUT') {
      const body = await readRequestBody(req)
      await mkdir(dirname(filePath), { recursive: true })
      await writeFile(filePath, body)
      res.writeHead(200, { ETag: '"ok"' })
      res.end()
      return
    }

    if (req.method === 'GET') {
      try {
        const body = await readFile(filePath)
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(body.length),
        })
        res.end(body)
      } catch {
        res.writeHead(404, { 'Content-Type': 'application/xml' })
        res.end('<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>')
      }
      return
    }

    if (req.method === 'DELETE') {
      deleteRequests.push(objectKey)
      if (failDeleteKeys.has(objectKey)) {
        res.writeHead(503, { 'Content-Type': 'application/xml' })
        res.end('<Error><Code>ServiceUnavailable</Code><Message>Injected S3 503</Message></Error>')
        return
      }
      try {
        await unlink(filePath)
        res.writeHead(204)
        res.end()
      } catch {
        if (harnessState.return404OnMissingDelete) {
          res.writeHead(404, { 'Content-Type': 'application/xml' })
          res.end('<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>')
        } else {
          res.writeHead(204)
          res.end()
        }
      }
      return
    }

    res.writeHead(405)
    res.end()
  }

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      res.writeHead(500)
      res.end(String(err))
    })
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('failed to bind local S3 server')
  const endpoint = `http://127.0.0.1:${address.port}`

  const s3 = new S3Client({
    endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: 'test-key', secretAccessKey: 'test-secret' },
  })

  const storageService = {
    async upload(input: {
      namespace: string
      fileName: string
      buffer: Buffer
      contentType?: string
      scope: StorageTenantScope
    }): Promise<{ key: string }> {
      const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
      const uniqueSuffix = randomUUID().replace(/-/g, '').slice(0, 12)
      const key = `${pathPrefix}${input.namespace}/org_${input.scope.organizationId}/tenant_${input.scope.tenantId}/${Date.now()}_${uniqueSuffix}_${safeName}`
      assertKeyAddressableByScope(key, input.scope, pathPrefix)
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: input.buffer, ContentType: input.contentType }))
      return { key }
    },
    async download(input: { key: string; scope: StorageTenantScope }): Promise<{ buffer: Buffer; contentType?: string }> {
      assertKeyAddressableByScope(input.key, input.scope, pathPrefix)
      const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: input.key }))
      const buffer = await streamToBuffer(response.Body)
      return { buffer, contentType: response.ContentType }
    },
    async delete(input: { key: string; scope: StorageTenantScope }): Promise<void> {
      assertKeyAddressableByScope(input.key, input.scope, pathPrefix)
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: input.key }))
    },
    async list(): Promise<{ files: Array<{ key: string }>; truncated: boolean }> {
      listRequests += 1
      throw new Error('Bucket enumeration via storageService.list is forbidden during subject erasure')
    },
  }

  return {
    rootDir,
    bucket,
    endpoint,
    get listRequests() {
      return listRequests
    },
    deleteRequests,
    failDeleteKeys,
    get return404OnMissingDelete() {
      return harnessState.return404OnMissingDelete
    },
    set return404OnMissingDelete(value: boolean) {
      harnessState.return404OnMissingDelete = value
    },
    storageServiceProxy: {
      async _resolveService(scope) {
        if (!scope.tenantId || !scope.organizationId) {
          throw new Error('S3 storage integration requires tenant and organization scope')
        }
        return storageService
      },
    },
    async putDirect(key: string, body: Buffer) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }))
    },
    async existsOnDisk(key: string) {
      try {
        await stat(keyToFilePath(key))
        return true
      } catch {
        return false
      }
    },
    async readRawFromDisk(key: string) {
      return readFile(keyToFilePath(key))
    },
    async close() {
      s3.destroy()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      await rm(rootDir, { recursive: true, force: true })
    },
  }
}

type InMemoryDbState = {
  processes: ProcessInstance[]
  runs: AgentRun[]
  spans: AgentSpan[]
  toolCalls: AgentToolCall[]
  contextBundles: AgentContextBundle[]
  guardrailChecks: AgentGuardrailCheck[]
  artifacts: AgentRunArtifact[]
}

function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === '$or' && Array.isArray(expected)) {
      if (!expected.some((branch) => matchesWhere(row, branch as Record<string, unknown>))) return false
      continue
    }
    const actual = row[key]
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date)) {
      const ops = expected as Record<string, unknown>
      if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(actual)) return false
      if ('$nin' in ops && Array.isArray(ops.$nin) && ops.$nin.includes(actual)) return false
      continue
    }
    if (actual !== expected) return false
  }
  return true
}

function createInMemoryEntityManager(state: InMemoryDbState): EntityManager {
  const tableFor = (entity: unknown): Array<Record<string, unknown>> => {
    if (entity === ProcessInstance) return state.processes as unknown as Array<Record<string, unknown>>
    if (entity === AgentRun) return state.runs as unknown as Array<Record<string, unknown>>
    if (entity === AgentSpan) return state.spans as unknown as Array<Record<string, unknown>>
    if (entity === AgentToolCall) return state.toolCalls as unknown as Array<Record<string, unknown>>
    if (entity === AgentContextBundle) return state.contextBundles as unknown as Array<Record<string, unknown>>
    if (entity === AgentGuardrailCheck) return state.guardrailChecks as unknown as Array<Record<string, unknown>>
    if (entity === AgentRunArtifact) return state.artifacts as unknown as Array<Record<string, unknown>>
    return []
  }

  const emLike = {
    async find(entity: unknown, where: Record<string, unknown>) {
      return tableFor(entity).filter((row) => matchesWhere(row, where)).map((row) => ({ ...row }))
    },
    async nativeUpdate(entity: unknown, where: Record<string, unknown>, patch: Record<string, unknown>) {
      let count = 0
      for (const row of tableFor(entity)) {
        if (matchesWhere(row, where)) {
          Object.assign(row, patch)
          count += 1
        }
      }
      return count
    },
    async nativeDelete(entity: unknown, where: Record<string, unknown>) {
      const rows = tableFor(entity)
      let deleted = 0
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (matchesWhere(rows[i]!, where)) {
          rows.splice(i, 1)
          deleted += 1
        }
      }
      return deleted
    },
    fork() {
      return emLike
    },
    async transactional<T>(fn: (tx: EntityManager) => Promise<T>): Promise<T> {
      return fn(emLike as unknown as EntityManager)
    },
  }

  return emLike as unknown as EntityManager
}

describe('agent_orchestrator real S3 HTTP/disk storage erasure integration', () => {
  let harness: DiskS3Harness

  beforeEach(async () => {
    harness = await createDiskS3Harness('env/test/')
  })

  afterEach(async () => {
    await harness.close()
  })

  it('erases all real offloaded trace/content/artifact objects via DI handler, preserves shared/other-tenant blobs, recovers from HTTP 503, and never enumerates buckets', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const otherTenantId = randomUUID()
    const otherOrgId = randomUUID()
    const subjectId = randomUUID()
    const survivingSubjectId = randomUUID()
    const scope = { tenantId, organizationId }
    const otherScope = { tenantId: otherTenantId, organizationId: otherOrgId }

    const encryption = createTestArtifactEncryption()
    const dbState: InMemoryDbState = {
      processes: [],
      runs: [],
      spans: [],
      toolCalls: [],
      contextBundles: [],
      guardrailChecks: [],
      artifacts: [],
    }
    const em = createInMemoryEntityManager(dbState)

    const container = createContainer()
    container.register({
      em: asValue(em),
      storageService: asValue(harness.storageServiceProxy),
      tenantEncryptionService: asValue(encryption.service),
    })
    registerAgentOrchestratorDi(container as never)

    // 1. Upload real encrypted blobs through every real runtime offload path
    const runOutputKey = await putArtifact(container, scope, ARTIFACT_REFS.runOutput, {
      secretCustomerNote: 'PII-OUTPUT-MARKER-1',
    })
    const toolReq = await putArtifactResult(container, scope, ARTIFACT_REFS.toolRequest, {
      query: 'PII-TOOL-REQ-MARKER-2',
    })
    const toolRes = await putArtifactResult(container, scope, ARTIFACT_REFS.toolResponse, {
      result: 'PII-TOOL-RES-MARKER-3',
    })
    const rawOutputPointer = await storeRunRawOutput(
      container as never,
      { tenantId, organizationId, agentId: 'triage-agent' } as never,
      'run-1',
      { preRepairText: 'PII-RAW-OUTPUT-MARKER-4' },
    )
    const llmOutcomes = await offloadLlmContentEntries(
      container,
      scope,
      [
        {
          label: 'call-1',
          content: {
            request: {
              messages: [{ role: 'user', content: 'PII-LLM-REQ-MARKER-5' }],
            },
            response: {
              text: 'PII-LLM-RES-MARKER-6',
            },
          },
        },
      ],
      { redactPii: false },
    )
    const contextPayloadKey = await putArtifact(
      container,
      scope,
      ARTIFACT_REFS.contextPayload,
      { records: [{ customer: 'PII-CONTEXT-MARKER-7' }] },
      AGENT_TRACE_CONTENT_NAMESPACE,
    )
    const runArtifact = await putArtifactBytesResult(container, scope, {
      buffer: Buffer.from('%PDF-1.7 PII-FILE-ARTIFACT-MARKER-8', 'utf8'),
      fileName: 'case-summary.pdf',
      mimeType: 'application/pdf',
    })

    // 2. Upload preserved objects:
    //    (a) DB-shared context payload referenced by BOTH erased run and surviving run
    const dbSharedContextKey = await putArtifact(
      container,
      scope,
      ARTIFACT_REFS.contextPayload,
      { sharedKnowledge: 'SURVIVING-SHARED-CONTEXT-MARKER' },
      AGENT_TRACE_CONTENT_NAMESPACE,
    )
    //    (b) Shared namespace object (`org_shared/tenant_shared`)
    const sharedNamespaceKey = `env/test/${AGENT_TRACE_CONTENT_NAMESPACE}/org_shared/tenant_shared/${Date.now()}_shared123_template.json`
    await harness.putDirect(sharedNamespaceKey, Buffer.from(JSON.stringify({ input: JSON.stringify({ shared: true }) }), 'utf8'))
    //    (c) Another tenant's offloaded trace output
    const otherTenantOutputKey = await putArtifact(container, otherScope, ARTIFACT_REFS.runOutput, {
      otherTenant: 'OTHER-TENANT-MARKER',
    })

    expect(runOutputKey).toBeTruthy()
    expect(toolReq.status).toBe('stored')
    expect(toolRes.status).toBe('stored')
    expect(rawOutputPointer).toEqual({ key: expect.any(String), status: 'stored' })
    expect(llmOutcomes[0]?.requestKey).toBeTruthy()
    expect(llmOutcomes[0]?.responseKey).toBeTruthy()
    expect(contextPayloadKey).toBeTruthy()
    expect(runArtifact.status).toBe('stored')
    expect(dbSharedContextKey).toBeTruthy()
    expect(otherTenantOutputKey).toBeTruthy()

    const eligibleKeys = [
      runOutputKey!,
      toolReq.status === 'stored' ? toolReq.key : '',
      toolRes.status === 'stored' ? toolRes.key : '',
      rawOutputPointer.key!,
      llmOutcomes[0]!.requestKey!,
      llmOutcomes[0]!.responseKey!,
      contextPayloadKey!,
      runArtifact.status === 'stored' ? runArtifact.key : '',
    ]
    const preservedKeys = [dbSharedContextKey!, sharedNamespaceKey, otherTenantOutputKey!]

    // Verify all blobs exist on disk and are sealed (no plaintext PII markers on disk)
    for (const key of [...eligibleKeys, ...preservedKeys]) {
      expect(await harness.existsOnDisk(key)).toBe(true)
    }
    expect((await harness.readRawFromDisk(runOutputKey!)).toString('utf8')).not.toContain('PII-OUTPUT-MARKER-1')
    expect(await readArtifact(container, scope, ARTIFACT_REFS.runOutput, runOutputKey!)).toEqual({
      status: 'ok',
      value: { secretCustomerNote: 'PII-OUTPUT-MARKER-1' },
    })
    expect((await getArtifactBytes(container, scope, runArtifact.status === 'stored' ? runArtifact.key : ''))?.toString('utf8'))
      .toContain('PII-FILE-ARTIFACT-MARKER-8')

    // Populate DB rows for erased subject + surviving other subject
    const wfErasedId = randomUUID()
    const runErasedId = randomUUID()
    const spanManifestId = randomUUID()
    const spanLlmId = randomUUID()
    const toolCallId = randomUUID()
    const bundleOwnedId = randomUUID()
    const bundleSharedErasedId = randomUUID()
    const guardrailCheckId = randomUUID()
    const artifactRowId = randomUUID()

    const verdict = attachRawOutputPointer(
      {
        result: 'warn',
        checks: [{ kind: 'evidence_quote', result: 'warn', guardrailSetVersion: 'v1', evidence: { ruleId: 'r1', repaired: 1 } }],
      },
      [0],
      rawOutputPointer,
    )

    dbState.processes.push(
      { id: randomUUID(), tenantId, organizationId, subjectId, status: 'completed', workflowInstanceId: wfErasedId } as ProcessInstance,
      { id: randomUUID(), tenantId, organizationId, subjectId: survivingSubjectId, status: 'completed', workflowInstanceId: randomUUID() } as ProcessInstance,
    )
    dbState.runs.push(
      { id: runErasedId, tenantId, organizationId, workflowInstanceId: wfErasedId, outputArtifactKey: runOutputKey } as AgentRun,
    )
    dbState.spans.push(
      {
        id: spanManifestId,
        tenantId,
        organizationId,
        agentRunId: runErasedId,
        kind: 'run',
        attributes: { [MANIFEST_RAW_OUTPUT_KEY_ATTRIBUTE]: rawOutputPointer.key },
      } as AgentSpan,
      {
        id: spanLlmId,
        tenantId,
        organizationId,
        agentRunId: runErasedId,
        kind: 'llm',
        attributes: {
          [OM_LLM_ATTRIBUTES.contentRequestKey]: llmOutcomes[0]!.requestKey,
          [OM_LLM_ATTRIBUTES.contentResponseKey]: llmOutcomes[0]!.responseKey,
        },
      } as AgentSpan,
      {
        id: randomUUID(),
        tenantId,
        organizationId,
        agentRunId: runErasedId,
        kind: 'llm',
        attributes: {
          [OM_LLM_ATTRIBUTES.contentRequestKey]: sharedNamespaceKey,
        },
      } as AgentSpan,
    )
    dbState.toolCalls.push({
      id: toolCallId,
      tenantId,
      organizationId,
      agentRunId: runErasedId,
      requestArtifactKey: toolReq.status === 'stored' ? toolReq.key : null,
      responseArtifactKey: toolRes.status === 'stored' ? toolRes.key : null,
    } as AgentToolCall)
    dbState.contextBundles.push(
      { id: bundleOwnedId, tenantId, organizationId, agentRunId: runErasedId, payloadRef: contextPayloadKey } as AgentContextBundle,
      { id: bundleSharedErasedId, tenantId, organizationId, agentRunId: runErasedId, payloadRef: dbSharedContextKey } as AgentContextBundle,
      // Surviving bundle owned by another run still referencing dbSharedContextKey!
      { id: randomUUID(), tenantId, organizationId, agentRunId: randomUUID(), payloadRef: dbSharedContextKey } as AgentContextBundle,
    )
    dbState.guardrailChecks.push({
      id: guardrailCheckId,
      tenantId,
      organizationId,
      agentRunId: runErasedId,
      evidence: verdict.checks[0]!.evidence,
    } as AgentGuardrailCheck)
    dbState.artifacts.push({
      id: artifactRowId,
      tenantId,
      organizationId,
      runId: runErasedId,
      storageKey: runArtifact.status === 'stored' ? runArtifact.key : '',
      deletedAt: null,
    } as AgentRunArtifact)

    // Resolve the REAL DI-registered handler
    const handler = container.resolve<PrivacyHandler>('agentOrchestratorPrivacyHandler')
    const request: PrivacyRequest = {
      scope,
      subject: { kind: 'customers:person', id: subjectId },
      lookup: {},
    }

    let committedReceipt: PrivacyEraseResult | undefined
    const withReceipt: PrivacyEraseReceiptTransaction = async (kind, mutate) => {
      if (kind === 'erase' && committedReceipt) {
        return committedReceipt as Awaited<ReturnType<typeof mutate>>
      }
      const res = await mutate(em)
      if (!('pending' in res && res.pending) && 'deleted' in res) {
        committedReceipt = res
      }
      return res
    }
    const eraseOpts: PrivacyEraseOptions = {
      dryRun: false,
      mode: 'hard_delete',
      execution: { runId: 'run-erasure-1', receiptId: 'rcpt-1', leaseToken: 'lease-1', withReceipt },
    }

    // 3. Inject real HTTP 503 failure on one key during first erasure attempt
    const failingKey = llmOutcomes[0]!.responseKey!
    harness.failDeleteKeys.add(failingKey)

    await expect(handler.eraseSubject!(request, eraseOpts)).rejects.toThrow()
    // DB rows MUST survive intact when any eligible storage delete failed!
    expect(dbState.runs.some((row) => row.id === runErasedId)).toBe(true)
    expect(dbState.spans.some((row) => row.id === spanLlmId)).toBe(true)
    expect(dbState.artifacts.some((row) => row.id === artifactRowId)).toBe(true)
    expect(committedReceipt).toBeUndefined()
    // The failing key is still on disk while other eligible keys were already removed
    expect(await harness.existsOnDisk(failingKey)).toBe(true)
    expect(await harness.existsOnDisk(runOutputKey!)).toBe(false)

    // 4. Clear fault and retry -> previously deleted keys receive HTTP 404 NoSuchKey (idempotent!)
    //    and failingKey receives HTTP 204; DB rows + receipt commit cleanly!
    harness.failDeleteKeys.clear()
    const result = await handler.eraseSubject!(request, eraseOpts)

    expect(result.deleted).toBe(10)
    expect(result.retained).toEqual([
      {
        table: AGENT_TRACE_CONTENT_NAMESPACE,
        count: 2,
        reason: 'other_party',
        retainedUntil: null,
        subject: request.subject,
      },
    ])
    expect(result.tableBreakdown).toEqual(
      expect.arrayContaining([
        { table: AGENT_ARTIFACT_FILE_NAMESPACE, action: 'delete', count: 1 },
        { table: AGENT_TRACE_ARTIFACT_NAMESPACE, action: 'delete', count: 4 },
        { table: AGENT_TRACE_CONTENT_NAMESPACE, action: 'delete', count: 3 },
        { table: AGENT_TRACE_CONTENT_NAMESPACE, action: 'retain', count: 2, reason: 'other_party' },
      ]),
    )

    // 5. Verify EVERY eligible object is physically gone from disk & unreadable via owner readers
    for (const key of eligibleKeys) {
      expect(await harness.existsOnDisk(key)).toBe(false)
    }
    expect(await readArtifact(container, scope, ARTIFACT_REFS.runOutput, runOutputKey!)).toEqual({ status: 'missing' })
    expect(await readArtifact(container, scope, ARTIFACT_REFS.llmResponse, failingKey)).toEqual({ status: 'missing' })
    expect(await readArtifact(container, scope, ARTIFACT_REFS.contextPayload, contextPayloadKey!)).toEqual({ status: 'missing' })
    expect(await getArtifactBytes(container, scope, runArtifact.status === 'stored' ? runArtifact.key : '')).toBeNull()

    // 6. Verify ALL preserved/shared/other-tenant objects remain intact on disk & readable!
    for (const key of preservedKeys) {
      expect(await harness.existsOnDisk(key)).toBe(true)
      expect(harness.deleteRequests).not.toContain(key)
    }
    expect(await readArtifact(container, scope, ARTIFACT_REFS.contextPayload, dbSharedContextKey!)).toEqual({
      status: 'ok',
      value: { sharedKnowledge: 'SURVIVING-SHARED-CONTEXT-MARKER' },
    })
    expect(await readArtifact(container, otherScope, ARTIFACT_REFS.runOutput, otherTenantOutputKey!)).toEqual({
      status: 'ok',
      value: { otherTenant: 'OTHER-TENANT-MARKER' },
    })

    // 7. Verify DB rows of erased subject are gone while surviving subject's process + bundle remain
    expect(dbState.runs).toHaveLength(0)
    expect(dbState.spans).toHaveLength(0)
    expect(dbState.toolCalls).toHaveLength(0)
    expect(dbState.guardrailChecks).toHaveLength(0)
    expect(dbState.artifacts).toHaveLength(0)
    expect(dbState.processes).toHaveLength(1)
    expect(dbState.processes[0]?.subjectId).toBe(survivingSubjectId)
    expect(dbState.contextBundles).toHaveLength(1)
    expect(dbState.contextBundles[0]?.payloadRef).toBe(dbSharedContextKey)

    // 8. Verify ZERO bucket enumeration requests occurred!
    expect(harness.listRequests).toBe(0)
  })
})

const pgClientUrl = process.env.OM_AGENT_PRIVACY_TEST_DATABASE_URL
const describeWithPostgres = pgClientUrl ? describe : describe.skip

describeWithPostgres('agent_orchestrator real PostgreSQL + real S3 HTTP/disk erasure integration', () => {
  let orm: MikroORM
  let schema: string
  let harness: DiskS3Harness

  beforeEach(async () => {
    schema = `test_agent_priv_${randomUUID().replaceAll('-', '')}`
    harness = await createDiskS3Harness('pg/')
    orm = await MikroORM.init({
      clientUrl: pgClientUrl,
      schema,
      driverOptions: { options: `-c search_path=${schema},public` },
      entities: [
        ProcessInstance,
        AgentRun,
        AgentSpan,
        AgentToolCall,
        AgentContextBundle,
        AgentGuardrailCheck,
        AgentProposal,
        AgentCorrection,
        AgentRunReview,
        AgentRunSession,
        AgentRunArtifact,
        AgentEvalCase,
        AgentEvalCaseRun,
        AgentEvalResult,
        AgentEvalSetSnapshot,
      ],
    })
    await orm.schema.create()
  })

  afterEach(async () => {
    if (orm) {
      await orm.em.execute(`drop schema if exists "${schema}" cascade`)
      await orm.close(true)
    }
    await harness.close()
  })

  it('verifies real Kysely JSONB shared-reference queries and durable S3 + PostgreSQL process tree erasure', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const subjectId = randomUUID()
    const otherSubjectId = randomUUID()
    const scope = { tenantId, organizationId }

    const encryption = createTestArtifactEncryption()
    const em = orm.em.fork()
    const container = createContainer()
    container.register({
      em: asValue(em),
      storageService: asValue(harness.storageServiceProxy),
      tenantEncryptionService: asValue(encryption.service),
    })
    registerAgentOrchestratorDi(container as never)

    const ownedOutputKey = await putArtifact(container, scope, ARTIFACT_REFS.runOutput, { owned: true })
    const ownedLlmKey = await putArtifact(container, scope, ARTIFACT_REFS.llmRequest, { prompt: 'owned' }, AGENT_TRACE_CONTENT_NAMESPACE)
    const sharedLlmKey = await putArtifact(container, scope, ARTIFACT_REFS.llmResponse, { reply: 'shared-across-runs' }, AGENT_TRACE_CONTENT_NAMESPACE)
    const sharedRawKey = await putArtifact(container, scope, ARTIFACT_REFS.runRawOutput, { raw: 'shared-raw' })
    const ownedRawKey = await putArtifact(container, scope, ARTIFACT_REFS.runRawOutput, { raw: 'owned-raw' })

    const wfErased = randomUUID()
    const wfSurviving = randomUUID()
    const procErased = em.create(ProcessInstance, {
      tenantId,
      organizationId,
      subjectId,
      status: 'completed',
      workflowInstanceId: wfErased,
      openedAt: new Date(),
      completedAt: new Date(),
    })
    const procSurviving = em.create(ProcessInstance, {
      tenantId,
      organizationId,
      subjectId: otherSubjectId,
      status: 'completed',
      workflowInstanceId: wfSurviving,
      openedAt: new Date(),
      completedAt: new Date(),
    })
    const runErased = em.create(AgentRun, {
      tenantId,
      organizationId,
      agentId: 'triage',
      workflowInstanceId: wfErased,
      status: 'completed',
      input: { subjectId },
      outputArtifactKey: ownedOutputKey,
    })
    const runSurviving = em.create(AgentRun, {
      tenantId,
      organizationId,
      agentId: 'triage',
      workflowInstanceId: wfSurviving,
      status: 'completed',
      input: { subjectId: otherSubjectId },
    })
    em.persist([procErased, procSurviving, runErased, runSurviving])
    await em.flush()

    const runFixtures = [
      { run: runErased, subjectId },
      { run: runSurviving, subjectId: otherSubjectId },
    ].map(({ run, subjectId: fixtureSubjectId }) => ({
      review: em.create(AgentRunReview, {
        ...scope,
        agentRunId: run.id,
        disposition: 'acknowledged',
        reviewedBy: randomUUID(),
        note: fixtureSubjectId,
      }),
      evalCase: em.create(AgentEvalCase, {
        ...scope,
        sourceType: 'golden_run',
        sourceId: run.id,
        agentDefinitionId: run.agentId,
        input: { subjectId: fixtureSubjectId },
      }),
    }))
    await em.flush()

    const snapshots = runFixtures.map(({ evalCase }) => em.create(AgentEvalSetSnapshot, {
      ...scope,
      agentDefinitionId: evalCase.agentDefinitionId,
      version: `sha256:${randomUUID()}`,
      caseCount: 1,
      assertionCount: 0,
      caseIds: [evalCase.id],
      manifest: { cases: [{ input: evalCase.input }] },
    }))

    const now = new Date()
    em.persist([
      em.create(AgentSpan, {
        tenantId,
        organizationId,
        agentRunId: runErased.id,
        externalSpanId: 'llm-erased',
        sequence: 1,
        name: 'chat',
        kind: 'llm',
        startedAt: now,
        attributes: {
          [OM_LLM_ATTRIBUTES.contentRequestKey]: ownedLlmKey,
          [OM_LLM_ATTRIBUTES.contentResponseKey]: sharedLlmKey,
        },
      }),
      em.create(AgentSpan, {
        tenantId,
        organizationId,
        agentRunId: runSurviving.id,
        externalSpanId: 'llm-surviving',
        sequence: 1,
        name: 'chat',
        kind: 'llm',
        startedAt: now,
        attributes: {
          [OM_LLM_ATTRIBUTES.contentResponseKey]: sharedLlmKey,
        },
      }),
      em.create(AgentGuardrailCheck, {
        tenantId,
        organizationId,
        agentRunId: runErased.id,
        guardrailSetVersion: 'v1',
        capability: 'triage',
        phase: 'output',
        kind: 'evidence_quote',
        result: 'warn',
        evidence: { rawOutput: { key: ownedRawKey, status: 'stored' } },
      }),
      em.create(AgentGuardrailCheck, {
        tenantId,
        organizationId,
        agentRunId: runErased.id,
        guardrailSetVersion: 'v1',
        capability: 'triage',
        phase: 'output',
        kind: 'evidence_quote',
        result: 'warn',
        evidence: { rawOutput: { key: sharedRawKey, status: 'stored' } },
      }),
      em.create(AgentGuardrailCheck, {
        tenantId,
        organizationId,
        agentRunId: runSurviving.id,
        guardrailSetVersion: 'v1',
        capability: 'triage',
        phase: 'output',
        kind: 'evidence_quote',
        result: 'warn',
        evidence: { rawOutput: { key: sharedRawKey, status: 'stored' } },
      }),
    ])
    await em.flush()

    const handler = container.resolve<PrivacyHandler>('agentOrchestratorPrivacyHandler')
    const result = await handler.eraseSubject!(
      { scope, subject: { kind: 'customers:person', id: subjectId }, lookup: {} },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(result.deleted).toBe(8)
    expect(result.retained).toEqual([
      {
        table: AGENT_TRACE_ARTIFACT_NAMESPACE,
        count: 1,
        reason: 'other_party',
        retainedUntil: null,
        subject: { kind: 'customers:person', id: subjectId },
      },
      {
        table: AGENT_TRACE_CONTENT_NAMESPACE,
        count: 1,
        reason: 'other_party',
        retainedUntil: null,
        subject: { kind: 'customers:person', id: subjectId },
      },
    ])

    // Owned keys deleted from real disk S3; shared keys preserved via real Kysely JSONB check!
    expect(await harness.existsOnDisk(ownedOutputKey!)).toBe(false)
    expect(await harness.existsOnDisk(ownedLlmKey!)).toBe(false)
    expect(await harness.existsOnDisk(ownedRawKey!)).toBe(false)
    expect(await harness.existsOnDisk(sharedLlmKey!)).toBe(true)
    expect(await harness.existsOnDisk(sharedRawKey!)).toBe(true)
    expect(harness.deleteRequests).not.toContain(sharedLlmKey)
    expect(harness.deleteRequests).not.toContain(sharedRawKey)
    expect(harness.listRequests).toBe(0)

    // Verify PostgreSQL state: erased subject's rows removed, surviving subject's rows intact
    const verifyEm = orm.em.fork()
    expect(await verifyEm.count(ProcessInstance, { tenantId, id: procErased.id })).toBe(0)
    expect(await verifyEm.count(ProcessInstance, { tenantId, id: procSurviving.id })).toBe(1)
    expect(await verifyEm.count(AgentRun, { tenantId, id: runErased.id })).toBe(0)
    expect(await verifyEm.count(AgentRun, { tenantId, id: runSurviving.id })).toBe(1)
    const [erased, surviving] = runFixtures
    const [erasedSnapshot, survivingSnapshot] = snapshots
    expect(await verifyEm.count(AgentRunReview, { ...scope, id: erased.review.id })).toBe(0)
    expect(await verifyEm.count(AgentRunReview, { ...scope, id: surviving.review.id })).toBe(1)
    expect(await verifyEm.count(AgentEvalCase, { ...scope, id: erased.evalCase.id })).toBe(0)
    expect(await verifyEm.count(AgentEvalCase, { ...scope, id: surviving.evalCase.id })).toBe(1)
    expect(await verifyEm.count(AgentEvalSetSnapshot, { ...scope, id: erasedSnapshot.id })).toBe(0)
    expect(await verifyEm.count(AgentEvalSetSnapshot, { ...scope, id: survivingSnapshot.id })).toBe(1)
  })
})
