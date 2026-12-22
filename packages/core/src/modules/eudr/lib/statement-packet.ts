import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EudrDueDiligenceStatement, EudrRiskAssessment, EudrMitigationAction, type EudrEvidenceSubmission, type EudrPlot, type EudrProductMapping } from '../data/entities'
import { EUDR_RISK_CRITERIA_KEYS } from './reference-data'
import { loadEvidenceBatch } from './evidence'
import { evaluateSubmissionGate, EUDR_AMEND_WINDOW_MS } from './statement-lifecycle'
import { hasMissingSpecies } from './species'

function toIsoString(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'string' || value.length === 0) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString()
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function asNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function addMilliseconds(value: Date | null | undefined, milliseconds: number): string | null {
  if (!value) return null
  const time = value.getTime()
  if (Number.isNaN(time)) return null
  return new Date(time + milliseconds).toISOString()
}

function statementPayload(statement: EudrDueDiligenceStatement) {
  return {
    id: statement.id,
    title: statement.title,
    commodity: statement.commodity,
    referenceNumber: statement.referenceNumber ?? null,
    verificationNumber: statement.verificationNumber ?? null,
    status: statement.status,
    activityType: statement.activityType ?? null,
    actorRole: statement.actorRole ?? null,
    referencedStatements: statement.referencedStatements ?? [],
    quantityKg: statement.quantityKg ?? null,
    supplementaryUnit: statement.supplementaryUnit ?? null,
    supplementaryQuantity: statement.supplementaryQuantity ?? null,
    orderId: statement.orderId ?? null,
    submittedAt: toIsoString(statement.submittedAt),
    referenceIssuedAt: toIsoString(statement.referenceIssuedAt),
    orderSnapshot: statement.orderSnapshot ?? null,
    notes: statement.notes ?? null,
    createdAt: toIsoString(statement.createdAt),
    updatedAt: toIsoString(statement.updatedAt),
  }
}

function submissionPayload(submission: EudrEvidenceSubmission) {
  return {
    id: submission.id,
    supplierEntityId: submission.supplierEntityId,
    supplierSnapshot: submission.supplierSnapshot ?? null,
    commodity: submission.commodity,
    productMappingId: submission.productMappingId ?? null,
    statementId: submission.statementId ?? null,
    originCountry: submission.originCountry ?? null,
    geolocation: submission.geolocation ?? null,
    quantityKg: submission.quantityKg ?? null,
    batchNumber: submission.batchNumber ?? null,
    harvestFrom: toIsoString(submission.harvestFrom),
    harvestTo: toIsoString(submission.harvestTo),
    producerName: submission.producerName ?? null,
    attachmentIds: stringArray(submission.attachmentIds),
    plotIds: stringArray(submission.plotIds),
    status: submission.status,
    completenessScore: asNumber(submission.completenessScore),
    missingFields: stringArray(submission.missingFields),
    notes: submission.notes ?? null,
    createdAt: toIsoString(submission.createdAt),
    updatedAt: toIsoString(submission.updatedAt),
  }
}

function productMappingPayload(mapping: EudrProductMapping) {
  return {
    id: mapping.id,
    productId: mapping.productId,
    productSnapshot: mapping.productSnapshot ?? null,
    commodity: mapping.commodity,
    hsCode: mapping.hsCode ?? null,
    speciesScientificName: mapping.speciesScientificName ?? null,
    speciesCommonName: mapping.speciesCommonName ?? null,
    isInScope: mapping.isInScope,
    notes: mapping.notes ?? null,
    createdAt: toIsoString(mapping.createdAt),
    updatedAt: toIsoString(mapping.updatedAt),
  }
}

function riskAssessmentPayload(assessment: EudrRiskAssessment | null) {
  if (!assessment) return null
  return {
    id: assessment.id,
    statementId: assessment.statementId,
    countryRisks: assessment.countryRisks,
    overallTier: assessment.overallTier,
    criteria: assessment.criteria,
    evidenceDigest: assessment.evidenceDigest ?? null,
    conclusion: assessment.conclusion,
    isSimplified: assessment.isSimplified,
    assessedAt: toIsoString(assessment.assessedAt),
    assessedByName: assessment.assessedByName ?? null,
    reviewDueAt: toIsoString(assessment.reviewDueAt),
    notes: assessment.notes ?? null,
    createdAt: toIsoString(assessment.createdAt),
    updatedAt: toIsoString(assessment.updatedAt),
  }
}

function mitigationActionPayload(action: EudrMitigationAction) {
  return {
    id: action.id,
    riskAssessmentId: action.riskAssessmentId,
    actionType: action.actionType,
    title: action.title,
    description: action.description ?? null,
    status: action.status,
    dueDate: toIsoString(action.dueDate),
    completedAt: toIsoString(action.completedAt),
    notes: action.notes ?? null,
    createdAt: toIsoString(action.createdAt),
    updatedAt: toIsoString(action.updatedAt),
  }
}

function plotPayload(plot: EudrPlot) {
  return {
    id: plot.id,
    supplierEntityId: plot.supplierEntityId,
    supplierSnapshot: plot.supplierSnapshot ?? null,
    name: plot.name,
    externalId: plot.externalId ?? null,
    description: plot.description ?? null,
    originCountry: plot.originCountry,
    plotType: plot.plotType,
    geometry: plot.geometry ?? null,
    areaHa: plot.areaHa ?? null,
    validationWarnings: stringArray(plot.validationWarnings),
    producerName: plot.producerName ?? null,
    isActive: plot.isActive,
    createdAt: toIsoString(plot.createdAt),
    updatedAt: toIsoString(plot.updatedAt),
  }
}

function lifecyclePayload(statement: EudrDueDiligenceStatement) {
  return {
    activityType: statement.activityType ?? null,
    actorRole: statement.actorRole ?? null,
    submittedAt: toIsoString(statement.submittedAt),
    referenceIssuedAt: toIsoString(statement.referenceIssuedAt),
    amendWindowEndsAt: addMilliseconds(statement.referenceIssuedAt, EUDR_AMEND_WINDOW_MS),
    retainUntil: null,
  }
}

type Scope = { tenantId: string; organizationId: string }

export async function buildLivePacket(em: EntityManager, statement: EudrDueDiligenceStatement) {
  const { tenantId, organizationId } = statement
  const [packet] = await buildLivePackets(em, [statement], { tenantId, organizationId })
  return packet
}

async function buildLivePackets(em: EntityManager, statements: EudrDueDiligenceStatement[], scope: Scope) {
  if (!statements.length) return []
  const evidence = await loadEvidenceBatch(em, statements, scope)
  const riskAssessments = await findWithDecryption(
    em,
    EudrRiskAssessment,
    { ...scope, statementId: { $in: statements.map((statement) => statement.id) }, deletedAt: null },
    {
      orderBy: { assessedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
      ...(statements.length === 1 ? { limit: 1 } : {}),
    },
    scope,
  )
  const latest = new Map<string, EudrRiskAssessment>()
  for (const assessment of riskAssessments) {
    if (!latest.has(assessment.statementId)) latest.set(assessment.statementId, assessment)
  }
  const actions = latest.size
    ? await findWithDecryption(
        em,
        EudrMitigationAction,
        { ...scope, riskAssessmentId: { $in: [...latest.values()].map((assessment) => assessment.id) }, deletedAt: null },
        { orderBy: { createdAt: 'ASC' } },
        scope,
      )
    : []
  return statements.map((statement, index) => {
    const assessment = latest.get(statement.id) ?? null
    return assemblePacket(statement, evidence[index], assessment,
      actions.filter((action) => action.riskAssessmentId === assessment?.id))
  })
}

function assemblePacket(
  statement: EudrDueDiligenceStatement,
  evidence: Awaited<ReturnType<typeof loadEvidenceBatch>>[number],
  assessment: EudrRiskAssessment | null,
  mitigationActions: EudrMitigationAction[],
) {
  const gate = evaluateSubmissionGate({
    actorRole: statement.actorRole ?? null,
    activityType: statement.activityType,
    quantityKg: statement.quantityKg,
    referencedStatementsCount: statement.referencedStatements?.length ?? 0,
    submissions: evidence.submissions.map((s) => ({ ...s, originCountry: s.originCountry ?? null })),
    missingHs: evidence.missingHs,
    inconsistent: evidence.inconsistent || evidence.submissions.some((s) => s.commodity !== statement.commodity),
    latestAssessment: assessment && {
      conclusion: assessment.conclusion,
      documented: EUDR_RISK_CRITERIA_KEYS.every((key) => Boolean(assessment.criteria?.[key]?.answer)),
      current: assessment.evidenceDigest === evidence.evidenceDigest,
      countryRisks: assessment.countryRisks,
      reviewDueAt: assessment.reviewDueAt ?? null,
      hasConcernAnswers: Object.values(assessment.criteria ?? {}).some((item) => item.answer === 'concern'),
      hasCompletedMitigation: mitigationActions.some((action) => action.status === 'completed'),
      unresolved: mitigationActions.some((action) => action.status !== 'completed'),
    },
  })
  const data = { ...evidence, latestRiskAssessment: assessment, mitigationActions, statement }
  const submissionItems = data.submissions.map(submissionPayload)
  const gaps = submissionItems
    .filter((submission) => submission.status !== 'verified' || submission.completenessScore !== 100)
    .map((submission) => ({
      submissionId: submission.id,
      status: submission.status,
      completenessScore: submission.completenessScore,
      missingFields: submission.missingFields,
    }))
  const verifiedCount = submissionItems.filter((submission) => submission.status === 'verified').length
  const completeCount = submissionItems.filter((submission) => submission.completenessScore === 100).length

  return {
    packetVersion: 2,
    source: 'live',
    documentVersions: evidence.documentVersions,
    generatedAt: new Date().toISOString(),
    statement: statementPayload(data.statement),
    submissions: submissionItems,
    productMappings: data.productMappings.map(productMappingPayload),
    readiness: {
      ready: gate.allowed,
      evidenceComplete: submissionItems.length > 0 && gaps.length === 0,
      reasons: gate.reasons.map((reason) => 'eudr.gate.' + reason),
      submissionCount: submissionItems.length,
      verifiedCount,
      completeCount,
      gaps,
      warnings: data.productMappings.some((mapping) => hasMissingSpecies(mapping))
        ? ['eudr.warnings.speciesMissing']
        : [],
    },
    riskAssessment: riskAssessmentPayload(data.latestRiskAssessment),
    mitigationActions: data.mitigationActions.map(mitigationActionPayload),
    plots: data.plots.map(plotPayload),
    lifecycle: lifecyclePayload(data.statement),
    referencedStatements: data.statement.referencedStatements ?? [],
  }
}

type Packet = Awaited<ReturnType<typeof buildLivePacket>>
type History = { current: Packet | null; recalls: Array<{ packet: Packet; recalledAt: string }> }

function history(statement: EudrDueDiligenceStatement): History {
  return statement.filedPacket ? JSON.parse(statement.filedPacket) : { current: null, recalls: [] }
}

export function recallPacket(statement: EudrDueDiligenceStatement) {
  const versions = history(statement)
  if (versions.current) versions.recalls.push({ packet: versions.current, recalledAt: new Date().toISOString() })
  statement.filedPacket = JSON.stringify({ ...versions, current: null })
  statement.filedRisk = null
  statement.submittedAt = null
}

export function freezePacket(statement: EudrDueDiligenceStatement, packet: Packet) {
  const current = { ...packet, source: statement.submittedAt ? 'filed' : 'archived',
    statement: statementPayload(statement), lifecycle: lifecyclePayload(statement) }
  const assessment = packet.riskAssessment
  statement.filedPacket = JSON.stringify({ ...history(statement), current })
  statement.filedDocumentIds = [...new Set([
    ...(statement.filedDocumentIds ?? []), ...packet.documentVersions.map((document) => document.id),
  ])]
  statement.filedRisk = {
    originCountries: packet.submissions.map((s) => s.originCountry).filter(Boolean),
    countryRisks: assessment?.countryRisks ?? [],
    conclusion: assessment?.conclusion ?? null,
    overallTier: assessment?.overallTier ?? null,
    isSimplified: assessment?.isSimplified ?? false,
    mitigationActions: packet.mitigationActions.map(({ status, actionType }) => ({ status, actionType })),
  }
}

export async function readPacket(em: EntityManager, statement: EudrDueDiligenceStatement): Promise<Packet> {
  const { tenantId, organizationId } = statement
  const [packet] = await readPackets(em, [statement], { tenantId, organizationId })
  return packet
}

export async function readPackets(
  em: EntityManager,
  statements: EudrDueDiligenceStatement[],
  scope: Scope,
): Promise<Packet[]> {
  const stored = statements.map((statement) => statement.status === 'draft' ? null : history(statement).current)
  const liveStatements = statements.filter((_, index) => !stored[index])
  const live = await buildLivePackets(em, liveStatements, scope)
  const byId = new Map(live.map((packet) => [packet.statement.id, packet]))
  return statements.map((statement, index) => {
    const packet = stored[index]
    if (packet) {
      const { status, referenceNumber, verificationNumber, referenceIssuedAt } = statementPayload(statement)
      return { ...packet, statement: { ...packet.statement, status, referenceNumber, verificationNumber, referenceIssuedAt },
        lifecycle: lifecyclePayload(statement) }
    }
    const current = byId.get(statement.id)!
    if (statement.status === 'draft') return current
    // Existing filings have no trustworthy historical snapshot. Never represent
    // today's live evidence as their original contents.
    return { ...current, source: 'legacy_reconstruction', readiness: {
      ...current.readiness, ready: false, reasons: ['eudr.gate.manualReview', ...current.readiness.reasons],
    } }
  })
}
