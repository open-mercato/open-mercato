import { createHash } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { SearchViewer } from '@open-mercato/shared/modules/search'
import { z } from 'zod'
import { AgentContextBundle } from '../../data/entities'
import {
  contextBundleRoutedSourcesSchema,
  contextBundlePrunedSourcesSchema,
  contextBundleSourcesSchema,
  contextBundleRedactionAppliedSchema,
  type ContextProvenance,
} from '../../data/validators'
import {
  resolveContextModule,
  type ContextModule,
  type ContextSourceDecl,
  type ContextSourceHit,
} from './registry'
import { estimateTokens, packCandidates, type PackCandidate } from './packer'
import { DEFAULT_RETRIEVAL_LIMIT, readRetrievalSource, type RetrievalScope } from './retrievalSource'
import { buildRetrievalSearchViewer, type ContextViewerInput } from './retrievalViewer'
import type { DocumentExtraction } from '../../data/validators'
import type { ContextRedactionApplied, UntrustedSpan, CitableSource } from '../../data/validators'
import {
  documentExtractionToCandidates,
  documentProvenance,
  DEFAULT_DOCUMENT_MIN_CONFIDENCE,
} from './documentSource'
import type { DocumentIngestInput, DocumentIngestService } from './documentIngest'
import { redactRecord, staticEncryptedFieldNames } from './redactor'
import { defaultEncryptionMaps } from '../../encryption'
import { withRuntimeAuditWrite } from '../identity/agentWriteScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AGENT_TRACE_CONTENT_NAMESPACE,
  ARTIFACT_REFS,
  putArtifact,
  type ArtifactScope,
} from '../trace/artifactStore'
import {
  buildContextPayloadArtifact,
  type ContextPayloadRecordInput,
  type ContextPayloadRetrievalInput,
} from '../trace/contentCapture'
import type { RunManifestCaptureLevel } from '../trace/runManifest'

const logger = createLogger('agent_orchestrator').child({ component: 'context-resolver' })

/** `agent_context_bundles.payload_ref` is a varchar(500); a longer key is never stored. */
export const CONTEXT_PAYLOAD_REF_MAX_LENGTH = 500

type ContentCaptureContainer = {
  resolve<T = unknown>(name: string): T
  hasRegistration?: (name: string) => boolean
}

/**
 * Trace content capture for the assembled context. At `full` the packed records,
 * the routed untrusted span text and the retrieval queries are offloaded
 * (redacted and capped) to the trace content namespace and the storage key is
 * stored as the bundle's `payloadRef`; any other level stores nothing.
 */
export type AssembleContentCapture = {
  level: RunManifestCaptureLevel
  redactPii: boolean
  container?: ContentCaptureContainer
}

/**
 * Minimal slice of `TenantDataEncryptionService` the redactor consults — only the
 * read of which fields are encrypted at rest for an entity (per-tenant map). Typed
 * narrowly so the resolver never depends on the full service surface and so it
 * degrades to the static-map floor when the service is unregistered (tests/envs
 * with encryption-at-rest disabled).
 */
export interface EncryptedFieldNameSource {
  getEncryptedFieldNames(
    entityId: string,
    tenantId: string | null | undefined,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ): Promise<string[]>
}

/**
 * Input to a TDCR assembly. Validated by `assembleInputSchema`; tenant/org are
 * NEVER taken from anywhere but the caller scope so a run can't assemble
 * cross-tenant context.
 */
export const assembleInputSchema = z.object({
  // tenant/org/run ids are server-derived (never user input), so we validate them
  // as non-empty rather than strict RFC-UUID — the caller scope is the authority.
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
  agentRunId: z.string().min(1),
  workflowInstanceId: z.string().nullable().optional(),
  stepId: z.string().nullable().optional(),
  capability: z.string().min(1),
  budget: z.number().int().positive(),
})

/**
 * Assemble input. The serializable fields are validated by `assembleInputSchema`;
 * `documentInputs` (raw bytes the resolver ingests via the document pipeline) and
 * `documentExtractions` (already-ingested facts) are typed outside the strict
 * Zod parse — the `Buffer` payload is not a JSON value. Both feed `document`
 * candidates into the bundle with provenance + confidence (Phase 3).
 */
export type AssembleInput = z.infer<typeof assembleInputSchema> & {
  /** Raw documents the resolver ingests (OCR → classify → extract) at assembly time. */
  documentInputs?: Array<Omit<DocumentIngestInput, 'scope'>>
  /** Pre-ingested document extractions to fold in (e.g. from an async ingest worker). */
  documentExtractions?: DocumentExtraction[]
  /** Facts below this confidence are excluded from routing (default 0.5). */
  documentMinConfidence?: number
  /** Trace content capture; the packed payload is offloaded only at the `full` level. */
  contentCapture?: AssembleContentCapture
  /** Pre-built search viewer for visibility-filtered retrieval sources; overrides `viewerContext`. */
  viewer?: SearchViewer
  /** Run identity/ACL context from which the resolver builds a least-privilege `SearchViewer`. */
  viewerContext?: ContextViewerInput
}

export type AssembleResult = {
  bundle: AgentContextBundle
  payloadRef: string | null
  /**
   * The UNTRUSTED (`document`/`retrieval`) spans that were ROUTED into this bundle,
   * carrying their raw text + provenance locator. Surfaced (not persisted on the
   * bundle) so the Wave-3 pre-call prompt-injection guardrail can screen them
   * before the model call. Trusted `entity` spans are excluded. Empty when the
   * capability routes no untrusted content.
   */
  untrustedSpans: UntrustedSpan[]
  /**
   * The CITABLE sources routed into this bundle — every routed source with a
   * resolvable `locator`, carrying its `score`. Surfaced (not separately persisted;
   * derived from the bundle's `routedSources`) so the Wave-3 grounding
   * (cite-or-abstain) guardrail can resolve a factual proposal's citations against
   * exactly what the agent was given. A routed source without a locator is excluded
   * (a citation must always resolve to a pointer).
   */
  citableSources: CitableSource[]
}

export type RetrieveScope = {
  tenantId: string
  organizationId: string
  capability: string
  /** Pre-built search viewer for visibility-filtered retrieval sources; overrides `viewerContext`. */
  viewer?: SearchViewer
  /** Run identity/ACL context from which the resolver builds a least-privilege `SearchViewer`. */
  viewerContext?: ContextViewerInput
}

/**
 * A citable grounding snippet returned by `retrieve()`. The grounding contract
 * GUARANTEES `sourceRef` + `locator` + `score` on every snippet — `locator` is
 * required (not optional) so the Wave 3 cite-or-abstain check can always resolve
 * a cite back to its source.
 */
export type RetrievedSnippet = {
  sourceKind: 'entity' | 'document' | 'retrieval'
  sourceRef: string
  locator: string
  snippet: string
  score: number
}

/**
 * A capability has no declared `ContextModule` — the assembler fails closed
 * rather than assembling an ungoverned (and so unbounded least-privilege) context.
 */
export class ContextModuleNotFoundError extends Error {
  readonly code = 'context_module_not_found'
  constructor(capability: string) {
    super(`[internal] no ContextModule declared for capability "${capability}"`)
    this.name = 'ContextModuleNotFoundError'
  }
}

export interface ContextResolver {
  assemble(em: EntityManager, input: AssembleInput): Promise<AssembleResult>
  retrieve(em: EntityManager, query: string, scope: RetrieveScope): Promise<RetrievedSnippet[]>
}

/**
 * Hybrid Task-Driven Context Routing (TDCR) resolver (context overlay, Phase 1).
 *
 * Resolves the per-capability `ContextModule` (code-first registry, fails closed),
 * reads the declared MANDATORY floor over `entities`/custom fields via the
 * `queryEngine` (`query_index`, org-scoped) with provenance stamped at assembly
 * time, packs mandatory-first under the token budget, and persists exactly ONE
 * append-only `AgentContextBundle` per run.
 *
 * Clean seams for later phases:
 *   - `retrieve()` is the standalone grounding hook — Phase 2 wires `searchService`
 *     RRF fill behind it; it returns citable snippets (sourceRef + locator + score)
 *     and is the contract the Wave 3 grounding (cite-or-abstain) check consumes.
 *   - the packer's token estimator + redaction stage are where P4 plugs the
 *     model-appropriate tokenizer and PII/field-encryption redaction.
 *   - the `document` source kind is declared by the registry and assembled by P3.
 */
export class ContextResolverImpl implements ContextResolver {
  constructor(private readonly container: AwilixContainer) {}

  private get queryEngine(): QueryEngine {
    return this.container.resolve('queryEngine') as QueryEngine
  }

  private get documentIngestService(): DocumentIngestService | null {
    const hasRegistration =
      typeof this.container.hasRegistration === 'function'
        ? this.container.hasRegistration.bind(this.container)
        : null
    if (hasRegistration && !hasRegistration('agentDocumentIngestService')) return null
    try {
      return this.container.resolve('agentDocumentIngestService') as DocumentIngestService
    } catch {
      return null
    }
  }

  private get encryptionService(): EncryptedFieldNameSource | null {
    const hasRegistration =
      typeof this.container.hasRegistration === 'function'
        ? this.container.hasRegistration.bind(this.container)
        : null
    if (hasRegistration && !hasRegistration('tenantEncryptionService')) return null
    try {
      const service = this.container.resolve('tenantEncryptionService') as unknown
      if (service && typeof (service as EncryptedFieldNameSource).getEncryptedFieldNames === 'function') {
        return service as EncryptedFieldNameSource
      }
      return null
    } catch {
      return null
    }
  }

  /**
   * The least-privilege set of fields to redact for an entity source: the
   * module's static encryption-map floor (always on) UNION the per-tenant
   * encrypted-field set from `TenantDataEncryptionService` (when registered). The
   * PII name-based rule is applied independently inside `redactRecord`.
   */
  private async encryptedFieldNamesFor(
    entityType: string,
    scope: { tenantId: string; organizationId: string },
  ): Promise<string[]> {
    const fields = new Set<string>(staticEncryptedFieldNames(entityType, defaultEncryptionMaps))
    const service = this.encryptionService
    if (service) {
      try {
        const tenantFields = await service.getEncryptedFieldNames(
          entityType,
          scope.tenantId,
          scope.organizationId,
          { ignoreRuntimeHealth: true },
        )
        for (const field of tenantFields) fields.add(field)
      } catch {
        // The static floor still applies; a service read failure must never
        // un-redact a field, so we fall through with what we have.
      }
    }
    return [...fields]
  }

  async assemble(em: EntityManager, input: AssembleInput): Promise<AssembleResult> {
    // Validate the serializable scope/budget fields; the Buffer-bearing document
    // inputs ride alongside as a typed param (not a JSON value).
    const parsedScope = assembleInputSchema.parse(input)
    const parsed: AssembleInput = {
      ...parsedScope,
      documentInputs: input.documentInputs,
      documentExtractions: input.documentExtractions,
      documentMinConfidence: input.documentMinConfidence,
      viewer: input.viewer,
      viewerContext: input.viewerContext,
    }
    const module = resolveContextModule(parsed.capability)
    if (!module) throw new ContextModuleNotFoundError(parsed.capability)

    const { candidates, redactions, retrievalQueries } = await this.collectCandidates(module, parsed)
    const packed = packCandidates(candidates, parsed.budget)

    // Surface the UNTRUSTED (document/retrieval) spans that were actually ROUTED so
    // the Wave-3 pre-call injection guardrail screens only what the model will see.
    // A span is routed when its ref appears in `routedSources` for that kind. The
    // raw text rides on the candidate's redacted record `snippet`; it is surfaced
    // in-memory only (never written to the persisted bundle).
    const routedKeys = new Set(packed.routedSources.map((source) => `${source.kind}:${source.ref}`))
    const untrustedSpans: UntrustedSpan[] = candidates
      .filter(
        (candidate) =>
          (candidate.kind === 'document' || candidate.kind === 'retrieval') &&
          routedKeys.has(`${candidate.kind}:${candidate.hit.ref}`),
      )
      .map((candidate) => ({
        sourceKind: candidate.kind as 'document' | 'retrieval',
        sourceRef: candidate.hit.ref,
        locator: candidate.hit.locator ?? `${candidate.kind}:${candidate.hit.ref}`,
        text:
          typeof candidate.hit.record.snippet === 'string'
            ? candidate.hit.record.snippet
            : JSON.stringify(candidate.hit.record),
      }))

    // Derive the citable sources (grounding cite target) from the routed set:
    // every routed source with a locator, carrying its score (a routed entity read
    // has a certain score of 1; retrieval/document carry their ranked score).
    // Attach the already-redacted candidate text in memory only (never persisted
    // to `agent_context_bundles`) so `evidence_quote` (`fromCitableSources`) can
    // verify quotes without re-reading tenant data. Mirror `packCandidates` order
    // (mandatory first, optional by descending score) so multiple facts sharing a
    // `(kind, ref, locator)` keep their own text in exact 1:1 order.
    const orderedCandidates = [
      ...candidates.filter((candidate) => candidate.tier === 'mandatory'),
      ...candidates
        .filter((candidate) => candidate.tier === 'optional')
        .sort((left, right) => (right.hit.score ?? 0) - (left.hit.score ?? 0)),
    ]
    const textsByLocator = new Map<string, string[]>()
    const textsByRef = new Map<string, string[]>()
    for (const candidate of orderedCandidates) {
      if (!routedKeys.has(`${candidate.kind}:${candidate.hit.ref}`)) continue
      const text =
        typeof candidate.hit.record.snippet === 'string'
          ? candidate.hit.record.snippet
          : JSON.stringify(candidate.hit.record)
      if (candidate.hit.locator) {
        const locatorKey = `${candidate.kind}:${candidate.hit.ref}:${candidate.hit.locator}`
        const bucket = textsByLocator.get(locatorKey) ?? []
        bucket.push(text)
        textsByLocator.set(locatorKey, bucket)
      }
      const refKey = `${candidate.kind}:${candidate.hit.ref}`
      const refBucket = textsByRef.get(refKey) ?? []
      refBucket.push(text)
      textsByRef.set(refKey, refBucket)
    }
    const citableSources: CitableSource[] = packed.routedSources
      .filter((source) => typeof source.locator === 'string' && source.locator.length > 0)
      .map((source) => {
        const locator = source.locator as string
        const locatorBucket = textsByLocator.get(`${source.kind}:${source.ref}:${locator}`)
        const refBucket = textsByRef.get(`${source.kind}:${source.ref}`)
        const text =
          locatorBucket && locatorBucket.length > 0
            ? locatorBucket.shift()
            : refBucket && refBucket.length > 0
              ? refBucket.shift()
              : undefined
        return {
          sourceKind: source.kind,
          sourceRef: source.ref,
          locator,
          score: typeof source.score === 'number' ? source.score : 1,
          ...(text !== undefined ? { text } : {}),
        }
      })

    // Validate the jsonb shapes at the Zod boundary before persisting.
    const routedSources = contextBundleRoutedSourcesSchema.parse(packed.routedSources)
    const prunedSources = contextBundlePrunedSourcesSchema.parse(packed.prunedSources)
    const sources = contextBundleSourcesSchema.parse(packed.sources)
    const redactionApplied = contextBundleRedactionAppliedSchema.parse(redactions)

    const payloadRef = await this.offloadContextPayload(input.contentCapture, parsed, {
      records: candidates
        .filter((candidate) => routedKeys.has(`${candidate.kind}:${candidate.hit.ref}`))
        .map((candidate) => toPayloadRecord(candidate)),
      untrustedSpans,
      retrieval: retrievalQueries,
    })

    const bundle = em.create(AgentContextBundle, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      agentRunId: parsed.agentRunId,
      workflowInstanceId: parsed.workflowInstanceId ?? null,
      stepId: parsed.stepId ?? null,
      capability: parsed.capability,
      routedSources,
      prunedSources: prunedSources.length ? prunedSources : null,
      sources,
      tokenBudget: parsed.budget,
      tokensUsed: packed.tokensUsed,
      // Field-encryption/PII redaction applied before packing (least-privilege).
      // Encrypted/PII values are removed from every routed record; this records
      // exactly what was withheld for the trace inspector + compliance lineage.
      redactionApplied: redactionApplied.length ? redactionApplied : null,
      payloadRef,
    })
    em.persist(bundle)
    await withRuntimeAuditWrite(() => em.flush())

    return { bundle, payloadRef: bundle.payloadRef ?? null, untrustedSpans, citableSources }
  }

  private async offloadContextPayload(
    capture: AssembleContentCapture | undefined,
    input: AssembleInput,
    content: {
      records: ContextPayloadRecordInput[]
      untrustedSpans: UntrustedSpan[]
      retrieval: ContextPayloadRetrievalInput[]
    },
  ): Promise<string | null> {
    if (!capture || capture.level !== 'full') return null
    const scope: ArtifactScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    try {
      const artifact = buildContextPayloadArtifact(
        { capability: input.capability, ...content },
        { redactPii: capture.redactPii === true },
      )
      const key = await putArtifact(
        capture.container ?? this.container,
        scope,
        ARTIFACT_REFS.contextPayload,
        artifact.payload,
        AGENT_TRACE_CONTENT_NAMESPACE,
      )
      if (!key) return null
      if (key.length > CONTEXT_PAYLOAD_REF_MAX_LENGTH) {
        logger.warn('context payload key exceeds the payload_ref column; not stored', {
          capability: input.capability,
          keyLength: key.length,
        })
        return null
      }
      return key
    } catch (error) {
      logger.warn('context payload offload failed; assembling without payloadRef', {
        capability: input.capability,
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'context_payload_offload_failed',
        attributes: { capability: input.capability },
      })
      return null
    }
  }

  /**
   * Standalone grounding lookup — the contract the Wave 3 guardrails grounding
   * (cite-or-abstain) check consumes. Wraps `searchService` (RRF, `packages/search`)
   * over the capability's declared `retrieval` sources plus its structured
   * `entity` sources, ALWAYS org+tenant scoped (cross-tenant retrieval is
   * structurally impossible — the scope is the authority, never user input).
   *
   * GROUNDING CONTRACT: every returned snippet is CITABLE — it carries
   * `sourceRef` + `locator` + `score`. No snippet is ever emitted without a
   * locator or score (a malformed search row is dropped, not returned uncited),
   * so the grounding check can verify a proposal's cites or force an abstain.
   *
   * Signature:
   *   retrieve(em, query, { tenantId, organizationId, capability })
   *     => Promise<RetrievedSnippet[]>
   *   RetrievedSnippet = { sourceKind, sourceRef, locator, snippet, score }
   */
  async retrieve(
    _em: EntityManager,
    query: string,
    scope: RetrieveScope,
  ): Promise<RetrievedSnippet[]> {
    const module = resolveContextModule(scope.capability)
    if (!module) throw new ContextModuleNotFoundError(scope.capability)

    const readScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const hasRetrievalSources = module.sources.some((source) => source.kind === 'retrieval')
    const retrievalViewer = hasRetrievalSources
      ? await this.resolveSearchViewer(scope.capability, readScope, scope)
      : undefined
    const retrievalScope: RetrievalScope = {
      ...readScope,
      ...(retrievalViewer ? { viewer: retrievalViewer } : {}),
    }
    const snippets: RetrievedSnippet[] = []

    // Retrieval sources: RRF-ranked `searchService` hits (the primary grounding
    // surface). Every hit is citable by construction (locator + score).
    for (const source of module.sources) {
      if (source.kind !== 'retrieval') continue
      const hits = await readRetrievalSource(this.container, source, query, retrievalScope)
      for (const hit of hits) {
        if (!hit.locator || typeof hit.score !== 'number') continue
        snippets.push({
          sourceKind: 'retrieval',
          sourceRef: hit.ref,
          locator: hit.locator,
          snippet: typeof hit.record.snippet === 'string' ? hit.record.snippet : JSON.stringify(hit.record),
          score: hit.score,
        })
      }
    }

    // Structured `entity` sources also ground a proposal — emit them as citable
    // snippets (the record id is the locator, score defaults to a certain 1).
    // Redact encrypted/PII fields here too: a grounding snippet is agent-visible,
    // so it must obey the same least-privilege boundary as the packed bundle.
    for (const source of module.sources) {
      if (source.kind !== 'entity') continue
      const encryptedFields = await this.encryptedFieldNamesFor(source.entityType, readScope)
      const hits = await this.readEntitySource(source, readScope)
      for (const hit of hits) {
        const { record } = redactRecord(hit.record, encryptedFields)
        const locator = hit.locator ?? `${source.entityType}:${hit.ref}`
        snippets.push({
          sourceKind: 'entity',
          sourceRef: hit.ref,
          locator,
          snippet: JSON.stringify(record),
          score: hit.score ?? 1,
        })
      }
    }

    return snippets
  }

  private async collectCandidates(
    module: ContextModule,
    input: AssembleInput,
  ): Promise<{
    candidates: PackCandidate[]
    redactions: ContextRedactionApplied[]
    retrievalQueries: ContextPayloadRetrievalInput[]
  }> {
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const candidates: PackCandidate[] = []
    const redactionByField = new Map<string, ContextRedactionApplied>()
    const ordered = [...module.sources].sort((left, right) => left.priority - right.priority)

    const recordRedactions = (applied: ContextRedactionApplied[]): void => {
      for (const redaction of applied) {
        const key = `${redaction.field}:${redaction.rule}`
        if (!redactionByField.has(key)) redactionByField.set(key, redaction)
      }
    }

    // First pass: read structured `entity` sources. The mandatory floor comes
    // exclusively from these (retrieval is always optional fill), so we read it
    // before deriving the retrieval query from the assembled mandatory facts.
    // Each record is REDACTED here, before it becomes a candidate — encrypted/PII
    // field values never enter the pack, the budget estimate, or the payload.
    for (const source of ordered) {
      if (source.kind !== 'entity') continue
      const encryptedFields = await this.encryptedFieldNamesFor(source.entityType, scope)
      const hits = await this.readEntitySource(source, scope)
      for (const hit of hits) {
        const { record, redactions } = redactRecord(hit.record, encryptedFields)
        recordRedactions(redactions)
        const redactedHit = { ...hit, record }
        const provenance: ContextProvenance = source.provenance(redactedHit)
        candidates.push({
          kind: source.kind,
          tier: source.tier,
          hit: redactedHit,
          tokens: estimateTokens(record),
          provenance,
        })
      }
    }

    // Second pass: retrieval-ranked OPTIONAL fill (Phase 2). The query is derived
    // from the mandatory floor so retrieval is grounded in the subject the
    // capability MUST see; results pack into the budget remaining after the floor
    // and flow through the same routed/pruned recording as every other candidate.
    // Retrieval records are PII-redacted by name (no per-entity encryption map is
    // known for a fused snippet) so a sensitive field can't ride in via search.
    const retrievalQuery = buildRetrievalQuery(candidates, input.capability)
    const retrievalQueryHash = createHash('sha256').update(retrievalQuery).digest('hex')
    const retrievalQueries: ContextPayloadRetrievalInput[] = []
    const hasRetrievalSources = ordered.some((source) => source.kind === 'retrieval')
    const retrievalViewer = hasRetrievalSources
      ? await this.resolveSearchViewer(input.capability, scope, input)
      : undefined
    const retrievalScope: RetrievalScope = {
      ...scope,
      ...(retrievalViewer ? { viewer: retrievalViewer } : {}),
    }
    for (const source of ordered) {
      if (source.kind !== 'retrieval') continue
      const requestedK = source.limit ?? DEFAULT_RETRIEVAL_LIMIT
      if (retrievalQuery) {
        retrievalQueries.push({ query: retrievalQuery, queryHash: retrievalQueryHash, k: requestedK })
      }
      const hits = await readRetrievalSource(this.container, source, retrievalQuery, retrievalScope)
      for (const [index, hit] of hits.entries()) {
        const { record, redactions } = redactRecord(hit.record, [])
        recordRedactions(redactions)
        const redactedHit = {
          ...hit,
          record,
          retrieval: { queryHash: retrievalQueryHash, rank: index + 1, k: Math.max(requestedK, hits.length) },
        }
        const provenance: ContextProvenance = source.provenance(redactedHit)
        candidates.push({
          kind: source.kind,
          tier: source.tier,
          hit: redactedHit,
          tokens: estimateTokens(record),
          provenance,
        })
      }
    }

    // Third pass: document facts (Phase 3). Ingest any raw documents via the
    // swappable OCR/extraction pipeline, fold in any pre-ingested extractions,
    // then pack each fact as an OPTIONAL `document` candidate. Low-confidence
    // facts are excluded before they enter the pool (excludable-from-routing);
    // extracted text is UNTRUSTED data, never an instruction. Document records
    // also pass through PII-name redaction before packing.
    const extractions = await this.collectDocumentExtractions(input, scope)
    const minConfidence = input.documentMinConfidence ?? DEFAULT_DOCUMENT_MIN_CONFIDENCE
    for (const extraction of extractions) {
      for (const { fact, hit } of documentExtractionToCandidates(extraction, { minConfidence })) {
        const { record, redactions } = redactRecord(hit.record, [])
        recordRedactions(redactions)
        const redactedHit = { ...hit, record }
        candidates.push({
          kind: 'document',
          tier: 'optional',
          hit: redactedHit,
          tokens: estimateTokens(record),
          provenance: documentProvenance(fact),
        })
      }
    }

    return { candidates, redactions: [...redactionByField.values()], retrievalQueries }
  }

  /**
   * Ingest raw `documentInputs` through the swappable pipeline (org+tenant scoped)
   * and merge with any pre-supplied `documentExtractions`. Returns `[]` when no
   * documents are supplied or the ingest service is unregistered — document facts
   * are optional fill, so their absence never breaks assembly.
   */
  private async collectDocumentExtractions(
    input: AssembleInput,
    scope: { tenantId: string; organizationId: string },
  ): Promise<DocumentExtraction[]> {
    const extractions: DocumentExtraction[] = [...(input.documentExtractions ?? [])]
    const documentInputs = input.documentInputs ?? []
    if (documentInputs.length) {
      const service = this.documentIngestService
      if (service) {
        for (const document of documentInputs) {
          const extraction = await service.ingest({ ...document, scope })
          // The ingest pipeline binds every fact to this document's sourceRef; the
          // scope is the authority, so a cross-tenant document can never be folded in.
          extractions.push(extraction)
        }
      }
    }
    return extractions
  }

  private async resolveSearchViewer(
    capability: string,
    scope: { tenantId: string; organizationId: string },
    input: { viewer?: SearchViewer; viewerContext?: ContextViewerInput },
  ): Promise<SearchViewer | undefined> {
    if (input.viewer) {
      return input.viewer.container !== undefined
        ? input.viewer
        : { ...input.viewer, container: this.container }
    }
    if (!input.viewerContext) return undefined
    return buildRetrievalSearchViewer(this.container, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      capability,
      viewerContext: input.viewerContext,
    })
  }

  /**
   * Read a structured `entity` source via the `queryEngine` (`query_index`),
   * ALWAYS org+tenant scoped — cross-tenant reads are structurally impossible.
   */
  private async readEntitySource(
    source: ContextSourceDecl,
    scope: { tenantId: string; organizationId: string },
  ): Promise<ContextSourceHit[]> {
    const result = await this.queryEngine.query<Record<string, unknown>>(source.entityType, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      fields: source.fields,
      page: { page: 1, pageSize: 100 },
    })
    return result.items.map((record) => ({
      ref: String((record as { id?: unknown }).id ?? ''),
      record,
    }))
  }
}

function toPayloadRecord(candidate: PackCandidate): ContextPayloadRecordInput {
  return {
    kind: candidate.kind,
    ref: candidate.hit.ref,
    ...(candidate.hit.locator ? { locator: candidate.hit.locator } : {}),
    ...(candidate.hit.score !== undefined ? { score: candidate.hit.score } : {}),
    record: candidate.hit.record,
  }
}

/** Field names whose value is a human-meaningful term to seed retrieval. */
const RETRIEVAL_QUERY_FIELDS = ['title', 'name', 'subject', 'label', 'summary', 'description']

/**
 * Derive the retrieval query for the optional fill from the assembled mandatory
 * floor: the capability id plus short, human-meaningful values from the
 * mandatory facts. Deterministic and bounded so retrieval is grounded in what
 * the capability MUST see (not free-form user input).
 */
function buildRetrievalQuery(candidates: PackCandidate[], capability: string): string {
  const terms: string[] = [capability]
  for (const candidate of candidates) {
    if (candidate.tier !== 'mandatory') continue
    for (const field of RETRIEVAL_QUERY_FIELDS) {
      const value = candidate.hit.record[field]
      if (typeof value === 'string' && value.trim()) terms.push(value.trim())
    }
  }
  return [...new Set(terms)].join(' ').slice(0, 512).trim()
}
