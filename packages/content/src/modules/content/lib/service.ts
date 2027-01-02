import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { LegalDocument, type LegalDocumentLocalesMap } from '../data/entities'
import { emitContentEvent } from '../events'
import {
  LEGAL_DOCUMENTS_CACHE_TTL_MS,
  buildLegalDocumentCacheKey,
  buildLegalDocumentCacheTags,
  invalidateLegalDocumentCache,
  type ContentCacheServiceLike,
} from './cache'
import { computeLegalDocumentContentHash } from './contentHash'
import { bakeLocalesIdentityTokens, resolveLegalEntityForScope } from './tokens'
import { tryResolve, type ResolvableContainer } from './tryResolve'

const logger = createLogger('content').child({ component: 'legal-document-service' })

export type ResolvedLegalDocument = {
  id: string
  tenantId: string | null
  kind: string
  version: number
  effectiveAt: string
  publishedAt: string | null
  contentHash: string
  locale: string
  title: string
  markdown: string
  publishedLocales: LegalDocumentLocalesMap
}

type CachedPublishedRecord =
  | {
      found: true
      id: string
      tenantId: string | null
      kind: string
      version: number
      effectiveAt: string
      publishedAt: string | null
      contentHash: string
      publishedLocales: LegalDocumentLocalesMap
    }
  | { found: false }

export function pickLocaleEntry(
  locales: LegalDocumentLocalesMap | null | undefined,
  preferredLocale?: string | null,
): { locale: string; title: string; markdown: string } | null {
  if (!locales || typeof locales !== 'object') return null
  const keys = Object.keys(locales)
  if (keys.length === 0) return null

  const normalizedPref = typeof preferredLocale === 'string' ? preferredLocale.trim().toLowerCase() : ''
  const lookup = new Map<string, string>()
  for (const key of keys) {
    lookup.set(key.toLowerCase(), key)
  }

  const candidates: string[] = []
  if (normalizedPref) {
    candidates.push(normalizedPref)
    const dashIndex = normalizedPref.indexOf('-')
    if (dashIndex > 0) {
      candidates.push(normalizedPref.slice(0, dashIndex))
    }
  }
  candidates.push('en')

  for (const candidate of candidates) {
    const matchedKey = lookup.get(candidate)
    if (matchedKey && locales[matchedKey]) {
      const entry = locales[matchedKey]
      return { locale: matchedKey, title: entry.title, markdown: entry.markdown }
    }
  }

  const firstKey = keys.sort((left, right) => left < right ? -1 : left > right ? 1 : 0)[0]
  const firstEntry = firstKey ? locales[firstKey] : null
  if (!firstKey || !firstEntry) return null
  return { locale: firstKey, title: firstEntry.title, markdown: firstEntry.markdown }
}

export function hasNonEmptyLocaleContent(locales: LegalDocumentLocalesMap | null | undefined): boolean {
  if (!locales || typeof locales !== 'object') return false
  return Object.values(locales).some(
    (entry) =>
      entry &&
      typeof entry.title === 'string' &&
      entry.title.trim().length > 0 &&
      typeof entry.markdown === 'string' &&
      entry.markdown.trim().length > 0,
  )
}

export type PublishLegalDocumentInput = {
  id: string
  tenantId: string | null
  effectiveAt?: Date | null
  expectedUpdatedAt?: string | null
  request?: Request | null
  /** Optional explicit identity override (used by tests or callers that already resolved identity). */
  identityOverride?: { name: string; email?: string | null; address?: string | null; registration?: string | null } | null
}

export class LegalDocumentService {
  constructor(
    private readonly em: EntityManager,
    private readonly container: ResolvableContainer | null = null,
  ) {}

  private getCache(): ContentCacheServiceLike | null {
    return tryResolve<ContentCacheServiceLike>(this.container, 'cache')
  }

  /**
   * Scope-exact resolution of the currently effective published legal document.
   *
   * - When `scope.tenantId` is a UUID, queries ONLY `tenant_id = :t` (never instance rows).
   * - When `scope.tenantId` is `null`, queries ONLY `tenant_id IS NULL` (instance rows).
   * - Returns `null` when no effective published row exists (never returns a built-in sample).
   */
  async resolveCurrent(
    kind: string,
    scope: { tenantId: string | null },
    locale?: string | null,
  ): Promise<ResolvedLegalDocument | null> {
    const normalizedKind = kind.trim().toLowerCase()
    if (!normalizedKind) return null
    const tenantId = scope.tenantId ?? null
    const cache = this.getCache()
    const cacheKey = buildLegalDocumentCacheKey(tenantId, normalizedKind)
    const now = new Date()

    let record: CachedPublishedRecord | null = null
    if (cache) {
      try {
        const cached = await runWithCacheTenant(tenantId, () => cache.get(cacheKey))
        if (cached && typeof cached === 'object' && 'found' in cached) {
          record = cached as CachedPublishedRecord
        }
      } catch (err) {
        logger.warn('Legal document cache read failed; falling through to database', { err, kind: normalizedKind, tenantId })
        reportTelemetryError(err, { code: 'content.legal_documents.document_cache_read_failed' })
      }
    }

    if (!record) {
      const fork = typeof this.em.fork === 'function' ? this.em.fork() : this.em
      const where: FilterQuery<LegalDocument> = {
        tenantId,
        kind: normalizedKind,
        status: 'published',
        deletedAt: null,
        effectiveAt: { $lte: now },
      }
      const doc = await fork.findOne(LegalDocument, where, { orderBy: { version: 'DESC' } })

      // Check whether a future-dated published row exists so we do not cache past its effectiveAt.
      let ttlMs = LEGAL_DOCUMENTS_CACHE_TTL_MS
      const nextScheduled = await fork.findOne(
        LegalDocument,
        {
          tenantId,
          kind: normalizedKind,
          status: 'published',
          deletedAt: null,
          effectiveAt: { $gt: now },
        } as FilterQuery<LegalDocument>,
        { orderBy: { effectiveAt: 'ASC' } },
      )
      if (nextScheduled?.effectiveAt) {
        const untilEffective = nextScheduled.effectiveAt.getTime() - now.getTime()
        if (untilEffective > 0 && untilEffective < ttlMs) {
          ttlMs = Math.max(1_000, untilEffective)
        }
      }

      if (!doc) {
        record = { found: false }
      } else {
        const locales = doc.publishedLocales ?? doc.locales
        record = {
          found: true,
          id: doc.id,
          tenantId: doc.tenantId ?? null,
          kind: doc.kind,
          version: doc.version,
          effectiveAt: (doc.effectiveAt ?? doc.publishedAt ?? doc.createdAt).toISOString(),
          publishedAt: doc.publishedAt ? doc.publishedAt.toISOString() : null,
          contentHash: doc.contentHash ?? computeLegalDocumentContentHash({ kind: doc.kind, version: doc.version, locales }),
          publishedLocales: locales,
        }
      }

      if (cache) {
        try {
          await runWithCacheTenant(tenantId, () =>
            cache.set(cacheKey, record, {
              ttl: ttlMs,
              tags: buildLegalDocumentCacheTags(tenantId),
            }),
          )
        } catch (err) {
          logger.warn('Legal document cache write failed', { err, kind: normalizedKind, tenantId })
          reportTelemetryError(err, { code: 'content.legal_documents.document_cache_write_failed' })
        }
      }
    }

    if (!record.found) return null
    const picked = pickLocaleEntry(record.publishedLocales, locale)
    if (!picked) return null

    return {
      id: record.id,
      tenantId: record.tenantId,
      kind: record.kind,
      version: record.version,
      effectiveAt: record.effectiveAt,
      publishedAt: record.publishedAt,
      contentHash: record.contentHash,
      locale: picked.locale,
      title: picked.title,
      markdown: picked.markdown,
      publishedLocales: record.publishedLocales,
    }
  }

  async resolveCurrentBatch(
    kinds: readonly string[],
    scope: { tenantId: string | null },
    locale?: string | null,
  ): Promise<ResolvedLegalDocument[]> {
    const normalizedKinds = [...new Set(kinds.map((kind) => kind.trim().toLowerCase()).filter(Boolean))]
    if (!normalizedKinds.length) return []

    const tenantCondition = scope.tenantId === null ? 'tenant_id is null' : 'tenant_id = ?'
    const tenantParams = scope.tenantId === null ? [] : [scope.tenantId]
    const rows = await this.em.execute<{
      id: string
      kind: string
      version: number
      effective_at: Date
      published_at: Date | null
      content_hash: string | null
      locales: LegalDocumentLocalesMap
    }[]>(`
      select distinct on (kind) id, kind, version, effective_at, published_at, content_hash,
        coalesce(published_locales, locales) as locales
      from legal_documents
      where ${tenantCondition}
        and kind in (${normalizedKinds.map(() => '?').join(', ')})
        and status = 'published'
        and deleted_at is null
        and effective_at <= ?
      order by kind, version desc
    `, [...tenantParams, ...normalizedKinds, new Date()])
    const rowsByKind = new Map(rows.map((row) => [row.kind, row]))

    return normalizedKinds.flatMap((kind) => {
      const row = rowsByKind.get(kind)
      const picked = row && pickLocaleEntry(row.locales, locale)
      if (!row || !picked) return []
      return [{
        id: row.id,
        tenantId: scope.tenantId,
        kind,
        version: row.version,
        effectiveAt: new Date(row.effective_at).toISOString(),
        publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null,
        contentHash: row.content_hash ?? computeLegalDocumentContentHash({ kind, version: row.version, locales: row.locales }),
        publishedLocales: row.locales,
        ...picked,
      }]
    })
  }

  async getById(
    id: string,
    scope?: { tenantId?: string | null; enforceScope?: boolean },
  ): Promise<LegalDocument | null> {
    const fork = typeof this.em.fork === 'function' ? this.em.fork() : this.em
    const where: FilterQuery<LegalDocument> = {
      id,
      deletedAt: null,
      ...(scope?.enforceScope ? { tenantId: scope.tenantId ?? null } : {}),
    }
    return fork.findOne(LegalDocument, where)
  }

  async getLatestPublished(
    kind: string,
    scope: { tenantId: string | null },
  ): Promise<LegalDocument | null> {
    const fork = typeof this.em.fork === 'function' ? this.em.fork() : this.em
    return fork.findOne(
      LegalDocument,
      {
        tenantId: scope.tenantId ?? null,
        kind: kind.trim().toLowerCase(),
        status: 'published',
        deletedAt: null,
      } as FilterQuery<LegalDocument>,
      { orderBy: { version: 'DESC' } },
    )
  }

  async publish(input: PublishLegalDocumentInput): Promise<LegalDocument> {
    const fork = typeof this.em.fork === 'function' ? this.em.fork() : this.em
    const tenantId = input.tenantId ?? null
    const doc = await fork.findOne(LegalDocument, {
      id: input.id,
      tenantId,
      deletedAt: null,
    } as FilterQuery<LegalDocument>)

    if (!doc) {
      throw notFound('content.legalDocuments.errors.notFound')
    }

    if (doc.status === 'published') {
      throw new CrudHttpError(409, {
        error: 'content.legalDocuments.errors.publishedImmutable',
        code: 'content.legalDocuments.errors.publishedImmutable',
      })
    }

    if (!hasNonEmptyLocaleContent(doc.locales)) {
      throw new CrudHttpError(422, {
        error: 'content.legalDocuments.errors.emptyLocales',
        code: 'content.legalDocuments.errors.emptyLocales',
      })
    }

    if (this.container && (input.expectedUpdatedAt || input.request)) {
      await enforceCommandOptimisticLockWithGuards(this.container as never, {
        resourceKind: 'content.legal_document',
        resourceId: doc.id,
        current: doc.updatedAt,
        expected: input.expectedUpdatedAt ?? undefined,
        request: input.request ?? undefined,
      })
    }

    const identity =
      input.identityOverride !== undefined
        ? input.identityOverride
        : (await resolveLegalEntityForScope(this.container, { tenantId })).identity

    const publishedLocales = bakeLocalesIdentityTokens(doc.locales, identity)
    const contentHash = computeLegalDocumentContentHash({
      kind: doc.kind,
      version: doc.version,
      locales: publishedLocales,
    })

    const now = new Date()
    doc.status = 'published'
    doc.publishedLocales = publishedLocales
    doc.contentHash = contentHash
    doc.publishedAt = now
    doc.effectiveAt = input.effectiveAt ?? doc.effectiveAt ?? now
    doc.updatedAt = now

    await fork.flush()

    await invalidateLegalDocumentCache(this.getCache(), tenantId, doc.kind)

    try {
      await emitContentEvent(
        'content.legal_document.published',
        {
          id: doc.id,
          tenantId,
          organizationId: doc.organizationId ?? null,
          kind: doc.kind,
          version: doc.version,
          contentHash,
        },
        {
          persistent: true,
          tenantId,
          organizationId: doc.organizationId ?? null,
        },
      )
    } catch (err) {
      logger.warn('Failed to emit content.legal_document.published event', { err, documentId: doc.id })
      reportTelemetryError(err, { code: 'content.legal_documents.publish_event_failed' })
    }

    return doc
  }
}

export function createLegalDocumentService(
  em: EntityManager,
  container?: ResolvableContainer | null,
): LegalDocumentService {
  return new LegalDocumentService(em, container ?? null)
}
