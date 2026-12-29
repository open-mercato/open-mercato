import { createHash } from 'node:crypto'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { type EudrDueDiligenceStatement, EudrEvidenceSubmission, EudrPlot, EudrProductMapping } from '../data/entities'
import { computeSubmissionCompleteness } from './completeness'
import { validatedGeolocations } from './geometry'

type Scope = { tenantId: string; organizationId: string }
type DocumentRow = {
  id: string
  record_id: string
  created_at: Date
  file_size: number
  storage_path: string
  entity_id: string
  tenant_id: string
  organization_id: string
}

type Evidence = {
  submissions: Array<EudrEvidenceSubmission & {
    completenessScore: number
    missingFields: ReturnType<typeof computeSubmissionCompleteness>['missingFields']
    attachmentIds: string[]
  }>
  productMappings: EudrProductMapping[]
  plots: EudrPlot[]
  documentVersions: Array<{ id: string; submissionId: string; createdAt: Date; size: number; version: string }>
  countries: string[]
  inconsistent: boolean
  missingHs: boolean
  evidenceDigest: string
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export async function linkedDocuments(em: EntityManager, submissions: EudrEvidenceSubmission[], scope: Scope) {
  const documents = submissions.length
    ? await em.getKysely<{ attachments: DocumentRow }>().selectFrom('attachments')
        .select(['id', 'record_id', 'created_at', 'file_size', 'storage_path'])
        .where('entity_id', '=', 'eudr:eudr_evidence_submission')
        .where('tenant_id', '=', scope.tenantId)
        .where('organization_id', '=', scope.organizationId)
        .where('record_id', 'in', submissions.map((submission) => submission.id))
        .orderBy('id')
        .$if(em.isInTransaction(), (query) => query.forShare())
        .execute()
    : []
  const grouped = new Map<string, typeof documents>()
  for (const document of documents) {
    const linked = grouped.get(document.record_id) ?? []
    linked.push(document)
    grouped.set(document.record_id, linked)
  }
  return grouped
}

export function matchesPlots(submission: EudrEvidenceSubmission, byPlot: Map<string, EudrPlot>) {
  return (submission.plotIds ?? []).every((plotId) => {
    const plot = byPlot.get(plotId)
    return plot && plot.isActive && plot.supplierEntityId === submission.supplierEntityId
      && plot.originCountry === submission.originCountry && validatedGeolocations(plot.geometry).length > 0
  })
}

export async function loadEvidence(em: EntityManager, statement: EudrDueDiligenceStatement, scope: Scope): Promise<Evidence> {
  const [evidence] = await loadEvidenceBatch(em, [statement], scope)
  return evidence
}

export async function loadEvidenceBatch(em: EntityManager, statements: EudrDueDiligenceStatement[], scope: Scope): Promise<Evidence[]> {
  const allSubmissions = await findWithDecryption(
    em,
    EudrEvidenceSubmission,
    {
      statementId: { $in: statements.map((statement) => statement.id) },
      deletedAt: null,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
    {},
    scope,
  )

  const productMappingIds = Array.from(
    new Set(
      allSubmissions
        .map((submission) => submission.productMappingId)
        .filter((productMappingId): productMappingId is string => typeof productMappingId === 'string' && productMappingId.length > 0),
    ),
  )
  const allMappings = productMappingIds.length
    ? await em.find(EudrProductMapping, {
        id: { $in: productMappingIds },
        deletedAt: null,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      } as FilterQuery<EudrProductMapping>)
    : []

  const plotIds = Array.from(
    new Set(
      allSubmissions
        .flatMap((submission) => (submission.plotIds ?? []))
        .filter((plotId) => plotId.length > 0),
    ),
  )
  const allPlots = plotIds.length
    ? await findWithDecryption(
        em,
        EudrPlot,
        {
          id: { $in: plotIds },
          isActive: true,
          deletedAt: null,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        },
        {},
        scope,
      )
    : []

  const bySubmission = await linkedDocuments(em, allSubmissions, scope)
  const byPlot = new Map(allPlots.map((plot) => [plot.id, plot]))
  const byMapping = new Map(allMappings.map((mapping) => [mapping.id, mapping]))
  return statements.map((statement) => {
    const { id } = statement
    const submissions = allSubmissions.filter((submission) => submission.statementId === id)
    const linkedPlots = new Set(submissions.flatMap((submission) => submission.plotIds ?? []))
    const linkedMappings = new Set(submissions.map((submission) => submission.productMappingId))
    const plots = allPlots.filter((plot) => linkedPlots.has(plot.id))
    const productMappings = allMappings.filter((mapping) => linkedMappings.has(mapping.id))
    let inconsistent = false
    let missingHs = false
    const items = submissions.map((submission) => {
      const linked = bySubmission.get(submission.id) ?? []
      const attachmentIds = linked.map((document) => document.id)
      const mapping = submission.productMappingId ? byMapping.get(submission.productMappingId) : null
      if (submission.productMappingId && (!mapping?.isInScope || mapping.commodity !== submission.commodity)) inconsistent = true
      if (!/^\d{4,10}$/.test(mapping?.hsCode?.replace(/[.\s]/g, '') ?? '')) missingHs = true
      const ids = submission.plotIds ?? []
      const valid = matchesPlots(submission, byPlot)
      if (!valid || (submission.geolocation && !validatedGeolocations(submission.geolocation).length)) inconsistent = true
      const { score, missingFields } = computeSubmissionCompleteness(submission, {
        activePlotCount: valid ? ids.length : 0,
        linkedAttachmentCount: linked.length,
      })
      return { ...submission, completenessScore: score, missingFields, attachmentIds }
    })
    const documentVersions = submissions.flatMap((submission) => bySubmission.get(submission.id) ?? [])
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(({ id, record_id, created_at, file_size, storage_path }) => ({
        id, submissionId: record_id, createdAt: created_at, size: file_size, version: digest([id, created_at, file_size, storage_path]),
      }))
    const countries = [...new Set([...items, ...plots].map((row) => row.originCountry?.trim().toUpperCase() ?? '').filter(Boolean))]
      .sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
    // Compare material evidence, independent of query ordering and projection refreshes.
    const sorted = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id))
    const evidenceDigest = digest([
      [id, statement.commodity, statement.activityType, statement.actorRole, statement.orderId,
        Number(statement.quantityKg), statement.supplementaryUnit, Number(statement.supplementaryQuantity),
        (statement.referencedStatements ?? []).map((entry) => [entry.referenceNumber, entry.verificationNumber])],
      sorted(items).map((s) => [s.id, s.supplierEntityId, s.supplierSnapshot, s.commodity, s.productMappingId, s.originCountry,
        s.geolocation, s.quantityKg, s.batchNumber, s.harvestFrom, s.harvestTo, s.producerName, s.plotIds, s.status]),
      sorted(plots).map((p) => [p.id, p.updatedAt, p.originCountry, p.supplierEntityId, p.geometry]),
      sorted(productMappings).map((m) => [m.id, m.updatedAt, m.productId, m.hsCode, m.commodity, m.isInScope]),
      documentVersions,
    ])
    return { submissions: items, productMappings, plots, documentVersions, countries, inconsistent, missingHs, evidenceDigest }
  })
}
