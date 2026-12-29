import { createHash } from 'node:crypto'
import { Migration20261228120100_agent_run_input_attachments_encryption } from '../migrations/Migration20261228120100_agent_run_input_attachments_encryption'
import {
  buildLlmRequestArtifact,
  sanitizeFilePartsForRecorder,
  summarizeFilePart,
} from '../lib/trace/contentCapture'
import { createNativeModelCallCollector } from '../lib/runtime/nativeModelCallRecorder'
import { buildRunManifestAttributes, RUN_MANIFEST_MAX_CHARS } from '../lib/trace/runManifest'
import { buildNativeTracePayload } from '../lib/runtime/nativeTraceCapture'
import { OM_LLM_ATTRIBUTES } from '../lib/trace/genAiAttributes'
import { SUMMARY_CHAR_LIMIT } from '../lib/trace/traceIngestionService'
import { canonicalInputKey } from '../lib/eval/canonicalInputKey'
import { hashManifest, type EvalSetManifest } from '../lib/eval/manifest'
import { requestKey } from '../lib/eval/modelReplay'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const ATT_1 = '66666666-6666-4666-8666-666666666661'
const ATT_2 = '66666666-6666-4666-8666-666666666662'

describe('Phase 3 Step 13 — input_attachments encryption backfill migration', () => {
  it('up() emits buildEncryptionMapBackfillSql for agent_orchestrator:agent_run.input_attachments and down() is empty', () => {
    const sqls: string[] = []
    const migration = new Migration20261228120100_agent_run_input_attachments_encryption({} as never, {} as never)
    ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => sqls.push(sql)

    migration.up()
    expect(sqls).toHaveLength(1)
    expect(sqls[0]).toContain('agent_orchestrator:agent_run')
    expect(sqls[0]).toContain('input_attachments')

    const downSqls: string[] = []
    ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => downSqls.push(sql)
    migration.down()
    expect(downSqls).toEqual([])
  })
})

describe('Phase 3 Step 14 — trace capture hardening & non-PII telemetry', () => {
  it('summarizes all AI SDK v7 FileData shapes without retaining raw bytes or signed URLs', () => {
    const rawBytes = new Uint8Array([1, 2, 3, 4])
    const expectedRawSha = createHash('sha256').update(rawBytes).digest('hex')
    const urlStr = 'https://signed.example.com/secret.pdf?sig=abc123'
    const expectedUrlSha = createHash('sha256').update(Buffer.from(urlStr, 'utf8')).digest('hex')
    const textPayload = 'hello world'
    const expectedTextSha = createHash('sha256').update(Buffer.from(textPayload, 'utf8')).digest('hex')

    expect(
      summarizeFilePart({ type: 'file', mediaType: 'image/png', data: { type: 'data', data: rawBytes } }),
    ).toEqual({ type: 'file', mediaType: 'image/png', bytes: 4, sha256: expectedRawSha })

    expect(
      summarizeFilePart({ type: 'file', mediaType: 'application/pdf', data: { type: 'url', url: new URL(urlStr) } }),
    ).toEqual({ type: 'file', mediaType: 'application/pdf', bytes: Buffer.byteLength(urlStr), sha256: expectedUrlSha })

    expect(
      summarizeFilePart({ type: 'file', mediaType: 'application/pdf', url: urlStr }),
    ).toEqual({ type: 'file', mediaType: 'application/pdf', bytes: Buffer.byteLength(urlStr), sha256: expectedUrlSha })

    expect(
      summarizeFilePart({ type: 'file', mediaType: 'text/plain', data: { type: 'text', text: textPayload } }),
    ).toEqual({ type: 'file', mediaType: 'text/plain', bytes: Buffer.byteLength(textPayload), sha256: expectedTextSha })

    const refSummary = summarizeFilePart({
      type: 'file',
      mediaType: 'application/pdf',
      data: { type: 'reference', reference: { provider: 'anthropic', fileId: 'file_123' } },
    })
    expect(refSummary.bytes).toBe(0)
    expect(refSummary.sha256).toMatch(/^[0-9a-f]{64}$/)

    const bareRefSummary = summarizeFilePart({
      type: 'image',
      mediaType: 'image/jpeg',
      image: { provider: 'openai', fileId: 'file_999' },
    })
    expect(bareRefSummary.bytes).toBe(0)
    expect(bareRefSummary.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('preserves already-summarized FilePartSummary sha256 containing Luhn-matching 16-digit substrings under redactPii: true', () => {
    // 4111111111111111 is a valid Luhn Visa test card number embedded inside a 64-hex sha256 digest.
    const luhnSha256 = '4111111111111111abcdef0123456789abcdef0123456789abcdef0123456789'
    const built = buildLlmRequestArtifact(
      {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'file', mediaType: 'application/pdf', bytes: 4096, sha256: luhnSha256 },
            ],
          },
        ],
      },
      { redactPii: true },
    )
    const serialized = JSON.stringify(built.payload)
    expect(serialized).toContain(luhnSha256)
  })

  it('nativeModelCallRecorder summarizes binary file parts before hashCanonical and content retention', () => {
    const collector = createNativeModelCallCollector({ retainContent: true })
    const bytesA = new Uint8Array([10, 20, 30])
    const bytesB = new Uint8Array([99, 98, 97])

    collector.observer.onModelCallStart({
      callId: 'c1',
      stepNumber: 0,
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      system: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: bytesA }] },
      ],
      startedAtMs: 1000,
    })
    collector.observer.onModelCallEnd({
      callId: 'c1',
      stepNumber: 0,
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      finishReason: 'stop',
      content: [],
      usage: { inputTokens: 10, outputTokens: 5 },
      endedAtMs: 1100,
    })

    collector.observer.onModelCallStart({
      callId: 'c2',
      stepNumber: 0,
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      system: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: bytesB }] },
      ],
      startedAtMs: 2000,
    })
    collector.observer.onModelCallEnd({
      callId: 'c2',
      stepNumber: 0,
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      finishReason: 'stop',
      content: [],
      usage: { inputTokens: 10, outputTokens: 5 },
      endedAtMs: 2100,
    })

    const [r1, r2] = collector.records()
    // Different binary bytes MUST produce different requestSha256 (previously canonicalJsonStringify dropped Uint8Array!)
    expect(r1.requestSha256).not.toBe(r2.requestSha256)
    // Retained content holds FilePartSummary, never Uint8Array
    const retainedMsg = r1.content?.request.messages[0] as { content: Array<Record<string, unknown>> }
    expect(retainedMsg.content[0]).toEqual({
      type: 'file',
      mediaType: 'image/png',
      bytes: 3,
      sha256: createHash('sha256').update(bytesA).digest('hex'),
    })
    expect(sanitizeFilePartsForRecorder(bytesA)).toEqual({
      type: 'file',
      mediaType: null,
      bytes: 3,
      sha256: createHash('sha256').update(bytesA).digest('hex'),
    })
  })

  it('stamps non-PII om.input.attachments.* on first LLM span within SUMMARY_CHAR_LIMIT and omits digests/fileName on RunManifest', () => {
    const digests20 = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(64, 'a'))
    const manifestAttrs = buildRunManifestAttributes({
      runtime: 'native',
      agentId: 'support.doc_reader',
      agentSource: 'code',
      inputAttachments: {
        count: 20,
        totalBytes: 20480,
        mediaTypes: ['application/pdf', 'image/png'],
      },
    })
    expect(manifestAttrs['om.input.attachments.count']).toBe(20)
    expect(manifestAttrs['om.input.attachments.total_bytes']).toBe(20480)
    expect(manifestAttrs['om.input.attachments.media_types']).toEqual(['application/pdf', 'image/png'])
    expect('om.input.attachments.digests' in manifestAttrs).toBe(false)
    expect(JSON.stringify(manifestAttrs).length).toBeLessThanOrEqual(RUN_MANIFEST_MAX_CHARS)

    // Large stop sequences + 20 digests should stay <= SUMMARY_CHAR_LIMIT by dropping digests first
    const payload = buildNativeTracePayload({
      runId: RUN_ID,
      agentId: 'support.doc_reader',
      steps: [
        {
          modelId: 'claude-sonnet-4-5',
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 20 },
          toolCalls: [],
          endedAtMs: 2000,
          call: {
            callId: 'c1',
            stepNumber: 0,
            provider: 'anthropic',
            requestModel: 'claude-sonnet-4-5',
            responseModel: 'claude-sonnet-4-5',
            responseId: 'resp_1',
            finishReason: 'stop',
            usage: { inputTokens: 100, outputTokens: 20 },
            callSettings: {
              stopSequences: Array.from({ length: 16 }, (_, idx) => `${'x'.repeat(180)}_${idx}`),
            },
            hasProviderOptions: false,
            latencyMs: 500,
            startedAtMs: 1500,
            endedAtMs: 2000,
            fidelity: 'exact',
            requestSha256: 'sha256:' + '1'.repeat(64),
            requestBytes: 2000,
            responseSha256: 'sha256:' + '2'.repeat(64),
            responseBytes: 300,
            systemSha256: 'sha256:' + '3'.repeat(64),
            toolsSha256: null,
            toolCount: 0,
            messageCount: 1,
          },
        },
      ],
      startedAtMs: 1500,
      endedAtMs: 2000,
      inputAttachments: {
        count: 20,
        totalBytes: 20480,
        mediaTypes: ['application/pdf', 'image/png'],
        digests: digests20,
      },
    })

    const llmSpan = payload.spans[0]
    expect(llmSpan.attributes).toBeTruthy()
    expect(JSON.stringify(llmSpan.attributes).length).toBeLessThanOrEqual(SUMMARY_CHAR_LIMIT)
    expect(llmSpan.attributes?.[OM_LLM_ATTRIBUTES.inputAttachmentsCount]).toBe(20)
    expect(llmSpan.attributes?.[OM_LLM_ATTRIBUTES.inputAttachmentsTotalBytes]).toBe(20480)
    expect(llmSpan.attributes?.[OM_LLM_ATTRIBUTES.inputAttachmentsMediaTypes]).toEqual(['application/pdf', 'image/png'])
    expect(JSON.stringify(llmSpan.attributes)).not.toContain('fileName')
  })
})

describe('Phase 3 Step 15 — canonicalInputKey, hashManifest stability & modelReplay nonce normalization', () => {
  it('normalizes top-level __files (strips empty attachments, ocrText: false, sanitizes as) while keeping attachment-free keys identical', () => {
    const base = { question: 'summarize' }
    expect(canonicalInputKey({ ...base, __files: { attachments: [] } })).toBe(canonicalInputKey(base))

    const withRawFiles = {
      question: 'summarize',
      __files: {
        attachments: [{ attachmentId: ATT_1, as: '../../dir/Invoice.pdf', ocrText: false }],
      },
    }
    const withCanonicalFiles = {
      question: 'summarize',
      __files: {
        attachments: [{ attachmentId: ATT_1, as: 'Invoice.pdf' }],
      },
    }
    expect(canonicalInputKey(withRawFiles)).toBe(canonicalInputKey(withCanonicalFiles))
  })

  it('keeps hashManifest stable because nested __files inside cases[].input are NOT stripped', () => {
    const makeManifest = (caseInput: Record<string, unknown>): EvalSetManifest => ({
      version: 1,
      agentId: 'support.doc_reader',
      assertions: [],
      cases: [
        {
          id: 'case-1',
          key: 'k1',
          input: caseInput,
          expected: { ok: true },
        },
      ],
    })
    const hashWithEmptyFiles = hashManifest(makeManifest({ q: 'a', __files: { attachments: [] } }))
    const hashWithoutFiles = hashManifest(makeManifest({ q: 'a' }))
    // Nested __files is untouched by top-level-only normalization in canonicalInputKey
    expect(hashWithEmptyFiles).not.toBe(hashWithoutFiles)
  })

  it('canonicalizes <untrusted_attachment nonce="..."> in modelReplay.requestKey across runs', () => {
    const makeOptions = (nonce: string) =>
      ({
        prompt: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `<untrusted_attachment nonce="${nonce}" name="notes.txt" media_type="text/plain">\nhello\n</untrusted_attachment>`,
              },
            ],
          },
        ],
      }) as Parameters<typeof requestKey>[0]

    expect(requestKey(makeOptions('0123456789abcdef0123456789abcdef'))).toBe(
      requestKey(makeOptions('fedcba9876543210fedcba9876543210')),
    )
  })
})
