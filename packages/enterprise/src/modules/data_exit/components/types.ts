export type DataExitProfileUi = 'standard' | 'gdpr_return'

export type DataExitUnresolvedSourceUi = {
  kind: 'entity_projection' | 'strategy_projection' | 'external_object_source' | 'external_object'
  moduleId: string
  target: string
  reason: string
}

export type DataExitPlanSkipUi = {
  moduleId: string
  table: string
  entityId: string | null
  reason: string
  detail?: string
}

export type DataExitExternalSourceEstimateUi = {
  sourceId: string
  moduleId: string
  kind: string
  objects: number
  bytes: number
  status: 'ok' | 'failed'
}

export type DataExitGdprReturnSummaryUi = {
  profile: 'gdpr_return'
  coveredModules: number
  policyExemptionsCount: number
  unresolvedCount: number
  unresolvedSources: DataExitUnresolvedSourceUi[]
  omittedColumnsCount: number
  omittedNestedPathsCount: number
  externalObjectsOk: number
  externalObjectsFailed: number
}

export type DataExitTotals = { records: number; files: number; bytes: number; parts: number }

export type DataExitEstimateModule = {
  moduleId: string
  strategyId: string
  format: string
  records: number
  files: number
  bytes: number
  exact: boolean
  excludedTenantShared?: number
}

export type DataExitEstimate = {
  profile?: DataExitProfileUi
  modules: DataExitEstimateModule[]
  totals: { records: number; files: number; bytes: number }
  estimatedParts: number
  skippedTables?: number
  policyExemptions?: DataExitPlanSkipUi[]
  unresolvedSources?: DataExitUnresolvedSourceUi[]
  externalObjectSources?: DataExitExternalSourceEstimateUi[]
  incomplete?: boolean
}

export type DataExitSubjectSummary = {
  count: number
  maskedLabels: string[]
  identifierKinds: string[]
}

export type DataExitRunKindUi = 'scope' | 'subject' | 'subject_anonymize' | 'subject_delete'

export type DataExitErasureSummary = {
  subjectsCount: number
  deleted: number
  anonymized: number
  retained: number
  certificateSha256: string | null
}

export type DataExitRunRow = {
  id: string
  tenantId: string
  organizationId: string | null
  kind?: DataExitRunKindUi
  profile?: DataExitProfileUi
  mode: 'encrypted' | 'plain'
  includeFiles: boolean
  archiveEncrypted?: boolean
  partSizeBytes: number
  moduleIds: string[] | null
  status: string
  abandoned: boolean
  resumable: boolean
  cancelRequested: boolean
  scheduledFor: string | null
  startedAt: string | null
  finishedAt: string | null
  retentionExpiresAt: string | null
  requestedByUserId: string | null
  progressJobId: string | null
  totals: DataExitTotals
  estimate: DataExitEstimate | null
  gdprReturnSummary?: DataExitGdprReturnSummaryUi | null
  subjectSummary?: DataExitSubjectSummary | null
  erasurePolicy?: 'strict' | 'fallback_anonymize' | null
  reasonCode?: string | null
  ticketRef?: string | null
  approvalExpiresAt?: string | null
  approvedByUserId?: string | null
  approvedAt?: string | null
  rejectedByUserId?: string | null
  rejectedAt?: string | null
  reportExpiresAt?: string | null
  erasureSummary?: DataExitErasureSummary | null
  hasCertificate?: boolean
  certificateExpired?: boolean
  domainEffectsCommitted?: boolean
  attempt: number
  lastHeartbeatAt: string | null
  errorCode: string | null
  createdAt: string
  updatedAt: string
}

export type DataExitRunList = {
  items: DataExitRunRow[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  schedulerAvailable: boolean
}

export type NamedRef = { id: string; name: string }

export type DataExitOptions = {
  tenantId: string
  currentUserId?: string | null
  isSuperAdmin: boolean
  tenants: NamedRef[]
  organizations: NamedRef[]
  capabilities: {
    exportOrganization: boolean
    exportTenant: boolean
    exportPlain: boolean
    download: boolean
    subjectExport?: boolean
    subjectExportTenantWide?: boolean
    subjectAnonymize?: boolean
    subjectAnonymizeTenantWide?: boolean
    subjectDelete?: boolean
    subjectDeleteTenantWide?: boolean
    subjectErasureApprove?: boolean
  }
  requireTwoPersonErasureApproval?: boolean
  modules: string[]
  schedulerAvailable: boolean
  retention: { days: number; plainHours: number }
  partSize: { defaultBytes: number; minBytes: number; maxBytes: number }
}

export type DataExitRunItemRow = {
  id: string
  moduleId: string
  strategyId: string
  format: string
  status: string
  recordsDone: number
  recordsEstimated: number | null
  bytesDone: number
  filesDone: number
  restarted: boolean
  errorCode: string | null
  erasurePhase?: 'dependant' | 'root' | 'post_erase'
  deleted?: number
  anonymized?: number
  retainedCount?: number
  hasPending?: boolean
}

export type DataExitPartRow = {
  seq: number
  sizeBytes: number
  sha256: string
  entries: number
  oversize: boolean
  sealedAt: string
  available: boolean
}

export type SubjectErasureBlockerRow = {
  reason: string
  classId: string
  moduleId: string
  count: number
  retainedUntil?: string | null
  canFallbackAnonymize: boolean
  message?: string
  subject?: { kind: string; id: string }
}

export type SubjectErasureTableBreakdownRow = {
  table: string
  deleted?: number
  anonymized?: number
  retained?: number
  files?: number
}

export type SubjectErasureRetainedRow = {
  reason: string
  count: number
  retainedUntil?: string | null
  requiresSurvivingRoot?: boolean
  subject?: { kind: string; id: string }
}

export type SubjectErasurePreviewClassRow = {
  classId: string
  moduleId: string
  erasePhase: 'dependant' | 'root' | 'post_erase'
  tables: string[]
  supportedModes: Array<'anonymize' | 'hard_delete'>
  deleted: number
  anonymized: number
  retained: SubjectErasureRetainedRow[]
  filesToDelete: number
  blockers: SubjectErasureBlockerRow[]
  tableBreakdown: SubjectErasureTableBreakdownRow[]
  status: 'ready' | 'blocked' | 'zero_match' | 'unsupported'
}

export type SubjectErasurePreviewResponse = {
  previewId: string
  planHash: string
  planDigest: string
  expiresAt: string
  mode: 'anonymize' | 'hard_delete'
  hardDeletePolicy: 'strict' | 'fallback_anonymize'
  canApply: boolean
  classes: SubjectErasurePreviewClassRow[]
  totals: {
    deleted: number
    anonymized: number
    retained: number
    blockers: number
    filesToDelete: number
  }
  blockers: SubjectErasureBlockerRow[]
  notCovered: Array<{ moduleId: string; reason: string; tables?: string[] }>
  subjectKeys: string[]
  confirmationPhrase: string
}

export type ErasureReportClassRow = {
  classId: string
  moduleId: string
  erasePhase: 'dependant' | 'root' | 'post_erase'
  status: string
  deleted: number
  anonymized: number
  retained: SubjectErasureRetainedRow[]
  tableBreakdown: SubjectErasureTableBreakdownRow[]
}

export type DataExitErasureReportPayload = {
  schemaVersion: 1
  runId: string
  mode: 'anonymize' | 'hard_delete'
  policy: 'strict' | 'fallback_anonymize'
  via: 'ui' | 'api' | 'cli'
  reasonCode: string | null
  ticketRef: string | null
  tenantId: string
  organizationId: string | null
  requestedByUserId: string | null
  approvedByUserId: string | null
  startedAt: string
  finishedAt: string
  subjects: Array<{ kind: string; id: string }>
  identifierKinds: string[]
  classes: ErasureReportClassRow[]
  notCovered: Array<{ moduleId: string; reason: string; tables?: string[] }>
  knownLimits: string[]
  backupRestoreNotice: string
  certificateSha256: string
}

export type InterimErasureSummaryPayload = {
  runId: string
  mode: 'anonymize' | 'hard_delete'
  policy: 'strict' | 'fallback_anonymize'
  status: string
  startedAt: string
  reportExpiresAt: string | null
  domainEffectsCommitted: boolean
  subjectsCount: number
  classes: ErasureReportClassRow[]
  totals: {
    deleted: number
    anonymized: number
    retained: number
    files: number
    incompleteClasses: number
  }
  notCovered: Array<{ moduleId: string; reason: string; tables?: string[] }>
  knownLimits: string[]
  backupRestoreNotice: string
}

export type DataExitRunDetail = {
  run: DataExitRunRow
  items: DataExitRunItemRow[]
  parts: DataExitPartRow[]
  failedFiles: number
  erasureReport?: DataExitErasureReportPayload | null
  interimErasureSummary?: InterimErasureSummaryPayload | null
}

export type SubjectIdentifierKindItem = {
  kind: string
  label: string
  normalize: string
  subjectKind?: string
  modules: string[]
}

export type ResolvedSubjectCandidate = {
  kind: string
  id: string
  maskedLabel: string
  matchedBy: Array<{ kind: string; moduleId: string }>
  defaultSelected: boolean
}

export type SubjectResolveResponse = {
  subjects: ResolvedSubjectCandidate[]
  unmatchedKinds: string[]
  scanIncomplete: boolean
  lookupFailures?: Array<{ classId: string; moduleId: string }>
}

export type SubjectEstimateClassRow = {
  classId: string
  moduleId: string
  sections: Array<{ key: string; records: number }>
  records: number
  files: number
  bytes: number | null
  method: 'count' | 'full_read'
  capped: boolean
  status: 'ok' | 'failed'
}

export type SubjectEstimateResponse = {
  classes: SubjectEstimateClassRow[]
  totals: { records: number; files: number; bytes: number }
  notCovered: Array<{ moduleId: string; reason: string; tables?: string[] }>
}
