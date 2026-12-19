"use client"

import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import {
  buildHeaderPositionsMap,
  findDuplicateHeaderLabels,
  normalizeCsvHeaderLabel,
  resolveSyncExcelMapping,
  type SyncExcelFieldMapping,
} from '../../../lib/source-mapping'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useCustomFieldDefs } from '@open-mercato/ui/backend/utils/customFieldDefs'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { StatusBadge, type StatusMap } from '@open-mercato/ui/primitives/status-badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { AlertTriangle, CheckCircle2, Play, RefreshCw, Upload, XCircle } from 'lucide-react'
import {
  buildPeopleSuggestedMapping,
  buildPeopleTargetOptions,
  buildSuggestedMappingSignature,
  findMappingTargetOption,
  SYNC_EXCEL_PEOPLE_CUSTOM_FIELD_ENTITY_IDS,
  type MappingTargetOption,
  type SuggestedMapping,
} from './target-options'

type SyncExcelIntegrationContext = {
  formId?: string
  integrationDetailWidgetSpotId?: string
  integrationId?: string
  activeTab?: string
  state?: {
    isEnabled?: boolean
  } | null
  refreshDetail?: () => Promise<void>
  refreshLogs?: () => Promise<void>
  refreshHealthSnapshot?: () => Promise<void>
}

type SyncExcelIntegrationData = {
  state?: {
    isEnabled?: boolean
  } | null
}

type PreviewRow = Record<string, string | null>

type UploadResponse = {
  uploadId: string
  filename: string
  mimeType: string
  fileSize: number
  entityType: 'customers.person'
  headers: string[]
  sampleRows: PreviewRow[]
  sampleRowValues?: Array<Array<string | null>>
  totalRows: number
  suggestedMapping: SuggestedMapping
}

type ImportResponse = {
  runId: string
  progressJobId: string | null
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
}

type SyncRunDetail = {
  id: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused'
  createdCount: number
  updatedCount: number
  skippedCount: number
  failedCount: number
  lastError: string | null
  progressJobId: string | null
  progressJob: {
    id: string
    status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
    progressPercent: number
    processedCount: number
    totalCount: number | null
    etaSeconds: number | null
  } | null
}

type MappingRowState = {
  sourceColumn: string
  columnIndex?: number
  targetField: string
}

type MappingDiagnostics = {
  duplicateTargets: string[]
  hasNameTarget: boolean
  hasIdentityTarget: boolean
  mappedCount: number
  unmappedCount: number
}

type PersistedSessionSnapshot = {
  uploadId: string
  filename: string
  preview: UploadResponse | null
  mappingRows: MappingRowState[]
  ambiguousMappingColumns?: string[]
  matchStrategy: SuggestedMapping['matchStrategy']
  runId: string | null
  progressJobId: string | null
}

const ENTITY_TYPE = 'customers.person' as const
const SESSION_STORAGE_PREFIX = 'om:sync_excel:session'
const RUN_POLL_INTERVAL_MS = 4_000

const SELECT_CLASS_NAME = 'flex h-9 w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50'

function buildMappingRows(headers: string[], suggestedMapping: SuggestedMapping): MappingRowState[] {
  const normalizedHeaders = headers.map((header, index) => normalizeCsvHeaderLabel(header, index))
  const resolved = resolveSyncExcelMapping(normalizedHeaders, suggestedMapping)
  const mappedFieldsByIndex = new Map<number, string>()
  if (resolved.ok) {
    for (const entry of resolved.fields) {
      if (entry.columnIndex !== null && entry.field.mappingKind !== 'ignore') {
        mappedFieldsByIndex.set(entry.columnIndex, entry.field.localField)
      }
    }
  } else {
    for (const field of suggestedMapping.fields) {
      if (
        typeof field.externalColumnIndex === 'number'
        && Number.isInteger(field.externalColumnIndex)
        && field.externalColumnIndex >= 0
        && field.externalColumnIndex < normalizedHeaders.length
        && field.mappingKind !== 'ignore'
      ) {
        mappedFieldsByIndex.set(field.externalColumnIndex, field.localField)
      }
    }
  }
  return normalizedHeaders.map((header, columnIndex) => ({
    sourceColumn: header,
    columnIndex,
    targetField: mappedFieldsByIndex.get(columnIndex) ?? '',
  }))
}

function resolvePersistedMappingRows(
  headers: string[],
  persistedRows: MappingRowState[],
  persistedAmbiguousColumns?: string[],
): { rows: MappingRowState[]; ambiguousColumns: string[] } {
  const normalizedHeaders = headers.map((header, index) => normalizeCsvHeaderLabel(header, index))
  const positionsByHeader = buildHeaderPositionsMap(normalizedHeaders)
  const ambiguousColumns = new Set<string>(
    (persistedAmbiguousColumns ?? []).map((entry) => entry.trim()).filter((entry) => entry.length > 0),
  )
  const targetByIndex = new Map<number, string>()
  const explicitClaimCount = new Map<number, number>()
  const legacyByLabel = new Map<string, MappingRowState[]>()

  const indexedRows = persistedRows.filter((row) => typeof row.columnIndex === 'number')
  for (const row of indexedRows) {
    const idx = row.columnIndex!
    if (!Number.isInteger(idx) || idx < 0 || idx >= normalizedHeaders.length) {
      const label = row.sourceColumn.trim() || `Column ${idx + 1}`
      ambiguousColumns.add(label)
      continue
    }
    const expected = normalizeCsvHeaderLabel(row.sourceColumn, idx)
    if (normalizedHeaders[idx] !== expected) {
      ambiguousColumns.add(expected)
      continue
    }
    explicitClaimCount.set(idx, (explicitClaimCount.get(idx) ?? 0) + 1)
  }

  for (const row of indexedRows) {
    const idx = row.columnIndex!
    if (!Number.isInteger(idx) || idx < 0 || idx >= normalizedHeaders.length) continue
    const expected = normalizeCsvHeaderLabel(row.sourceColumn, idx)
    if (normalizedHeaders[idx] !== expected) continue
    if ((explicitClaimCount.get(idx) ?? 0) > 1) {
      ambiguousColumns.add(normalizedHeaders[idx])
      continue
    }
    targetByIndex.set(idx, row.targetField)
  }

  // Legacy name-based entries without column indices: resolve unique unclaimed matches and flag ambiguous ones.
  for (const row of persistedRows) {
    if (typeof row.columnIndex === 'number') continue
    const label = row.sourceColumn.trim()
    const bucket = legacyByLabel.get(label)
    if (bucket) bucket.push(row)
    else legacyByLabel.set(label, [row])
  }

  for (const [label, rows] of legacyByLabel.entries()) {
    const hasMappedTarget = rows.some((row) => row.targetField.trim().length > 0)
    if (label.length === 0) {
      if (hasMappedTarget) {
        const blankLabels = normalizedHeaders.filter((header, index) => header === `Column ${index + 1}`)
        if (blankLabels.length > 0) {
          for (const blankLabel of blankLabels) ambiguousColumns.add(blankLabel)
        } else {
          ambiguousColumns.add('(blank)')
        }
      }
      continue
    }
    const matches = positionsByHeader.get(label) ?? []
    if (matches.length > 1) {
      if (hasMappedTarget) ambiguousColumns.add(label)
      continue
    }
    if (matches.length === 1) {
      const idx = matches[0]
      if (rows.length > 1 || (explicitClaimCount.get(idx) ?? 0) > 0) {
        if (hasMappedTarget || targetByIndex.has(idx)) {
          targetByIndex.delete(idx)
          ambiguousColumns.add(label)
        }
        continue
      }
      targetByIndex.set(idx, rows[0].targetField)
    }
  }

  return {
    rows: normalizedHeaders.map((header, columnIndex) => ({
      sourceColumn: header,
      columnIndex,
      targetField: targetByIndex.get(columnIndex) ?? '',
    })),
    ambiguousColumns: Array.from(ambiguousColumns),
  }
}

function buildFieldMapping(
  sourceColumn: string,
  columnIndex: number,
  targetField: string,
  targetOptions: MappingTargetOption[],
): SyncExcelFieldMapping {
  const matchedOption = findMappingTargetOption(targetOptions, targetField)
  const mappingKind = matchedOption?.mappingKind ?? (targetField.startsWith('cf:') ? 'custom_field' : 'core')
  const dedupeRole = matchedOption?.dedupeRole

  return {
    externalField: sourceColumn,
    externalColumnIndex: columnIndex,
    localField: targetField,
    mappingKind,
    ...(dedupeRole ? { dedupeRole } : {}),
  }
}

function inferMatchStrategy(rows: MappingRowState[]): SuggestedMapping['matchStrategy'] {
  if (rows.some((row) => row.targetField === 'person.externalId')) return 'externalId'
  if (rows.some((row) => row.targetField === 'person.primaryEmail')) return 'email'
  return 'custom'
}

function buildMapping(
  rows: MappingRowState[],
  matchStrategy: SuggestedMapping['matchStrategy'],
  targetOptions: MappingTargetOption[],
): SuggestedMapping {
  const mappedRows = rows
    .map((row, index) => ({ ...row, columnIndex: row.columnIndex ?? index }))
    .filter((row) => row.targetField.trim().length > 0)
  const fields = mappedRows.map((row) => buildFieldMapping(row.sourceColumn, row.columnIndex, row.targetField, targetOptions))
  const resolvedMatchStrategy = matchStrategy === 'custom' ? inferMatchStrategy(rows) : matchStrategy
  const matchField = resolvedMatchStrategy === 'externalId'
    ? 'person.externalId'
    : resolvedMatchStrategy === 'email'
      ? 'person.primaryEmail'
      : undefined
  const unmappedEntries = rows
    .map((row, index) => ({ sourceColumn: row.sourceColumn, columnIndex: row.columnIndex ?? index, targetField: row.targetField }))
    .filter((row) => row.targetField.trim().length === 0)

  return {
    entityType: ENTITY_TYPE,
    matchStrategy: resolvedMatchStrategy,
    ...(matchField ? { matchField } : {}),
    fields,
    unmappedColumns: unmappedEntries.map((row) => row.sourceColumn),
    unmappedColumnIndices: unmappedEntries.map((row) => row.columnIndex),
  }
}

function buildDiagnostics(rows: MappingRowState[]): MappingDiagnostics {
  const duplicateTargets = Array.from(
    rows
      .filter((row) => row.targetField.trim().length > 0)
      .reduce((accumulator, row) => {
        const nextCount = (accumulator.get(row.targetField) ?? 0) + 1
        accumulator.set(row.targetField, nextCount)
        return accumulator
      }, new Map<string, number>())
      .entries(),
  )
    .filter(([, count]) => count > 1)
    .map(([target]) => target)

  const hasNameTarget = rows.some((row) => row.targetField === 'person.lastName' || row.targetField === 'person.displayName')
  const hasIdentityTarget = rows.some((row) => row.targetField === 'person.externalId' || row.targetField === 'person.primaryEmail')
  const mappedCount = rows.filter((row) => row.targetField.trim().length > 0).length

  return {
    duplicateTargets,
    hasNameTarget,
    hasIdentityTarget,
    mappedCount,
    unmappedCount: rows.length - mappedCount,
  }
}

function formatTargetLabel(
  targetField: string,
  t: ReturnType<typeof useT>,
  targetOptions: MappingTargetOption[],
): string {
  const option = findMappingTargetOption(targetOptions, targetField)
  if (!option) return targetField
  return option.labelKey ? t(option.labelKey, option.fallback) : option.fallback
}

function getMatchStrategyLabel(
  matchStrategy: SuggestedMapping['matchStrategy'],
  t: ReturnType<typeof useT>,
): string {
  if (matchStrategy === 'externalId') {
    return t('sync_excel.widget.matchStrategy.externalId', 'Source record ID (Recommended)')
  }
  if (matchStrategy === 'email') {
    return t('sync_excel.widget.matchStrategy.email', 'Email address')
  }
  return t('sync_excel.widget.matchStrategy.custom', 'Custom matching')
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function readApiErrorMessage(result: Record<string, unknown> | null | undefined, fallback: string): string {
  const value = result?.error
  if (typeof value === 'string' && value.trim().length > 0) return value
  return fallback
}

function normalizeStatus(status: SyncRunDetail['status'] | ImportResponse['status'] | null | undefined): 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'idle' {
  if (status === 'pending' || status === 'running' || status === 'completed' || status === 'failed' || status === 'cancelled') {
    return status
  }
  return 'idle'
}

function getSessionStorageKey(integrationId: string | undefined): string {
  return `${SESSION_STORAGE_PREFIX}:${integrationId ?? 'sync_excel'}`
}

function readPersistedSessionSnapshot(integrationId: string | undefined): PersistedSessionSnapshot | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.sessionStorage.getItem(getSessionStorageKey(integrationId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PersistedSessionSnapshot> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.uploadId !== 'string' || parsed.uploadId.trim().length === 0) return null
    if (typeof parsed.filename !== 'string') return null
    if (!Array.isArray(parsed.mappingRows)) return null
    if (parsed.matchStrategy !== 'externalId' && parsed.matchStrategy !== 'email' && parsed.matchStrategy !== 'custom') {
      return null
    }
    const preview = (
      parsed.preview
      && typeof parsed.preview === 'object'
      && typeof parsed.preview.uploadId === 'string'
      && parsed.preview.uploadId.trim().length > 0
      && typeof parsed.preview.filename === 'string'
      && Array.isArray(parsed.preview.headers)
      && Array.isArray(parsed.preview.sampleRows)
      && typeof parsed.preview.totalRows === 'number'
      && typeof parsed.preview.fileSize === 'number'
      && parsed.preview.entityType === ENTITY_TYPE
      && parsed.preview.suggestedMapping
    )
      ? parsed.preview as UploadResponse
      : null

    const rawAmbiguous = Array.isArray(parsed.ambiguousMappingColumns)
      ? parsed.ambiguousMappingColumns.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      : []
    const invalidIndexLabels: string[] = []
    const mappingRows: MappingRowState[] = []
    for (const row of parsed.mappingRows) {
      if (!row || typeof row.sourceColumn !== 'string' || typeof row.targetField !== 'string') continue
      if ('columnIndex' in row && row.columnIndex !== undefined && typeof row.columnIndex !== 'number') {
        const label = row.sourceColumn.trim() || '(blank)'
        invalidIndexLabels.push(label)
        continue
      }
      mappingRows.push({
        sourceColumn: row.sourceColumn,
        ...(typeof row.columnIndex === 'number' ? { columnIndex: row.columnIndex } : {}),
        targetField: row.targetField,
      })
    }
    const mergedAmbiguous = Array.from(new Set([...rawAmbiguous, ...invalidIndexLabels]))

    return {
      uploadId: parsed.uploadId,
      filename: parsed.filename,
      preview,
      mappingRows,
      ambiguousMappingColumns: mergedAmbiguous.length > 0 ? mergedAmbiguous : undefined,
      matchStrategy: parsed.matchStrategy,
      runId: typeof parsed.runId === 'string' && parsed.runId.trim().length > 0 ? parsed.runId : null,
      progressJobId: typeof parsed.progressJobId === 'string' && parsed.progressJobId.trim().length > 0 ? parsed.progressJobId : null,
    }
  } catch {
    return null
  }
}

function writePersistedSessionSnapshot(
  integrationId: string | undefined,
  snapshot: PersistedSessionSnapshot | null,
): void {
  if (typeof window === 'undefined') return
  try {
    const key = getSessionStorageKey(integrationId)
    if (!snapshot) {
      window.sessionStorage.removeItem(key)
      return
    }
    window.sessionStorage.setItem(key, JSON.stringify(snapshot))
  } catch {
    // sessionStorage can be unavailable in private/locked-down browser contexts; persistence is best-effort.
  }
}

export default function SyncExcelUploadConfigWidget({
  context,
  data,
}: InjectionWidgetComponentProps<SyncExcelIntegrationContext, SyncExcelIntegrationData>) {
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const t = useT()
  const { data: customFieldDefs = [] } = useCustomFieldDefs([...SYNC_EXCEL_PEOPLE_CUSTOM_FIELD_ENTITY_IDS])
  const [selectedFile, setSelectedFile] = React.useState<File | null>(null)
  const [preview, setPreview] = React.useState<UploadResponse | null>(null)
  const [mappingRows, setMappingRows] = React.useState<MappingRowState[]>([])
  const [ambiguousMappingColumns, setAmbiguousMappingColumns] = React.useState<string[]>([])
  const [matchStrategy, setMatchStrategy] = React.useState<SuggestedMapping['matchStrategy']>('custom')
  const [isMappingDirty, setIsMappingDirty] = React.useState(false)
  const [runDetail, setRunDetail] = React.useState<SyncRunDetail | null>(null)
  const [runId, setRunId] = React.useState<string | null>(null)
  const [progressJobId, setProgressJobId] = React.useState<string | null>(null)
  const [isUploading, setIsUploading] = React.useState(false)
  const [isRefreshingPreview, setIsRefreshingPreview] = React.useState(false)
  const [isStartingImport, setIsStartingImport] = React.useState(false)
  const [isCancelling, setIsCancelling] = React.useState(false)
  const [isRestoringSession, setIsRestoringSession] = React.useState(true)
  const mutationContextId = `${context.formId ?? 'sync-excel'}:sync-excel-import`
  const lastAppliedSuggestionSignatureRef = React.useRef<string | null>(null)
  const restoringSnapshotRef = React.useRef<PersistedSessionSnapshot | null>(null)
  const completedRestoreUploadIdRef = React.useRef<string | null>(null)
  const userEditRevisionRef = React.useRef(0)
  const sessionEpochRef = React.useRef(0)
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: mutationContextId,
    spotId: context.integrationDetailWidgetSpotId,
  })

  const targetOptions = React.useMemo(
    () => buildPeopleTargetOptions(customFieldDefs),
    [customFieldDefs],
  )
  const previewSuggestion = React.useMemo(
    () => preview ? buildPeopleSuggestedMapping(preview.headers, preview.suggestedMapping, customFieldDefs) : null,
    [customFieldDefs, preview],
  )
  const resolvedIntegrationEnabled = data?.state?.isEnabled ?? context.state?.isEnabled ?? true
  const diagnostics = React.useMemo(() => buildDiagnostics(mappingRows), [mappingRows])
  const duplicateHeaderLabels = React.useMemo(
    () => findDuplicateHeaderLabels(mappingRows.map((row, index) => normalizeCsvHeaderLabel(row.sourceColumn, row.columnIndex ?? index))),
    [mappingRows],
  )
  const canStartImport = Boolean(preview)
    && ambiguousMappingColumns.length === 0
    && diagnostics.duplicateTargets.length === 0
    && diagnostics.hasNameTarget
    && diagnostics.hasIdentityTarget
    && mappingRows.some((row) => row.targetField.trim().length > 0)
  const importStatus = normalizeStatus(runDetail?.status ?? (runId ? 'pending' : null))
  const progressValue = runDetail?.progressJob?.progressPercent ?? 0
  const isRunActive = importStatus === 'pending' || importStatus === 'running'
  const searchParamsKey = searchParams?.toString() ?? ''
  const uploadIdFromUrl = searchParams?.get('uploadId') ?? null
  const runIdFromUrl = searchParams?.get('runId') ?? null
  const shouldHideInteractiveContent = isRestoringSession && Boolean(uploadIdFromUrl)
  const hasExistingRunForCurrentUpload = Boolean(preview?.uploadId && runId)
  const hasSafeDedupeStrategy = matchStrategy === 'externalId' || matchStrategy === 'email'

  const replaceQueryParams = React.useCallback((updates: Record<string, string | null | undefined>) => {
    const params = new URLSearchParams(searchParamsKey)
    for (const [key, value] of Object.entries(updates)) {
      if (typeof value === 'string' && value.trim().length > 0) {
        params.set(key, value)
      } else {
        params.delete(key)
      }
    }
    const query = params.toString()
    if (query === searchParamsKey) return
    router.replace(query ? `${pathname}?${query}` : pathname)
  }, [pathname, router, searchParamsKey])

  const clearPersistedSession = React.useCallback(() => {
    writePersistedSessionSnapshot(context.integrationId, null)
    replaceQueryParams({ uploadId: null, runId: null })
  }, [context.integrationId, replaceQueryParams])

  const persistCurrentSession = React.useCallback((next?: Partial<PersistedSessionSnapshot>) => {
    const persistedPreview = next?.preview ?? preview ?? null
    const uploadId = next?.uploadId ?? persistedPreview?.uploadId ?? null
    const filename = next?.filename ?? persistedPreview?.filename ?? null
    if (!uploadId || !filename) {
      writePersistedSessionSnapshot(context.integrationId, null)
      return
    }

    writePersistedSessionSnapshot(context.integrationId, {
      uploadId,
      filename,
      preview: persistedPreview,
      mappingRows: next?.mappingRows ?? mappingRows,
      ambiguousMappingColumns: next?.ambiguousMappingColumns ?? ambiguousMappingColumns,
      matchStrategy: next?.matchStrategy ?? matchStrategy,
      runId: next && 'runId' in next ? (next.runId ?? null) : runId,
      progressJobId: next && 'progressJobId' in next ? (next.progressJobId ?? null) : progressJobId,
    })
  }, [ambiguousMappingColumns, context.integrationId, mappingRows, matchStrategy, preview, progressJobId, runId])

  const setAmbiguousMappingColumnsIfChanged = React.useCallback((next: string[]) => {
    setAmbiguousMappingColumns((current) => (
      current.length === next.length && current.every((value, index) => value === next[index])
        ? current
        : next
    ))
  }, [])

  const syncPreviewState = React.useCallback((nextPreview: UploadResponse, options?: {
    preserveManualState?: boolean
    restoredSnapshot?: PersistedSessionSnapshot | null
  }) => {
    const nextSuggestedMapping = buildPeopleSuggestedMapping(nextPreview.headers, nextPreview.suggestedMapping, customFieldDefs)
    setPreview(nextPreview)

    const restoredSnapshot = options?.restoredSnapshot
    const shouldRestoreSnapshot = Boolean(
      restoredSnapshot
      && restoredSnapshot.uploadId === nextPreview.uploadId
      && (
        restoredSnapshot.mappingRows.length > 0
        || (restoredSnapshot.ambiguousMappingColumns?.length ?? 0) > 0
      ),
    )

    if (shouldRestoreSnapshot) {
      const resolvedSnapshot = resolvePersistedMappingRows(
        nextPreview.headers,
        restoredSnapshot!.mappingRows,
        restoredSnapshot!.ambiguousMappingColumns,
      )
      setMappingRows(resolvedSnapshot.rows)
      setAmbiguousMappingColumnsIfChanged(resolvedSnapshot.ambiguousColumns)
      setMatchStrategy(restoredSnapshot!.matchStrategy)
      setRunId(restoredSnapshot!.runId)
      setProgressJobId(restoredSnapshot!.progressJobId)
      setIsMappingDirty(true)
      lastAppliedSuggestionSignatureRef.current = null
      persistCurrentSession({
        uploadId: nextPreview.uploadId,
        filename: nextPreview.filename,
        preview: nextPreview,
        mappingRows: resolvedSnapshot.rows,
        ambiguousMappingColumns: resolvedSnapshot.ambiguousColumns,
        matchStrategy: restoredSnapshot!.matchStrategy,
        runId: restoredSnapshot!.runId,
        progressJobId: restoredSnapshot!.progressJobId,
      })
      replaceQueryParams({
        uploadId: nextPreview.uploadId,
        runId: restoredSnapshot!.runId,
      })
      return
    }

    if (options?.preserveManualState && preview?.uploadId === nextPreview.uploadId) {
      persistCurrentSession({
        uploadId: nextPreview.uploadId,
        filename: nextPreview.filename,
        preview: nextPreview,
      })
      replaceQueryParams({ uploadId: nextPreview.uploadId })
      return
    }

    const nextRows = buildMappingRows(nextPreview.headers, nextSuggestedMapping)
    setMappingRows(nextRows)
    setAmbiguousMappingColumnsIfChanged([])
    setMatchStrategy(nextSuggestedMapping.matchStrategy)
    setIsMappingDirty(false)
    lastAppliedSuggestionSignatureRef.current = buildSuggestedMappingSignature(nextPreview.headers, nextSuggestedMapping)
    persistCurrentSession({
      uploadId: nextPreview.uploadId,
      filename: nextPreview.filename,
      preview: nextPreview,
      mappingRows: nextRows,
      ambiguousMappingColumns: [],
      matchStrategy: nextSuggestedMapping.matchStrategy,
      runId: null,
      progressJobId: null,
    })
    replaceQueryParams({
      uploadId: nextPreview.uploadId,
      runId: null,
    })
  }, [customFieldDefs, persistCurrentSession, preview?.uploadId, replaceQueryParams, setAmbiguousMappingColumnsIfChanged])

  React.useEffect(() => {
    if (!preview || !previewSuggestion) return
    if (isMappingDirty) return
    const nextSignature = buildSuggestedMappingSignature(preview.headers, previewSuggestion)
    if (lastAppliedSuggestionSignatureRef.current === nextSignature) return
    setMappingRows(buildMappingRows(preview.headers, previewSuggestion))
    setMatchStrategy(previewSuggestion.matchStrategy)
    lastAppliedSuggestionSignatureRef.current = nextSignature
  }, [isMappingDirty, preview, previewSuggestion])

  const persistCurrentSessionRef = React.useRef(persistCurrentSession)
  persistCurrentSessionRef.current = persistCurrentSession

  const refreshRunDetail = React.useCallback(async (currentRunId: string) => {
    const call = await apiCall<SyncRunDetail>(`/api/data_sync/runs/${encodeURIComponent(currentRunId)}`, undefined, { fallback: null })
    if (call.ok && call.result) {
      setRunDetail(call.result)
      setProgressJobId(call.result.progressJobId ?? null)
      persistCurrentSessionRef.current({
        runId: currentRunId,
        progressJobId: call.result.progressJobId ?? null,
      })
      return call.result
    }
    return null
  }, [])

  React.useEffect(() => {
    if (!preview?.uploadId) return
    persistCurrentSession()
  }, [ambiguousMappingColumns, mappingRows, matchStrategy, persistCurrentSession, preview?.uploadId, progressJobId, runId])

  const syncPreviewStateRef = React.useRef(syncPreviewState)
  const clearPersistedSessionRef = React.useRef(clearPersistedSession)
  const replaceQueryParamsRef = React.useRef(replaceQueryParams)
  const previewUploadIdRef = React.useRef(preview?.uploadId ?? null)
  const mappingRowsLengthRef = React.useRef(mappingRows.length)
  const runIdRef = React.useRef(runId)

  syncPreviewStateRef.current = syncPreviewState
  clearPersistedSessionRef.current = clearPersistedSession
  replaceQueryParamsRef.current = replaceQueryParams
  previewUploadIdRef.current = preview?.uploadId ?? null
  mappingRowsLengthRef.current = mappingRows.length
  runIdRef.current = runId

  React.useEffect(() => {
    const persistedSnapshot = readPersistedSessionSnapshot(context.integrationId)
    const resolvedUploadId = uploadIdFromUrl ?? persistedSnapshot?.uploadId ?? null
    const resolvedRunId = runIdFromUrl ?? persistedSnapshot?.runId ?? null

    if (!resolvedUploadId) {
      restoringSnapshotRef.current = null
      completedRestoreUploadIdRef.current = null
      setIsRestoringSession(false)
      return
    }

    if (!uploadIdFromUrl && persistedSnapshot?.uploadId === resolvedUploadId) {
      replaceQueryParamsRef.current({
        uploadId: resolvedUploadId,
        runId: resolvedRunId,
      })
    }

    if (completedRestoreUploadIdRef.current === resolvedUploadId && previewUploadIdRef.current === resolvedUploadId && mappingRowsLengthRef.current > 0) {
      if (resolvedRunId && runIdRef.current !== resolvedRunId) {
        setRunId(resolvedRunId)
      }
      setIsRestoringSession(false)
      return
    }

    let cancelled = false
    const startEditRevision = userEditRevisionRef.current
    const startSessionEpoch = sessionEpochRef.current
    restoringSnapshotRef.current = persistedSnapshot
    const persistedPreview = restoringSnapshotRef.current?.preview?.uploadId === resolvedUploadId
      ? restoringSnapshotRef.current.preview
      : null

    if (persistedPreview && previewUploadIdRef.current !== resolvedUploadId) {
      syncPreviewStateRef.current(persistedPreview, {
        restoredSnapshot: restoringSnapshotRef.current,
      })
      setIsRestoringSession(false)
    } else if (!persistedPreview) {
      setIsRestoringSession(true)
    }

    const restoreSession = async () => {
      const call = await apiCall<UploadResponse>(
        `/api/sync_excel/preview?uploadId=${encodeURIComponent(resolvedUploadId)}&entityType=${encodeURIComponent(ENTITY_TYPE)}`,
        undefined,
        { fallback: null },
      )

      if (cancelled || sessionEpochRef.current !== startSessionEpoch) return

      if (!call.ok || !call.result) {
        setPreview(null)
        setMappingRows([])
        setAmbiguousMappingColumns([])
        setMatchStrategy('custom')
        setRunId(null)
        setRunDetail(null)
        setProgressJobId(null)
        clearPersistedSessionRef.current()
        completedRestoreUploadIdRef.current = null
        setIsRestoringSession(false)
        return
      }

      completedRestoreUploadIdRef.current = resolvedUploadId
      if (userEditRevisionRef.current !== startEditRevision) {
        syncPreviewStateRef.current(call.result, { preserveManualState: true })
      } else {
        syncPreviewStateRef.current(call.result, {
          restoredSnapshot: restoringSnapshotRef.current,
        })
      }

      if (resolvedRunId && !(restoringSnapshotRef.current?.runId) && !runIdRef.current) {
        setRunId(resolvedRunId)
      }

      setIsRestoringSession(false)
    }

    void restoreSession()

    return () => {
      cancelled = true
    }
  }, [context.integrationId, runIdFromUrl, uploadIdFromUrl])

  React.useEffect(() => {
    if (!runId) return

    let cancelled = false
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const poll = async () => {
      const detail = await refreshRunDetail(runId)
      if (cancelled) return
      if (context.activeTab === 'logs') {
        await context.refreshLogs?.()
      }
      if (context.activeTab === 'health' || normalizeStatus(detail?.status) !== 'idle') {
        await context.refreshHealthSnapshot?.()
      }
      const status = normalizeStatus(detail?.status)
      if (status === 'pending' || status === 'running') {
        timeoutId = setTimeout(() => {
          void poll()
        }, RUN_POLL_INTERVAL_MS)
      }
    }

    void poll()

    return () => {
      cancelled = true
      if (timeoutId) clearTimeout(timeoutId)
    }
  }, [context.activeTab, context.refreshHealthSnapshot, context.refreshLogs, refreshRunDetail, runId])

  const handleUpload = React.useCallback(async () => {
    if (!selectedFile) {
      flash(t('sync_excel.widget.messages.fileRequired', 'Select a CSV file first.'), 'error')
      return
    }

    setIsUploading(true)
    try {
      const formData = new FormData()
      formData.set('file', selectedFile)
      formData.set('entityType', ENTITY_TYPE)

      const call = await runMutation({
        operation: () => apiCall<UploadResponse>('/api/sync_excel/upload', {
          method: 'POST',
          body: formData,
        }, { fallback: null }),
        mutationPayload: {
          integrationId: context.integrationId ?? 'sync_excel',
          entityType: ENTITY_TYPE,
          fileName: selectedFile.name,
        },
        context: {
          ...context,
          operation: 'create',
          actionId: 'sync-excel-upload',
        },
      })

      if (!call.ok || !call.result) {
        flash(
          readApiErrorMessage(call.result as Record<string, unknown> | null, t('sync_excel.widget.messages.uploadError', 'Failed to upload CSV file.')),
          'error',
        )
        return
      }

      sessionEpochRef.current += 1
      completedRestoreUploadIdRef.current = call.result.uploadId
      userEditRevisionRef.current += 1
      syncPreviewState(call.result)
      setSelectedFile(null)
      setRunId(null)
      setRunDetail(null)
      setProgressJobId(null)
      flash(t('sync_excel.widget.messages.uploadSuccess', 'CSV preview is ready.'), 'success')
    } catch {
      flash(t('sync_excel.widget.messages.uploadError', 'Failed to upload CSV file.'), 'error')
    } finally {
      setIsUploading(false)
    }
  }, [context, runMutation, selectedFile, syncPreviewState, t])

  const handleRefreshPreview = React.useCallback(async () => {
    if (!preview) return
    const startSessionEpoch = sessionEpochRef.current
    setIsRefreshingPreview(true)
    try {
      const call = await apiCall<UploadResponse>(
        `/api/sync_excel/preview?uploadId=${encodeURIComponent(preview.uploadId)}&entityType=${encodeURIComponent(ENTITY_TYPE)}`,
        undefined,
        { fallback: null },
      )
      if (sessionEpochRef.current !== startSessionEpoch) return
      if (!call.ok || !call.result) {
        flash(t('sync_excel.widget.messages.previewError', 'Failed to refresh preview.'), 'error')
        return
      }
      syncPreviewState(call.result, { preserveManualState: true })
      flash(t('sync_excel.widget.messages.previewRefreshed', 'Preview refreshed.'), 'success')
    } catch {
      if (sessionEpochRef.current !== startSessionEpoch) return
      flash(t('sync_excel.widget.messages.previewError', 'Failed to refresh preview.'), 'error')
    } finally {
      setIsRefreshingPreview(false)
    }
  }, [preview, syncPreviewState, t])

  const handleTargetFieldChange = React.useCallback((columnIndex: number, targetField: string) => {
    userEditRevisionRef.current += 1
    setIsMappingDirty(true)
    const editedRow = mappingRows.find((row, index) => (row.columnIndex ?? index) === columnIndex)
    const editedLabel = editedRow
      ? normalizeCsvHeaderLabel(editedRow.sourceColumn, editedRow.columnIndex ?? columnIndex)
      : null
    if (editedLabel) {
      setAmbiguousMappingColumns((current) => current.filter((label) => label !== editedLabel))
    }
    setMappingRows((current) => current.map((row, index) => ((row.columnIndex ?? index) === columnIndex ? { ...row, targetField } : row)))
  }, [mappingRows])

  const handleResetToSuggested = React.useCallback(() => {
    if (!preview || !previewSuggestion) return
    userEditRevisionRef.current += 1
    setMappingRows(buildMappingRows(preview.headers, previewSuggestion))
    setAmbiguousMappingColumns([])
    setMatchStrategy(previewSuggestion.matchStrategy)
    setIsMappingDirty(false)
    lastAppliedSuggestionSignatureRef.current = buildSuggestedMappingSignature(preview.headers, previewSuggestion)
    flash(t('sync_excel.widget.messages.mappingReset', 'Suggested mapping restored.'), 'success')
  }, [preview, previewSuggestion, t])

  const handleStartImport = React.useCallback(async () => {
    if (!preview) return

    const mapping = buildMapping(mappingRows, matchStrategy, targetOptions)
    setIsStartingImport(true)

    try {
      const call = await runMutation({
        operation: () => apiCall<ImportResponse>('/api/sync_excel/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uploadId: preview.uploadId,
            entityType: ENTITY_TYPE,
            mapping,
          }),
        }, { fallback: null }),
        mutationPayload: {
          integrationId: context.integrationId ?? 'sync_excel',
          uploadId: preview.uploadId,
          entityType: ENTITY_TYPE,
          mapping,
        },
        context: {
          ...context,
          operation: 'create',
          actionId: 'sync-excel-start-import',
        },
      })

      if (!call.ok || !call.result) {
        flash(
          readApiErrorMessage(call.result as Record<string, unknown> | null, t('sync_excel.widget.messages.importError', 'Failed to start import run.')),
          'error',
        )
        return
      }

      setRunId(call.result.runId)
      setProgressJobId(call.result.progressJobId)
      replaceQueryParams({
        uploadId: preview.uploadId,
        runId: call.result.runId,
      })
      persistCurrentSession({
        uploadId: preview.uploadId,
        filename: preview.filename,
        runId: call.result.runId,
        progressJobId: call.result.progressJobId,
      })
      flash(t('sync_excel.widget.messages.importStarted', 'Import run started.'), 'success')
      await refreshRunDetail(call.result.runId)
      await context.refreshLogs?.()
      await context.refreshHealthSnapshot?.()
    } catch {
      flash(t('sync_excel.widget.messages.importError', 'Failed to start import run.'), 'error')
    } finally {
      setIsStartingImport(false)
    }
  }, [context, mappingRows, matchStrategy, persistCurrentSession, preview, refreshRunDetail, replaceQueryParams, runMutation, t, targetOptions])

  const handleCancelRun = React.useCallback(async () => {
    if (!runId) return

    setIsCancelling(true)
    try {
      const call = await runMutation({
        operation: () => apiCall<{ ok?: boolean }>(`/api/data_sync/runs/${encodeURIComponent(runId)}/cancel`, {
          method: 'POST',
        }, { fallback: null }),
        mutationPayload: {
          integrationId: context.integrationId ?? 'sync_excel',
          runId,
        },
        context: {
          ...context,
          operation: 'update',
          actionId: 'sync-excel-cancel-import',
        },
      })

      if (!call.ok) {
        flash(t('sync_excel.widget.messages.cancelError', 'Failed to cancel import run.'), 'error')
        return
      }

      flash(t('sync_excel.widget.messages.cancelSuccess', 'Import run cancelled.'), 'success')
      await refreshRunDetail(runId)
      await context.refreshLogs?.()
      await context.refreshHealthSnapshot?.()
    } catch {
      flash(t('sync_excel.widget.messages.cancelError', 'Failed to cancel import run.'), 'error')
    } finally {
      setIsCancelling(false)
    }
  }, [context, refreshRunDetail, runId, runMutation, t])

  const handleRefreshAll = React.useCallback(async () => {
    if (!runId) return
    await refreshRunDetail(runId)
    await context.refreshLogs?.()
    await context.refreshHealthSnapshot?.()
  }, [context, refreshRunDetail, runId])

  const firstSampleRow = preview?.sampleRows[0] ?? null
  const firstSampleRowValues = preview?.sampleRowValues?.[0] ?? null

  return (
    <div className="space-y-6">
      {isRestoringSession ? (
        <Card>
          <CardContent className="flex items-center gap-3 py-6">
            <Spinner className="size-4" />
            <div className="text-sm text-muted-foreground">
              {t('sync_excel.widget.messages.restoringSession', 'Restoring the last CSV session...')}
            </div>
          </CardContent>
        </Card>
      ) : null}

      {!resolvedIntegrationEnabled ? (
        <StatusAlert
          variant="warning"
          title={t('sync_excel.widget.disabled.title', 'Integration disabled')}
          message={t('sync_excel.widget.disabled.message', 'Enable this integration to upload CSV files and start imports.')}
        />
      ) : null}

      {!shouldHideInteractiveContent ? (
      <Card>
        <CardHeader>
          <CardTitle>{t('sync_excel.widget.upload.title', 'Upload CSV')}</CardTitle>
          <CardDescription>
            {t('sync_excel.widget.upload.description', 'Upload a CSV file, review the suggested people mapping, and start a background import run.')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="sync-excel-upload-file">{t('sync_excel.widget.upload.fileLabel', 'CSV file')}</Label>
            <Input
              id="sync-excel-upload-file"
              type="file"
              accept=".csv,text/csv"
              onChange={(event) => setSelectedFile(event.target.files?.[0] ?? null)}
              disabled={isUploading || isRunActive || isRestoringSession}
            />
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" onClick={() => void handleUpload()} disabled={!selectedFile || isUploading || isRunActive || isRestoringSession}>
              {isUploading ? <Spinner className="mr-2 size-4" /> : <Upload className="mr-2 size-4" />}
              {isUploading
                ? t('sync_excel.widget.actions.uploadPending', 'Uploading...')
                : t('sync_excel.widget.actions.upload', 'Upload and preview')}
            </Button>
            {preview ? (
              <Button type="button" variant="outline" onClick={() => void handleRefreshPreview()} disabled={isRefreshingPreview || isUploading || isRunActive || isRestoringSession}>
                {isRefreshingPreview ? <Spinner className="mr-2 size-4" /> : <RefreshCw className="mr-2 size-4" />}
                {isRefreshingPreview
                  ? t('sync_excel.widget.actions.refreshPending', 'Refreshing...')
                  : t('sync_excel.widget.actions.refresh', 'Refresh preview')}
              </Button>
            ) : null}
          </div>

          {selectedFile ? (
            <div className="text-sm text-muted-foreground">
              {t('sync_excel.widget.upload.selectedFile', 'Selected file')}: <span className="font-medium text-foreground">{selectedFile.name}</span>
            </div>
          ) : null}
        </CardContent>
      </Card>
      ) : null}

      {preview && !shouldHideInteractiveContent ? (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <CardTitle>{t('sync_excel.widget.preview.title', 'Preview and mapping')}</CardTitle>
                <CardDescription>
                  {t('sync_excel.widget.preview.description', 'Every source column stays visible here. Leave a target empty to keep the column unmapped for now.')}
                </CardDescription>
              </div>
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">{preview.filename}</Badge>
                <Badge variant="outline">{t('sync_excel.widget.preview.rows', '{count} rows', { count: preview.totalRows })}</Badge>
                <Badge variant="outline">{formatFileSize(preview.fileSize)}</Badge>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
              <MetricCard
                label={t('sync_excel.widget.metrics.mapped', 'Mapped columns')}
                value={String(diagnostics.mappedCount)}
              />
              <MetricCard
                label={t('sync_excel.widget.metrics.unmapped', 'Unmapped columns')}
                value={String(diagnostics.unmappedCount)}
              />
              <MetricCard
                label={t('sync_excel.widget.metrics.identity', 'Identity strategy')}
                value={getMatchStrategyLabel(matchStrategy, t)}
              />
              <MetricCard
                label={t('sync_excel.widget.metrics.entity', 'Target entity')}
                value={ENTITY_TYPE}
              />
            </div>

            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
              <div className="overflow-hidden rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('sync_excel.widget.mapping.sourceColumn', 'Source column')}</TableHead>
                      <TableHead>{t('sync_excel.widget.mapping.sampleValue', 'Sample value')}</TableHead>
                      <TableHead>{t('sync_excel.widget.mapping.targetField', 'Target field')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {mappingRows.map((row, index) => {
                      const columnIndex = row.columnIndex ?? index
                      const isDuplicate = duplicateHeaderLabels.has(normalizeCsvHeaderLabel(row.sourceColumn, columnIndex))
                      const positionLabel = t('sync_excel.widget.mapping.columnPosition', 'Column {index}', { index: columnIndex + 1 })
                      const selectLabel = isDuplicate ? `${row.sourceColumn} (${positionLabel})` : row.sourceColumn
                      const sampleValue = firstSampleRowValues
                        ? firstSampleRowValues[columnIndex] ?? null
                        : isDuplicate
                          ? null
                          : firstSampleRow && Object.prototype.hasOwnProperty.call(firstSampleRow, row.sourceColumn)
                            ? firstSampleRow[row.sourceColumn] ?? null
                            : null
                      return (
                        <TableRow key={columnIndex}>
                          <TableCell className="font-medium">
                            {isDuplicate ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <span>{row.sourceColumn}</span>
                                <Badge variant="outline" className="text-xs font-normal">
                                  {positionLabel}
                                </Badge>
                              </div>
                            ) : row.sourceColumn}
                          </TableCell>
                          <TableCell className="max-w-[260px] truncate text-muted-foreground">
                            {sampleValue ?? '—'}
                          </TableCell>
                          <TableCell>
                            <select
                              aria-label={selectLabel}
                              className={SELECT_CLASS_NAME}
                              value={row.targetField}
                              onChange={(event) => handleTargetFieldChange(columnIndex, event.target.value)}
                              disabled={isStartingImport || isRunActive}
                            >
                              <option value="">{t('sync_excel.mapping.targets.ignore', 'Leave unmapped')}</option>
                              {targetOptions.map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.labelKey ? t(option.labelKey, option.fallback) : option.fallback}
                                </option>
                              ))}
                            </select>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>

              <div className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="sync-excel-match-strategy">
                    {t('sync_excel.widget.matchStrategy.label', 'How to match existing people')}
                  </Label>
                  <p className="text-sm text-muted-foreground">
                    {t(
                      'sync_excel.widget.matchStrategy.help',
                      'This decides whether imported rows update existing people or create new ones.',
                    )}
                  </p>
                  <select
                    id="sync-excel-match-strategy"
                    className={SELECT_CLASS_NAME}
                    value={matchStrategy}
                    onChange={(event) => {
                      userEditRevisionRef.current += 1
                      setIsMappingDirty(true)
                      setMatchStrategy(event.target.value as SuggestedMapping['matchStrategy'])
                    }}
                    disabled={isStartingImport || isRunActive}
                  >
                    <option value="externalId">
                      {t('sync_excel.widget.matchStrategy.externalId', 'Source record ID (Recommended)')}
                    </option>
                    <option value="email">{t('sync_excel.widget.matchStrategy.email', 'Email address')}</option>
                    <option value="custom">{t('sync_excel.widget.matchStrategy.custom', 'Custom matching')}</option>
                  </select>
                  <p className="text-sm text-muted-foreground">
                    {matchStrategy === 'externalId'
                      ? t(
                          'sync_excel.widget.matchStrategy.externalIdDescription',
                          'Best for repeated imports from the same source. Future imports update the same people instead of creating duplicates.',
                        )
                      : matchStrategy === 'email'
                        ? t(
                            'sync_excel.widget.matchStrategy.emailDescription',
                            'Matches people by email. Works best when each person has one reliable, unique email address.',
                          )
                        : t(
                            'sync_excel.widget.matchStrategy.customDescription',
                            'Advanced option. Use only if you know how existing records should be identified in this import.',
                          )}
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" onClick={handleResetToSuggested} disabled={isStartingImport || isRunActive}>
                    <RefreshCw className="mr-2 size-4" />
                    {t('sync_excel.widget.actions.reset', 'Reset to suggestion')}
                  </Button>
                  <Button type="button" onClick={() => void handleStartImport()} disabled={!canStartImport || isStartingImport || isRunActive}>
                    {isStartingImport ? <Spinner className="mr-2 size-4" /> : <Play className="mr-2 size-4" />}
                    {isStartingImport
                      ? t('sync_excel.widget.actions.startPending', 'Starting...')
                      : t('sync_excel.widget.actions.start', 'Start import')}
                  </Button>
                </div>

                {matchStrategy === 'custom' ? (
                  <StatusAlert
                    variant="warning"
                    title={t('sync_excel.widget.matchStrategy.customWarningTitle', 'Use custom matching with care')}
                    message={t(
                      'sync_excel.widget.matchStrategy.customWarningMessage',
                      'Custom matching may create duplicates if the mapped fields do not uniquely identify a person.',
                    )}
                  />
                ) : null}

                {hasExistingRunForCurrentUpload ? (
                  <StatusAlert
                    variant="warning"
                    title={t('sync_excel.widget.validation.reimportTitle', 'This upload already has a run')}
                    message={t(
                      'sync_excel.widget.validation.reimportMessage',
                      'Starting another import from the same uploaded CSV may create duplicates unless your matching strategy reliably identifies existing people.',
                    )}
                  />
                ) : null}

                {!hasSafeDedupeStrategy ? (
                  <StatusAlert
                    variant="warning"
                    title={t('sync_excel.widget.validation.duplicateRiskTitle', 'Duplicate risk')}
                    message={t(
                      'sync_excel.widget.validation.duplicateRiskMessage',
                      'This mapping does not use the recommended External ID or Email matching strategy. Re-importing the same dataset may create duplicate people.',
                    )}
                  />
                ) : null}

                {ambiguousMappingColumns.length > 0 ? (
                  <StatusAlert
                    variant="error"
                    title={t('sync_excel.widget.validation.ambiguousMappingTitle', 'Ambiguous column mapping')}
                    message={t(
                      'sync_excel.widget.validation.ambiguousMappingMessage',
                      'Multiple CSV columns share a header label. Select the exact column position for: {columns}',
                      { columns: ambiguousMappingColumns.join(', ') },
                    )}
                  />
                ) : null}

                {diagnostics.duplicateTargets.length > 0 ? (
                  <StatusAlert
                    variant="error"
                    title={t('sync_excel.widget.validation.duplicateTargetsTitle', 'Duplicate target fields')}
                    message={t(
                      'sync_excel.widget.validation.duplicateTargetsMessage',
                      'Each target field can only be mapped once in this foundation slice: {targets}',
                      { targets: diagnostics.duplicateTargets.map((target) => formatTargetLabel(target, t, targetOptions)).join(', ') },
                    )}
                  />
                ) : null}

                {!diagnostics.hasIdentityTarget ? (
                  <StatusAlert
                    variant="warning"
                    title={t('sync_excel.widget.validation.identityTitle', 'Map an identity field')}
                    message={t('sync_excel.widget.validation.identityMessage', 'Map either External ID or Primary email so reimports can match existing people.')}
                  />
                ) : null}

                {!diagnostics.hasNameTarget ? (
                  <StatusAlert
                    variant="warning"
                    title={t('sync_excel.widget.validation.nameTitle', 'Map a name field')}
                    message={t('sync_excel.widget.validation.nameMessage', 'Map Last name or Display name so the importer can build person records.')}
                  />
                ) : null}

                {ambiguousMappingColumns.length === 0 && diagnostics.hasIdentityTarget && diagnostics.hasNameTarget && diagnostics.duplicateTargets.length === 0 ? (
                  <StatusAlert
                    variant="info"
                    title={t('sync_excel.widget.validation.readyTitle', 'Ready to import')}
                    message={t('sync_excel.widget.validation.readyMessage', 'The current mapping is valid for the first customers.person slice.')}
                  />
                ) : null}
              </div>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {runId && !shouldHideInteractiveContent ? (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <CardTitle>{t('sync_excel.widget.run.title', 'Import run status')}</CardTitle>
                <CardDescription>
                  {t('sync_excel.widget.run.description', 'The import runs in the background through Data Sync and updates this view as progress changes.')}
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <RunStatusBadge status={importStatus} t={t} />
                {progressJobId ? <Badge variant="outline">{progressJobId}</Badge> : null}
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">{t('sync_excel.widget.run.progressLabel', 'Progress')}</span>
                <span className="font-medium">{progressValue}%</span>
              </div>
              <Progress value={progressValue} className="h-2.5" />
            </div>

            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
              <MetricCard label={t('sync_excel.widget.run.metrics.created', 'Created')} value={String(runDetail?.createdCount ?? 0)} />
              <MetricCard label={t('sync_excel.widget.run.metrics.updated', 'Updated')} value={String(runDetail?.updatedCount ?? 0)} />
              <MetricCard label={t('sync_excel.widget.run.metrics.skipped', 'Skipped')} value={String(runDetail?.skippedCount ?? 0)} />
              <MetricCard label={t('sync_excel.widget.run.metrics.failed', 'Failed')} value={String(runDetail?.failedCount ?? 0)} />
              <MetricCard label={t('sync_excel.widget.run.metrics.processed', 'Processed')} value={String(runDetail?.progressJob?.processedCount ?? 0)} />
            </div>

            {runDetail?.lastError ? (
              <StatusAlert
                variant="error"
                title={t('sync_excel.widget.run.errorTitle', 'Run error')}
                message={runDetail.lastError}
              />
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" onClick={() => void handleRefreshAll()} disabled={isRefreshingPreview || isRestoringSession}>
                <RefreshCw className="mr-2 size-4" />
                {t('sync_excel.widget.actions.refreshRun', 'Refresh run status')}
              </Button>
              {isRunActive ? (
                <Button type="button" variant="destructive" onClick={() => void handleCancelRun()} disabled={isCancelling}>
                  {isCancelling ? <Spinner className="mr-2 size-4" /> : <XCircle className="mr-2 size-4" />}
                  {isCancelling
                    ? t('sync_excel.widget.actions.cancelPending', 'Cancelling...')
                    : t('sync_excel.widget.actions.cancel', 'Cancel run')}
                </Button>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}

function StatusAlert({
  variant,
  title,
  message,
}: {
  variant: 'warning' | 'error' | 'info'
  title: string
  message: string
}) {
  return (
    <Alert status={variant === 'info' ? 'information' : variant}>
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

function MetricCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-muted/30 p-4">
      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-2 text-lg font-semibold text-foreground">{value}</div>
    </div>
  )
}

type RunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'idle'

export const RUN_STATUS_BADGE_VARIANTS: StatusMap<RunStatus> = {
  completed: 'success',
  failed: 'error',
  cancelled: 'neutral',
  pending: 'info',
  running: 'info',
  idle: 'neutral',
}

export function RunStatusBadge({
  status,
  t,
}: {
  status: RunStatus
  t: ReturnType<typeof useT>
}) {
  const variant = RUN_STATUS_BADGE_VARIANTS[status] ?? 'neutral'

  if (status === 'completed') {
    return (
      <StatusBadge variant={variant} className="gap-1.5">
        <CheckCircle2 className="size-3.5" />
        {t('sync_excel.widget.run.status.completed', 'Completed')}
      </StatusBadge>
    )
  }

  if (status === 'failed') {
    return (
      <StatusBadge variant={variant} className="gap-1.5">
        <AlertTriangle className="size-3.5" />
        {t('sync_excel.widget.run.status.failed', 'Failed')}
      </StatusBadge>
    )
  }

  if (status === 'cancelled') {
    return (
      <StatusBadge variant={variant} className="gap-1.5">
        <XCircle className="size-3.5" />
        {t('sync_excel.widget.run.status.cancelled', 'Cancelled')}
      </StatusBadge>
    )
  }

  if (status === 'pending' || status === 'running') {
    return (
      <StatusBadge variant={variant} className="gap-1.5">
        <RefreshCw className={cn('size-3.5', status === 'running' ? 'animate-spin' : '')} />
        {status === 'pending'
          ? t('sync_excel.widget.run.status.pending', 'Pending')
          : t('sync_excel.widget.run.status.running', 'Running')}
      </StatusBadge>
    )
  }

  return (
    <StatusBadge variant={variant}>
      {t('sync_excel.widget.run.status.idle', 'Idle')}
    </StatusBadge>
  )
}
