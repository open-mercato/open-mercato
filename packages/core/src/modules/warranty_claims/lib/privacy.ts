import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportFileRef,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimRegistration,
  WarrantyClaimReturnLabelOperation,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000
const TERMINAL_ERASABLE_STATUSES = new Set(['closed', 'cancelled'])

export type WarrantyClaimsPrivacyAttachmentServiceLike = {
  listByRecordRefs?(
    scope: { tenantId: string; organizationId?: string | null },
    refs: readonly { entityType: string; recordId: string }[],
  ): Promise<Array<{ attachmentId: string; fileName: string; fileSize: number }>>
}

export type WarrantyClaimsPrivacyHandlerDeps = {
  em: EntityManager
  attachmentService?: WarrantyClaimsPrivacyAttachmentServiceLike | null
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) return { tenantId: scope.tenantId }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function resolveClaimId(ref: unknown): string | null {
  if (!ref) return null
  if (typeof ref === 'string') return ref
  if (typeof ref === 'object' && 'id' in ref && typeof (ref as { id?: unknown }).id === 'string') {
    return (ref as { id: string }).id
  }
  return null
}

function emptyEraseResult(): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    filesToDelete: [],
    deletedRefs: [],
    anonymizedRefs: [],
    blockers: [],
    tableBreakdown: [],
  }
}

export function createWarrantyClaimsPrivacyHandler(
  deps: WarrantyClaimsPrivacyHandlerDeps,
): PrivacyHandler {
  const { em, attachmentService } = deps

  const findMatchingRecords = async (
    targetEm: EntityManager,
    scope: PrivacyScope,
    lookup: PrivacyLookup,
    subject?: PrivacySubject,
    opts?: PrivacyFindSubjectsOptions,
  ): Promise<{ claims: WarrantyClaim[]; registrations: WarrantyClaimRegistration[] }> => {
    if (!scope.tenantId) return { claims: [], registrations: [] }

    const customerIds = new Set(getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id)))
    const portalUserIds = new Set(getLookupValuesByKind(lookup, 'portal_user_id').filter((id) => UUID_RE.test(id)))
    const emails = new Set(getLookupValuesByKind(lookup, 'email'))

    if (subject?.kind === 'customers:person' && UUID_RE.test(subject.id)) {
      customerIds.add(subject.id)
    }
    if (subject?.kind === 'customer_accounts:user' && UUID_RE.test(subject.id)) {
      portalUserIds.add(subject.id)
    }

    if (customerIds.size === 0 && portalUserIds.size === 0 && emails.size === 0) {
      return { claims: [], registrations: [] }
    }

    const base = scopeWhere(scope)
    const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const matchedClaims = new Map<string, WarrantyClaim>()
    const matchedRegistrations = new Map<string, WarrantyClaimRegistration>()

    const allCustomerIds = Array.from(new Set([...customerIds, ...portalUserIds]))

    if (allCustomerIds.length > 0) {
      const [directClaims, directRegistrations, actorEvents] = await Promise.all([
        findWithDecryption(
          targetEm,
          WarrantyClaim,
          { ...base, customerId: { $in: allCustomerIds } },
          { orderBy: { createdAt: 'asc' } },
          decryptScope,
        ),
        findWithDecryption(
          targetEm,
          WarrantyClaimRegistration,
          { ...base, customerId: { $in: allCustomerIds } },
          { orderBy: { createdAt: 'asc' } },
          decryptScope,
        ),
        targetEm.find(
          WarrantyClaimEvent,
          { ...base, actorCustomerId: { $in: allCustomerIds } },
          { fields: ['claim'] },
        ),
      ])
      for (const claim of directClaims) matchedClaims.set(claim.id, claim)
      for (const reg of directRegistrations) matchedRegistrations.set(reg.id, reg)

      const eventClaimIds = Array.from(
        new Set(
          actorEvents
            .map((evt) => resolveClaimId(evt.claim))
            .filter((id): id is string => typeof id === 'string' && id.length > 0 && !matchedClaims.has(id)),
        ),
      )
      if (eventClaimIds.length > 0) {
        const eventClaims = await findWithDecryption(
          targetEm,
          WarrantyClaim,
          { ...base, id: { $in: eventClaimIds } },
          { orderBy: { createdAt: 'asc' } },
          decryptScope,
        )
        for (const claim of eventClaims) matchedClaims.set(claim.id, claim)
      }
    }

    if (emails.size > 0) {
      const markIncomplete = opts?.markScanIncomplete ?? (() => {
        throw new Error('[internal] Warranty claims privacy scan did not complete')
      })
      const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS
      let lastId: string | null = null
      for (;;) {
        if (Date.now() >= deadline) {
          markIncomplete()
          break
        }
        const batch: WarrantyClaim[] = await findWithDecryption(
          targetEm,
          WarrantyClaim,
          {
            ...base,
            contactEmail: { $ne: null },
            ...(lastId ? { id: { $gt: lastId } } : {}),
          },
          { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
          decryptScope,
        )
        if (batch.length === 0) break
        for (const claim of batch) {
          lastId = claim.id
          if (claim.contactEmail === null || claim.contactEmail === undefined) continue
          if (looksLikeEncryptedPayload(claim.contactEmail)) {
            markIncomplete()
            continue
          }
          const normalized = typeof claim.contactEmail === 'string' ? claim.contactEmail.trim().toLowerCase() : ''
          if (normalized && emails.has(normalized)) {
            matchedClaims.set(claim.id, claim)
          }
        }
        if (batch.length < SCAN_BATCH_SIZE) break
      }
    }

    return {
      claims: Array.from(matchedClaims.values()),
      registrations: Array.from(matchedRegistrations.values()),
    }
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      const { claims, registrations } = await findMatchingRecords(em, scope, lookup, undefined, opts)
      const found = new Map<string, PrivacySubject>()
      for (const claim of claims) {
        if (claim.customerId && UUID_RE.test(claim.customerId)) {
          found.set(`customers:person:${claim.customerId}`, { kind: 'customers:person', id: claim.customerId })
        }
      }
      for (const reg of registrations) {
        if (reg.customerId && UUID_RE.test(reg.customerId)) {
          found.set(`customers:person:${reg.customerId}`, { kind: 'customers:person', id: reg.customerId })
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      if (
        request.subject &&
        request.subject.kind !== 'customers:person' &&
        request.subject.kind !== 'customer_accounts:user'
      ) {
        return { sections: [], files: 0 }
      }
      const { claims, registrations } = await findMatchingRecords(em, request.scope, request.lookup, request.subject)
      if (claims.length === 0 && registrations.length === 0) {
        return { sections: [], files: 0 }
      }

      const base = scopeWhere(request.scope)
      const claimIds = claims.map((claim) => claim.id)
      const [lines, events] = await Promise.all([
        claimIds.length > 0 ? em.find(WarrantyClaimLine, { ...base, claim: { $in: claimIds } }, { fields: ['id'] }) : [],
        claimIds.length > 0 ? em.count(WarrantyClaimEvent, { ...base, claim: { $in: claimIds } }) : 0,
      ])

      const proofIds = new Set(
        registrations
          .map((reg) => reg.proofAttachmentId)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      )

      let files = proofIds.size
      let bytes = 0
      if (attachmentService?.listByRecordRefs) {
        const refs = [
          ...claimIds.map((recordId) => ({ entityType: 'warranty_claims:warranty_claim', recordId })),
          ...lines.map((line) => ({ entityType: 'warranty_claims:warranty_claim_line', recordId: line.id })),
          ...registrations.map((reg) => ({
            entityType: 'warranty_claims:warranty_claim_registration',
            recordId: reg.id,
          })),
        ]
        if (refs.length > 0) {
          const attachments = await attachmentService.listByRecordRefs(request.scope, refs)
          const seen = new Set(proofIds)
          for (const item of attachments) {
            if (!seen.has(item.attachmentId)) {
              seen.add(item.attachmentId)
              files += 1
            }
            bytes += item.fileSize
          }
        }
      }

      return {
        sections: [
          ...(claims.length > 0 ? [{ key: 'warranty_claims', records: claims.length }] : []),
          ...(lines.length > 0 ? [{ key: 'warranty_claim_lines', records: lines.length }] : []),
          ...(events > 0 ? [{ key: 'warranty_claim_events', records: events }] : []),
          ...(registrations.length > 0
            ? [{ key: 'warranty_claim_registrations', records: registrations.length }]
            : []),
        ],
        files,
        bytes,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      if (
        request.subject &&
        request.subject.kind !== 'customers:person' &&
        request.subject.kind !== 'customer_accounts:user'
      ) {
        return { sections: [] }
      }
      const { claims, registrations } = await findMatchingRecords(em, request.scope, request.lookup, request.subject)
      if (claims.length === 0 && registrations.length === 0) {
        return { sections: [] }
      }

      const base = scopeWhere(request.scope)
      const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
      const claimIds = claims.map((claim) => claim.id)
      const [lines, events] = await Promise.all([
        claimIds.length > 0
          ? findWithDecryption(em, WarrantyClaimLine, { ...base, claim: { $in: claimIds } }, undefined, decryptScope)
          : [],
        claimIds.length > 0
          ? findWithDecryption(em, WarrantyClaimEvent, { ...base, claim: { $in: claimIds } }, undefined, decryptScope)
          : [],
      ])

      const sections: PrivacyExportResult['sections'] = []
      if (claims.length > 0) {
        sections.push({
          key: 'warranty_claims',
          records: claims.map((claim) => ({
            id: claim.id,
            claimNumber: claim.claimNumber,
            claimType: claim.claimType,
            status: claim.status,
            channel: claim.channel,
            customerId: claim.customerId ?? null,
            customerName: claim.customerName ?? null,
            contactEmail: claim.contactEmail ?? null,
            orderId: claim.orderId ?? null,
            orderNumber: claim.orderNumber ?? null,
            reasonCode: claim.reasonCode ?? null,
            notes: claim.notes ?? null,
            resolutionSummary: claim.resolutionSummary ?? null,
            returnCarrier: claim.returnCarrier ?? null,
            returnLabelUrl: claim.returnLabelUrl ?? null,
            returnTrackingNumber: claim.returnTrackingNumber ?? null,
            submittedAt: toIso(claim.submittedAt),
            resolvedAt: toIso(claim.resolvedAt),
            closedAt: toIso(claim.closedAt),
            createdAt: toIso(claim.createdAt),
            updatedAt: toIso(claim.updatedAt),
          })),
        })
      }

      if (lines.length > 0) {
        sections.push({
          key: 'warranty_claim_lines',
          records: lines.map((line) => ({
            id: line.id,
            claimId: resolveClaimId(line.claim),
            lineNo: line.lineNo,
            productName: line.productName ?? null,
            sku: line.sku ?? null,
            serialNumber: line.serialNumber ?? null,
            faultCode: line.faultCode ?? null,
            faultDescription: line.faultDescription ?? null,
            inspectionNotes: line.inspectionNotes ?? null,
            lineStatus: line.lineStatus,
            createdAt: toIso(line.createdAt),
          })),
        })
      }

      if (events.length > 0) {
        sections.push({
          key: 'warranty_claim_events',
          records: events.map((evt) => ({
            id: evt.id,
            claimId: resolveClaimId(evt.claim),
            kind: evt.kind,
            visibility: evt.visibility,
            body: evt.body ?? null,
            payload: evt.payload ?? null,
            createdAt: toIso(evt.createdAt),
          })),
        })
      }

      if (registrations.length > 0) {
        sections.push({
          key: 'warranty_claim_registrations',
          records: registrations.map((reg) => ({
            id: reg.id,
            customerId: reg.customerId ?? null,
            orderId: reg.orderId ?? null,
            productName: reg.productName ?? null,
            sku: reg.sku ?? null,
            serialNumber: reg.serialNumber ?? null,
            purchaseDate: toIso(reg.purchaseDate),
            warrantyExpiresAt: toIso(reg.warrantyExpiresAt),
            proofAttachmentId: reg.proofAttachmentId ?? null,
            notes: reg.notes ?? null,
            createdAt: toIso(reg.createdAt),
          })),
        })
      }

      const files: PrivacyExportFileRef[] = []
      const seenFileIds = new Set<string>()
      for (const reg of registrations) {
        if (reg.proofAttachmentId && !seenFileIds.has(reg.proofAttachmentId)) {
          seenFileIds.add(reg.proofAttachmentId)
          files.push({ attachmentId: reg.proofAttachmentId, fileName: `registration-proof-${reg.id}` })
        }
      }
      if (attachmentService?.listByRecordRefs) {
        const refs = [
          ...claimIds.map((recordId) => ({ entityType: 'warranty_claims:warranty_claim', recordId })),
          ...lines.map((line) => ({ entityType: 'warranty_claims:warranty_claim_line', recordId: line.id })),
          ...registrations.map((reg) => ({
            entityType: 'warranty_claims:warranty_claim_registration',
            recordId: reg.id,
          })),
        ]
        if (refs.length > 0) {
          const attachments = await attachmentService.listByRecordRefs(request.scope, refs)
          for (const item of attachments) {
            if (!seenFileIds.has(item.attachmentId)) {
              seenFileIds.add(item.attachmentId)
              files.push({ attachmentId: item.attachmentId, fileName: item.fileName })
            }
          }
        }
      }

      return { sections, files: files.length > 0 ? files : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        if (
          request.subject &&
          request.subject.kind !== 'customers:person' &&
          request.subject.kind !== 'customer_accounts:user'
        ) {
          return emptyEraseResult()
        }

        const { claims, registrations } = await findMatchingRecords(
          ownerEm,
          request.scope,
          request.lookup,
          request.subject,
        )
        if (claims.length === 0 && registrations.length === 0) {
          return emptyEraseResult()
        }

        const openClaims = claims.filter((claim) => !TERMINAL_ERASABLE_STATUSES.has(claim.status))
        if (openClaims.length > 0) {
          const blocker: PrivacyEraseBlocker = {
            table: 'warranty_claims',
            count: openClaims.length,
            reason: 'open_case',
            ...(request.subject ? { subject: request.subject } : {}),
            retainedUntil: null,
            canFallbackAnonymize: false,
          }
          return {
            deleted: 0,
            anonymized: 0,
            retained: [],
            touched: [],
            filesToDelete: [],
            deletedRefs: [],
            anonymizedRefs: [],
            blockers: [blocker],
            tableBreakdown: [
              {
                table: 'warranty_claims',
                action: 'blocked',
                count: openClaims.length,
                reason: 'open_case',
              },
            ],
          }
        }

        const base = scopeWhere(request.scope)
        const claimIds = claims.map((claim) => claim.id)
        const hardDelete = resolveEffectiveEraseMode(opts) === 'hard_delete'
        const [lines, events, referencingClaims] = await Promise.all([
          claimIds.length > 0
            ? ownerEm.find(WarrantyClaimLine, { ...base, claim: { $in: claimIds } }, { fields: ['id', 'organizationId', 'claim'] })
            : [],
          claimIds.length > 0
            ? ownerEm.find(WarrantyClaimEvent, { ...base, claim: { $in: claimIds } }, { fields: ['id', 'organizationId', 'claim', 'actorCustomerId'] })
            : [],
          hardDelete && claimIds.length > 0
            ? ownerEm.find(WarrantyClaim, { ...base, sourceClaimId: { $in: claimIds } }, { fields: ['sourceClaimId'] })
            : [],
        ])

        const subject = request.subject
        const customerIds = new Set([
          ...getLookupValuesByKind(request.lookup, 'person_id'),
          ...getLookupValuesByKind(request.lookup, 'portal_user_id'),
          ...(subject ? [subject.id] : []),
        ])
        const sharedClaimIds = new Set(
          events
            .filter((event) => event.actorCustomerId && !customerIds.has(event.actorCustomerId))
            .map((event) => resolveClaimId(event.claim)),
        )
        const sharedClaims = claims.filter((claim) =>
          sharedClaimIds.has(claim.id) || (claim.customerId && !customerIds.has(claim.customerId)),
        )
        const sharedIds = new Set(sharedClaims.map((claim) => claim.id))
        const referencedClaimIds = new Set(referencingClaims.map((claim) => claim.sourceClaimId))
        const commercialClaims = claims.filter((claim) =>
          !sharedIds.has(claim.id) && (
            referencedClaimIds.has(claim.id) ||
            Boolean(claim.orderId || claim.salesReturnId || claim.replacementOrderId || claim.creditMemoId || claim.sourceClaimId)
          ),
        )
        const retained: PrivacyEraseResult['retained'] = [
          ...(sharedClaims.length > 0 ? [{
            table: 'warranty_claims',
            count: sharedClaims.length,
            reason: 'other_party' as const,
            retainedUntil: null,
            ...(subject ? { subject, requiresRootRef: subject } : {}),
          }] : []),
          ...(hardDelete && commercialClaims.length > 0 ? [{
            table: 'warranty_claims',
            count: commercialClaims.length,
            reason: 'other_party' as const,
            retainedUntil: null,
            ...(subject ? { subject } : {}),
          }] : []),
        ]
        if (hardDelete && !opts.fallbackToAnonymize && retained.length > 0) {
          return {
            ...emptyEraseResult(),
            retained,
            blockers: retained.map(({ table, count, reason, requiresRootRef }) => ({
              table, count, reason, canFallbackAnonymize: true,
              ...(subject ? { subject } : {}),
              ...(requiresRootRef ? { requiresRootRef } : {}),
            })),
            tableBreakdown: retained.map(({ table, count, reason }) => ({
              table, count, reason, action: 'blocked',
            })),
          }
        }

        const editableClaims = claims.filter((claim) => !sharedIds.has(claim.id))
        const commercialIds = new Set(commercialClaims.map((claim) => claim.id))
        const deletableClaims = hardDelete ? editableClaims.filter((claim) => !commercialIds.has(claim.id)) : []
        const deletableIds = new Set(deletableClaims.map((claim) => claim.id))
        const anonymizableClaims = editableClaims.filter((claim) => !deletableIds.has(claim.id))
        const anonymizableIds = new Set(anonymizableClaims.map((claim) => claim.id))
        const editableIds = new Set(editableClaims.map((claim) => claim.id))
        const editableLines = lines.filter((line) => editableIds.has(resolveClaimId(line.claim) ?? ''))
        const editableEvents = events.filter((event) => editableIds.has(resolveClaimId(event.claim) ?? ''))
        const claimGroups = [
          { table: 'warranty_claims', entityType: 'warranty_claims:warranty_claim', rows: editableClaims },
          { table: 'warranty_claim_lines', entityType: 'warranty_claims:warranty_claim_line', rows: editableLines },
          { table: 'warranty_claim_events', entityType: 'warranty_claims:warranty_claim_event', rows: editableEvents },
        ] as const

        const fileIdSet = new Set<string>()
        for (const reg of registrations) {
          if (reg.proofAttachmentId && reg.proofAttachmentId.trim().length > 0) {
            fileIdSet.add(reg.proofAttachmentId)
          }
        }
        if (attachmentService?.listByRecordRefs) {
          const refs = [
            ...editableClaims.map(({ id: recordId }) => ({ entityType: 'warranty_claims:warranty_claim', recordId })),
            ...editableLines.map((line) => ({ entityType: 'warranty_claims:warranty_claim_line', recordId: line.id })),
            ...registrations.map((reg) => ({
              entityType: 'warranty_claims:warranty_claim_registration',
              recordId: reg.id,
            })),
          ]
          if (refs.length > 0) {
            const attachments = await attachmentService.listByRecordRefs(request.scope, refs)
            for (const item of attachments) {
              fileIdSet.add(item.attachmentId)
            }
          }
        }
        const filesToDelete = Array.from(fileIdSet)

        const deletedRefs: PrivacyRecordRef[] = registrations.map((reg) => ({
          entityType: 'warranty_claims:warranty_claim_registration',
          recordId: reg.id,
          organizationId: reg.organizationId ?? null,
        }))

        const anonymizedRefs: PrivacyRecordRef[] = []
        const tableBreakdown: PrivacyEraseTableBreakdown[] = retained.map(({ table, count, reason }) => ({
          table, count, reason, action: 'retain',
        }))
        for (const { table, entityType, rows } of claimGroups) {
          let deletedCount = 0
          let anonymizedCount = 0
          for (const row of rows) {
            const claimId = 'claim' in row ? resolveClaimId(row.claim) : row.id
            const ref = { entityType, recordId: row.id, organizationId: row.organizationId ?? null }
            if (claimId && deletableIds.has(claimId)) {
              deletedRefs.push(ref)
              deletedCount++
            } else {
              anonymizedRefs.push(ref)
              anonymizedCount++
            }
          }
          if (deletedCount > 0) tableBreakdown.push({ table, action: 'delete', count: deletedCount })
          if (anonymizedCount > 0) tableBreakdown.push({ table, action: 'anonymize', count: anonymizedCount })
        }
        if (registrations.length > 0) {
          tableBreakdown.push({ table: 'warranty_claim_registrations', action: 'delete', count: registrations.length })
        }
        const relatedClaimIds = [...Array.from(deletableIds), ...Array.from(anonymizableIds)]
        const rlOps = relatedClaimIds.length > 0
          ? await em.find(WarrantyClaimReturnLabelOperation, { ...base, claimId: { $in: relatedClaimIds } })
          : []
        const deletableRlOpCount = rlOps.filter((op) => deletableIds.has(op.claimId)).length
        const anonymizableRlOpCount = rlOps.filter((op) => anonymizableIds.has(op.claimId)).length
        if (deletableRlOpCount > 0) {
          tableBreakdown.push({ table: 'warranty_claim_return_label_operations', action: 'delete', count: deletableRlOpCount })
        }
        if (anonymizableRlOpCount > 0) {
          tableBreakdown.push({ table: 'warranty_claim_return_label_operations', action: 'anonymize', count: anonymizableRlOpCount })
        }
        const touched = [...deletedRefs, ...anonymizedRefs]

        if (opts.dryRun) {
          return {
            deleted: deletedRefs.length,
            anonymized: anonymizedRefs.length,
            retained,
            touched,
            filesToDelete,
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const mutate = async (tx: EntityManager) => {
          if (deletableClaims.length > 0) {
            const claimFilter = { ...base, claim: { $in: Array.from(deletableIds) } }
            await tx.nativeDelete(WarrantyClaimReturnLabelOperation, { ...base, claimId: { $in: Array.from(deletableIds) } })
            await tx.nativeDelete(WarrantyClaimEvent, claimFilter)
            await tx.nativeDelete(WarrantyClaimLine, claimFilter)
            await tx.nativeDelete(WarrantyClaim, { ...base, id: { $in: Array.from(deletableIds) } })
          }
          if (anonymizableClaims.length > 0) {
            const ids = Array.from(anonymizableIds)
            const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
            const [managedClaims, managedLines, managedEvents, managedRlOps] = await Promise.all([
              findWithDecryption(tx, WarrantyClaim, { ...base, id: { $in: ids } }, undefined, decryptScope),
              findWithDecryption(tx, WarrantyClaimLine, { ...base, claim: { $in: ids } }, undefined, decryptScope),
              findWithDecryption(tx, WarrantyClaimEvent, { ...base, claim: { $in: ids } }, undefined, decryptScope),
              tx.find(WarrantyClaimReturnLabelOperation, { ...base, claimId: { $in: ids } }),
            ])
            for (const op of managedRlOps) {
              op.labelUrl = null
              op.trackingNumber = null
              op.carrier = null
              op.externalLabelId = null
              op.idempotencyKey = `redacted:${op.id}`
            }

            for (const claim of managedClaims) {
              claim.customerId = null
              claim.customerName = null
              claim.contactEmail = null
              claim.notes = null
              claim.resolutionSummary = null
              claim.returnLabelUrl = null
              claim.returnTrackingNumber = null
              claim.externalRef = null
              claim.intakeMessageRef = null
            }

            for (const line of managedLines) {
              line.faultDescription = null
              line.inspectionNotes = null
              line.assessmentPayload = null
            }

            for (const evt of managedEvents) {
              evt.body = null
              evt.payload = null
              evt.actorCustomerId = null
            }
          }

          if (registrations.length > 0) {
            await tx.nativeDelete(WarrantyClaimRegistration, {
              ...base,
              id: { $in: registrations.map((reg) => reg.id) },
            })
          }

          await tx.flush()
        }

        if (ownerTx) await mutate(ownerTx)
        else await em.fork().transactional(mutate)

        return {
          deleted: deletedRefs.length,
          anonymized: anonymizedRefs.length,
          retained,
          touched,
          filesToDelete,
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', erase) : erase()
    },
  }
}
