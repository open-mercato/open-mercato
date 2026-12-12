import type { EntityManager } from '@mikro-orm/postgresql'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  DocumentEntityLink,
  DocumentFavorite,
  DocumentShare,
  DocumentWatcher,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const ERASED_DOCUMENT_LINK_LABEL = '[Erased]'

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

type ResolvedDocumentUserLinks = {
  favorites: DocumentFavorite[]
  watchers: DocumentWatcher[]
  shares: DocumentShare[]
  entityLinks: DocumentEntityLink[]
}

export function createDocumentsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
  ): Promise<ResolvedDocumentUserLinks> => {
    const empty: ResolvedDocumentUserLinks = {
      favorites: [],
      watchers: [],
      shares: [],
      entityLinks: [],
    }
    if (!request.scope.tenantId || !request.subject || !UUID_RE.test(request.subject.id)) {
      return empty
    }

    const base = scopeWhere(request.scope)

    if (request.subject.kind === 'auth:user') {
      const userId = request.subject.id
      const [favorites, watchers, shares] = await Promise.all([
        targetEm.find(DocumentFavorite, { ...base, userId }),
        targetEm.find(DocumentWatcher, { ...base, userId }),
        targetEm.find(DocumentShare, { ...base, principalType: 'user', principalId: userId }),
      ])
      return { favorites, watchers, shares, entityLinks: [] }
    }

    if (request.subject.kind === 'customers:person') {
      const entityLinks = await targetEm.find(DocumentEntityLink, {
        ...base,
        customerEntityId: request.subject.id,
        customerKind: 'person',
      })
      return { favorites: [], watchers: [], shares: [], entityLinks }
    }

    return empty
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const base = scopeWhere(scope)
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id: string) => found.set(`${kind}:${id}`, { kind, id })

      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (userIds.length > 0) {
        const [favs, watches, shares] = await Promise.all([
          em.find(DocumentFavorite, { ...base, userId: { $in: userIds } }, { fields: ['userId'] }),
          em.find(DocumentWatcher, { ...base, userId: { $in: userIds } }, { fields: ['userId'] }),
          em.find(DocumentShare, { ...base, principalType: 'user', principalId: { $in: userIds } }, { fields: ['principalId'] }),
        ])
        for (const f of favs) add('auth:user', f.userId)
        for (const w of watches) add('auth:user', w.userId)
        for (const s of shares) add('auth:user', s.principalId)
      }

      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      if (personIds.length > 0) {
        const links = await em.find(
          DocumentEntityLink,
          { ...base, customerEntityId: { $in: personIds }, customerKind: 'person' },
          { fields: ['customerEntityId'] },
        )
        for (const link of links) {
          if (link.customerEntityId) add('customers:person', link.customerEntityId)
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const sections = [
        ...(records.favorites.length > 0 ? [{ key: 'document_favorites', records: records.favorites.length }] : []),
        ...(records.watchers.length > 0 ? [{ key: 'document_watchers', records: records.watchers.length }] : []),
        ...(records.shares.length > 0 ? [{ key: 'document_shares', records: records.shares.length }] : []),
        ...(records.entityLinks.length > 0 ? [{ key: 'document_entity_links', records: records.entityLinks.length }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []

      if (records.favorites.length > 0) {
        sections.push({
          key: 'document_favorites',
          records: records.favorites.map((f) => ({
            id: f.id,
            documentId: f.documentId,
            createdAt: toIso(f.createdAt),
          })),
        })
      }
      if (records.watchers.length > 0) {
        sections.push({
          key: 'document_watchers',
          records: records.watchers.map((w) => ({
            id: w.id,
            documentId: w.documentId,
            createdAt: toIso(w.createdAt),
          })),
        })
      }
      if (records.shares.length > 0) {
        sections.push({
          key: 'document_shares',
          records: records.shares.map((s) => ({
            id: s.id,
            documentId: s.documentId,
            permission: s.permission,
            createdAt: toIso(s.createdAt),
          })),
        })
      }
      if (records.entityLinks.length > 0) {
        sections.push({
          key: 'document_entity_links',
          records: records.entityLinks.map((l) => ({
            id: l.id,
            documentId: l.documentId,
            customerEntityId: l.customerEntityId ?? null,
            labelSnapshot: l.labelSnapshot,
            source: l.source,
            createdAt: toIso(l.createdAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request)

        const touched: PrivacyRecordRef[] = []
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []

        for (const fav of records.favorites) {
          const ref: PrivacyRecordRef = { entityType: 'documents:document_favorite', recordId: fav.id, organizationId: fav.organizationId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const watch of records.watchers) {
          const ref: PrivacyRecordRef = { entityType: 'documents:document_watcher', recordId: watch.id, organizationId: watch.organizationId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const share of records.shares) {
          const ref: PrivacyRecordRef = { entityType: 'documents:document_share', recordId: share.id, organizationId: share.organizationId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const link of records.entityLinks) {
          const ref: PrivacyRecordRef = { entityType: 'documents:document_entity_link', recordId: link.id, organizationId: link.organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(records.favorites.length > 0 ? [{ table: 'document_favorites', action: 'delete' as const, count: records.favorites.length }] : []),
          ...(records.watchers.length > 0 ? [{ table: 'document_watchers', action: 'delete' as const, count: records.watchers.length }] : []),
          ...(records.shares.length > 0 ? [{ table: 'document_shares', action: 'delete' as const, count: records.shares.length }] : []),
          ...(records.entityLinks.length > 0 ? [{ table: 'document_entity_links', action: 'anonymize' as const, count: records.entityLinks.length }] : []),
        ]

        if (opts.dryRun) {
          return {
            deleted: deletedRefs.length,
            anonymized: anonymizedRefs.length,
            retained: [],
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        if (records.favorites.length > 0) {
          await ownerEm.nativeDelete(DocumentFavorite, { id: { $in: records.favorites.map((r) => r.id) } })
        }
        if (records.watchers.length > 0) {
          await ownerEm.nativeDelete(DocumentWatcher, { id: { $in: records.watchers.map((r) => r.id) } })
        }
        if (records.shares.length > 0) {
          await ownerEm.nativeDelete(DocumentShare, { id: { $in: records.shares.map((r) => r.id) } })
        }
        if (records.entityLinks.length > 0) {
          for (const link of records.entityLinks) {
            link.labelSnapshot = ERASED_DOCUMENT_LINK_LABEL
          }
          await ownerEm.flush()
        }

        return {
          deleted: deletedRefs.length,
          anonymized: anonymizedRefs.length,
          retained: [],
          touched,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return runErase(em)
    },
  }
}
