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
  modules: DataExitEstimateModule[]
  totals: { records: number; files: number; bytes: number }
  estimatedParts: number
  skippedTables?: number
}

export type DataExitSubjectSummary = {
  count: number
  maskedLabels: string[]
  identifierKinds: string[]
}

export type DataExitRunRow = {
  id: string
  tenantId: string
  organizationId: string | null
  kind?: 'scope' | 'subject'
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
  subjectSummary?: DataExitSubjectSummary | null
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
  }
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

export type DataExitRunDetail = {
  run: DataExitRunRow
  items: DataExitRunItemRow[]
  parts: DataExitPartRow[]
  failedFiles: number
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
  notCovered: Array<{ moduleId: string; reason: string }>
}
