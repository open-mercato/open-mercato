"use client"
import * as React from 'react'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import { extensionPoints } from '@open-mercato/core/modules/data_sync/extension-points'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Card, CardContent, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Separator } from '@open-mercato/ui/primitives/separator'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { isValidBoundedScheduleInterval } from '@open-mercato/shared/lib/schedule/interval'
import { hasScheduleValueFieldError } from '@open-mercato/core/modules/data_sync/lib/schedule-value'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { resolveDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'
import { cn } from '@open-mercato/shared/lib/utils'
import {
  ArrowRightLeft,
  Boxes,
  CalendarClock,
  Clock3,
  Gauge,
  Play,
  PlugZap,
  Repeat,
  Settings2,
  ShieldCheck,
} from 'lucide-react'
import { getSyncRunStatusVariant, getSyncSummaryVariant } from '../../lib/syncRunStatus'
import { isRetryableRunStatus } from '../../lib/resume-point'
import { useDataSyncRunAccess } from '../../components/useDataSyncRunAccess'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import type { RunParameter } from '../../lib/adapter'
import { getApplicableRunParameters } from '../../lib/run-parameters'
import {
  applicableStartControls,
  type StartControlApplicability,
  type StartControlMap,
} from '../../lib/start-controls'
import {
  DATA_SYNC_DEFAULT_BATCH_SIZE,
  declaredDefaultBatchSize,
  type DefaultBatchSizeMap,
} from '../../lib/default-batch-size'
import {
  RunParameterFields,
  buildDefaultRunParameterValues,
  buildRetryFailureMessage,
  buildRunFailureMessage,
  buildRunParametersPayload,
  type RetryFailureBody,
  type RunFailureBody,
  type RunParameterFormValue,
} from '../../components/RunParameterFields'

function fromBeginningLabel(status: string, t: (key: string, fallback: string) => string): string {
  // A cancelled run avoids the word "Retry" on its primary action; letting it
  // back in through the overflow would undo that.
  return status === 'cancelled'
    ? t('data_sync.runs.detail.retryFromBeginning.actionCancelled', 'Start from the beginning')
    : t('data_sync.runs.detail.retryFromBeginning.action', 'Retry from the beginning')
}

type SyncRunRow = {
  id: string
  integrationId: string
  entityType: string
  direction: 'import' | 'export'
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused'
  createdCount: number
  updatedCount: number
  failedCount: number
  createdAt: string
}

type ResponsePayload = {
  items: SyncRunRow[]
  total: number
  page: number
  totalPages: number
  totalIsCapped?: boolean
}

type SyncOption = {
  integrationId: string
  title: string
  description?: string | null
  providerKey?: string | null
  direction: 'import' | 'export' | 'bidirectional'
  runMode?: 'generic' | 'provider'
  canStartRun?: boolean
  supportedEntities: string[]
  runParameters?: RunParameter[]
  startControls?: StartControlMap
  defaultBatchSizes?: DefaultBatchSizeMap
  hasCredentials: boolean
  isEnabled: boolean
  settingsPath: string
}

type SyncOptionsResponse = {
  items: SyncOption[]
}

type SyncScheduleRecord = {
  id: string
  integrationId: string
  entityType: string
  direction: 'import' | 'export'
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone: string
  fullSync: boolean
  isEnabled: boolean
  lastRunAt: string | null
  updatedAt?: string | null
}

type SyncSchedulesResponse = {
  items?: SyncScheduleRecord[]
}

type SyncScheduleEditorState = {
  id?: string
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone: string
  fullSync: boolean
  isEnabled: boolean
  lastRunAt: string | null
  updatedAt?: string | null
}


const SCHEDULE_VALUE_ERROR_ID = 'data-sync-dashboard-schedule-value-error'

type ScheduleValueError = 'empty' | 'format' | null

function detectScheduleValueError(
  scheduleType: 'cron' | 'interval',
  scheduleValue: string,
): ScheduleValueError {
  if (scheduleValue.length === 0) return 'empty'
  if (scheduleType === 'interval' && !isValidBoundedScheduleInterval(scheduleValue)) return 'format'
  return null
}

/**
 * Keeps the batch size input at its own narrow width without leaving a phantom
 * track: the second column exists only when the full sync card fills it. With
 * only that card the row falls back to one full-width column.
 */
function startControlsGridClass(controls: StartControlApplicability): string | undefined {
  if (controls.batchSize && controls.fullSync) return 'sm:grid-cols-[minmax(0,180px)_1fr]'
  if (controls.batchSize) return 'sm:grid-cols-[minmax(0,180px)]'
  return undefined
}

function formatEntityTypeLabel(entityType: string): string {
  return entityType
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
}

function buildDefaultScheduleState(entityType: string): SyncScheduleEditorState {
  const normalized = entityType.trim().toLowerCase()
  const longerInterval = normalized === 'categories' || normalized === 'attributes'
  return {
    scheduleType: 'interval',
    scheduleValue: longerInterval ? '6h' : '1h',
    timezone: resolveDisplayTimeZone(),
    fullSync: normalized !== 'products',
    isEnabled: true,
    lastRunAt: null,
    updatedAt: null,
  }
}

export default function SyncRunsDashboardPage() {
  const router = useRouter()
  const [rows, setRows] = React.useState<SyncRunRow[]>([])
  const [options, setOptions] = React.useState<SyncOption[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [search, setSearch] = useUrlSearchState()
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [isLoadingOptions, setIsLoadingOptions] = React.useState(true)
  const [selectedIntegrationId, setSelectedIntegrationId] = React.useState('')
  const [selectedEntityType, setSelectedEntityType] = React.useState('')
  const [selectedDirection, setSelectedDirection] = React.useState<'import' | 'export'>('import')
  const [batchSize, setBatchSize] = React.useState(String(DATA_SYNC_DEFAULT_BATCH_SIZE))
  const [fullSync, setFullSync] = React.useState(false)
  const [paramValues, setParamValues] = React.useState<Record<string, RunParameterFormValue>>({})
  const [scheduleEditor, setScheduleEditor] = React.useState<SyncScheduleEditorState>(() => buildDefaultScheduleState(''))
  const [isLoadingSchedule, setIsLoadingSchedule] = React.useState(false)
  const [isSavingSchedule, setIsSavingSchedule] = React.useState(false)
  const [isDeletingSchedule, setIsDeletingSchedule] = React.useState(false)
  const [scheduleValueError, setScheduleValueError] = React.useState<ScheduleValueError>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  // Server-side the run endpoints already require `data_sync.run`; the pages
  // did not, so a `data_sync.view` holder saw buttons that 403 on click.
  const { canRunSync, canConfigureSync } = useDataSyncRunAccess()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const searchParams = useSearchParams()
  const searchQueryRef = React.useRef(searchParams?.toString() ?? '')
  searchQueryRef.current = searchParams?.toString() ?? ''
  const fromRunId = searchParams?.get('from') ?? null
  /**
   * The seed is applied eagerly AND left for the two pre-existing reset effects
   * to honour, because neither mechanism is sufficient alone: those effects do
   * not re-run when the seeded integration is already the selected one, and
   * eager writes alone would be clobbered when they do run.
   *
   * Each effect consumes the seed at most once, tracked per token, so a later
   * manual change falls through to the ordinary defaults instead of having the
   * old run's values re-applied over it.
   */
  const seedRef = React.useRef<{
    token: string
    entityType: string
    direction: 'import' | 'export'
    parameters: Record<string, unknown>
  } | null>(null)
  const seedConsumedRef = React.useRef<{ selection: string | null; parameters: string | null }>({ selection: null, parameters: null })
  const seedAttemptedRef = React.useRef<string | null>(null)
  const seedMountedRef = React.useRef(true)
  const seedSequenceRef = React.useRef(0)
  /**
   * State, not a ref, so a new seed re-runs the parameter effect on its own.
   * That effect is otherwise keyed on the `runParameters` memo, whose identity
   * does not change when the seeded run uses the integration, entity type and
   * direction the form already carries — the dashboard row menu's common case.
   * It is never cleared: clearing it would re-run the effect with no seed and
   * reset the operator's own edits to the defaults.
   */
  const [seedToken, setSeedToken] = React.useState<string | null>(null)

  /** An operator touching the form retires the seed — and the banner with it. */
  const retireSeed = React.useCallback(() => {
    seedRef.current = null
    setSeedSource(null)
  }, [])
  const [seedSource, setSeedSource] = React.useState<{ integrationId: string; entityType: string; droppedKeys: string[] } | null>(null)
  const scopeVersion = useOrganizationScopeVersion()
  const t = useT()
  const locale = useLocale()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'data_sync.dashboard',
  })

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      const params = new URLSearchParams()
      params.set('page', String(page))
      params.set('pageSize', '20')
      if (filterValues.status) params.set('status', filterValues.status as string)
      if (filterValues.direction) params.set('direction', filterValues.direction as string)
      if (search.trim()) params.set('search', search.trim())
      const fallback: ResponsePayload = { items: [], total: 0, page, totalPages: 1 }
      const call = await apiCall<ResponsePayload>(
        `/api/data_sync/runs?${params.toString()}`,
        undefined,
        { fallback },
      )
      if (!call.ok) {
        flash(t('data_sync.dashboard.loadError'), 'error')
        if (!cancelled) setIsLoading(false)
        return
      }
      const payload = call.result ?? fallback
      if (!cancelled) {
        setRows(Array.isArray(payload.items) ? payload.items : [])
        setTotal(payload.total || 0)
        setTotalPages(payload.totalPages || 1)
        setTotalIsCapped(payload?.totalIsCapped === true)
        setIsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [page, filterValues, search, reloadToken, scopeVersion, t])

  React.useEffect(() => {
    let cancelled = false
    async function loadOptions() {
      setIsLoadingOptions(true)
      const fallback: SyncOptionsResponse = { items: [] }
      const call = await apiCall<SyncOptionsResponse>('/api/data_sync/options', undefined, { fallback })
      if (!cancelled) {
        if (!call.ok) {
          flash(t('data_sync.dashboard.loadError'), 'error')
          setOptions([])
          setIsLoadingOptions(false)
          return
        }

        const nextItems = Array.isArray(call.result?.items) ? call.result.items : []
        setOptions(nextItems)
        setSelectedIntegrationId((current) => {
          if (current && nextItems.some((item) => item.integrationId === current)) return current
          return nextItems[0]?.integrationId ?? ''
        })
        setIsLoadingOptions(false)
      }
    }

    void loadOptions()
    return () => { cancelled = true }
  }, [scopeVersion, t])

  const selectedIntegration = React.useMemo(
    () => options.find((item) => item.integrationId === selectedIntegrationId) ?? null,
    [options, selectedIntegrationId],
  )

  const entityOptions = React.useMemo(
    () => selectedIntegration?.supportedEntities ?? [],
    [selectedIntegration],
  )

  const runParameters = React.useMemo(
    () => getApplicableRunParameters(
      selectedIntegration?.runParameters,
      selectedDirection,
      // Pass the state through as-is. Before an entity is chosen it is '',
      // which matches no `entityType` and so hides scoped parameters — the
      // wanted outcome. Mapping '' to `undefined` would mean "skip entity
      // scoping" and show every scoped parameter instead.
      selectedEntityType,
    ),
    [selectedIntegration, selectedDirection, selectedEntityType],
  )

  // Before an entity is chosen the state is '', which matches no declaration and
  // so renders both controls — the unselected form as it is today.
  const startControls = React.useMemo(
    () => applicableStartControls(selectedIntegration?.startControls, selectedEntityType),
    [selectedIntegration, selectedEntityType],
  )

  // Before an entity is chosen the state is '', which the map does not declare,
  // so the field shows core's default — the unselected form as it is today.
  const defaultBatchSize = React.useMemo(
    () => declaredDefaultBatchSize(selectedIntegration?.defaultBatchSizes, selectedEntityType),
    [selectedIntegration, selectedEntityType],
  )

  React.useEffect(() => {
    const defaults = buildDefaultRunParameterValues(runParameters)
    const seed = seedRef.current
    if (!seed || seedConsumedRef.current.parameters === seed.token) {
      setParamValues(defaults)
      return
    }
    seedConsumedRef.current.parameters = seed.token
    const seeded: Record<string, RunParameterFormValue> = { ...defaults }
    for (const param of runParameters) {
      const raw = seed.parameters[param.key]
      if (raw === undefined || raw === null) continue
      // The API returns each parameter with its coerced type, so a number
      // arrives as a JS number and the text input would render blank while
      // `buildRunParametersPayload` still shipped it. `RunParameterFormValue`
      // is `string | boolean`; normalise the way the defaults builder does.
      seeded[param.key] = param.type === 'boolean' ? raw === true : String(raw)
    }
    setParamValues(seeded)
  }, [runParameters, seedToken])

  // A control the form stopped showing must not keep submitting the value the
  // operator last set for another entity type.
  React.useEffect(() => {
    if (!startControls.fullSync) setFullSync(false)
  }, [startControls.fullSync])

  // Seeds the field with the page size this entity type would get anyway, so the
  // form no longer submits a number nobody chose. Re-seeding on every entity
  // change also discards a value the operator set for a different one — the same
  // reason the `fullSync` reset above exists.
  React.useEffect(() => {
    setBatchSize(String(defaultBatchSize))
  }, [defaultBatchSize, selectedIntegrationId, selectedEntityType])

  const updateParamValue = React.useCallback((key: string, value: RunParameterFormValue) => {
    setParamValues((current) => ({ ...current, [key]: value }))
  }, [])

  React.useEffect(() => {
    if (!selectedIntegration) {
      setSelectedEntityType('')
      return
    }
    const seed = seedRef.current
    if (
      seed
      && seedConsumedRef.current.selection !== seed.token
      && selectedIntegration.supportedEntities.includes(seed.entityType)
    ) {
      seedConsumedRef.current.selection = seed.token
      setSelectedEntityType(seed.entityType)
      setSelectedDirection(seed.direction)
      return
    }
    setSelectedEntityType((current) => (
      current && selectedIntegration.supportedEntities.includes(current)
        ? current
        : (selectedIntegration.supportedEntities[0] ?? '')
    ))
    setSelectedDirection(selectedIntegration.direction === 'export' ? 'export' : 'import')
  }, [selectedIntegration])

  React.useEffect(() => {
    if (!selectedIntegration || !selectedEntityType) {
      setScheduleEditor(buildDefaultScheduleState(selectedEntityType))
      return
    }

    const currentIntegration = selectedIntegration
    let cancelled = false
    async function loadSchedule() {
      setIsLoadingSchedule(true)
      const integrationId = currentIntegration.integrationId
      const params = new URLSearchParams({
        integrationId,
        entityType: selectedEntityType,
        direction: selectedDirection,
        page: '1',
        pageSize: '1',
      })
      const fallback: SyncSchedulesResponse = { items: [] }
      const call = await apiCall<SyncSchedulesResponse>(`/api/data_sync/schedules?${params.toString()}`, undefined, { fallback })

      if (cancelled) return

      if (!call.ok) {
        setScheduleEditor(buildDefaultScheduleState(selectedEntityType))
        setIsLoadingSchedule(false)
        return
      }

      const record = Array.isArray(call.result?.items) ? call.result?.items[0] : undefined
      setScheduleValueError(null)
      if (!record) {
        setScheduleEditor(buildDefaultScheduleState(selectedEntityType))
        setIsLoadingSchedule(false)
        return
      }

      setScheduleEditor({
        id: record.id,
        scheduleType: record.scheduleType,
        scheduleValue: record.scheduleValue,
        timezone: record.timezone,
        fullSync: record.fullSync,
        isEnabled: record.isEnabled,
        lastRunAt: record.lastRunAt,
        updatedAt: record.updatedAt ?? null,
      })
      setIsLoadingSchedule(false)
    }

    void loadSchedule()
    return () => { cancelled = true }
  }, [selectedDirection, selectedEntityType, selectedIntegration, scopeVersion])

  const updateScheduleEditor = React.useCallback((changes: Partial<SyncScheduleEditorState>) => {
    setScheduleEditor((current) => ({ ...current, ...changes }))
    if (changes.scheduleValue !== undefined || changes.scheduleType !== undefined) {
      setScheduleValueError(null)
    }
  }, [])

  const scheduleValueErrorMessage = scheduleValueError === 'empty'
    ? t('data_sync.dashboard.schedule.invalidValue', 'Provide a schedule value before saving.')
    : scheduleEditor.scheduleType === 'cron'
      ? t('data_sync.dashboard.schedule.invalidCron', 'Enter a cron expression the scheduler can parse, for example `0 * * * *`.')
      : t('data_sync.dashboard.schedule.invalidInterval', 'Enter a whole number followed by s, m, h or d (for example `15m`, `1h` or `24h`), at least one minute long.')

  const handleCancel = React.useCallback(async (row: SyncRunRow) => {
    // optimistic-lock-exempt: run lifecycle action endpoint (cancel), not a concurrent record edit
    const call = await apiCall(`/api/data_sync/runs/${encodeURIComponent(row.id)}/cancel`, {
      method: 'POST',
    }, { fallback: null })
    if (call.ok) {
      flash(t('data_sync.runs.detail.cancelSuccess'), 'success')
      setReloadToken((token) => token + 1)
    } else {
      flash(t('data_sync.runs.detail.cancelError'), 'error')
    }
  }, [t])

  const handleRetry = React.useCallback(async (row: SyncRunRow) => {
    // optimistic-lock-exempt: run lifecycle action endpoint (retry), not a concurrent record edit
    const call = await apiCall(`/api/data_sync/runs/${encodeURIComponent(row.id)}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromBeginning: false }),
    }, { fallback: null })
    if (call.ok) {
      flash(t('data_sync.runs.detail.retrySuccess'), 'success')
      setReloadToken((token) => token + 1)
    } else {
      flash(buildRetryFailureMessage(call.result as RetryFailureBody | null, t), 'error')
    }
  }, [t])

  /**
   * Seeds the start form from `?from=<runId>`, exactly once, after the options
   * response has resolved — the integration list must exist before an
   * integration can be selected.
   *
   * Only what `sync_runs` actually stores is copied: integration, entity type,
   * direction and the stored parameters. `fullSync` and batch size are NOT
   * seeded, because the table has no column for either — they are consumed when
   * a run starts and thrown away.
   */
  React.useEffect(() => {
    // `router.replace` below drops the parameter, so a second "Run again" on the
    // same run arrives as null → id. Re-arming on the null is what lets that
    // repeat work without the guard also re-firing on every effect re-run.
    if (!fromRunId) {
      seedAttemptedRef.current = null
      return
    }
    if (isLoadingOptions) return
    if (seedAttemptedRef.current === fromRunId) return
    seedAttemptedRef.current = fromRunId

    const seed = async () => {
      const call = await apiCall<{
        integrationId: string
        entityType: string
        direction: 'import' | 'export'
        parameters: Record<string, unknown> | null
      }>(`/api/data_sync/runs/${encodeURIComponent(fromRunId)}`, undefined, { fallback: null })

      // Only an unmount aborts this: an earlier version cancelled on every effect
      // re-run, which — with the ref guard blocking a second fetch — meant the
      // seed never landed at all. An unknown, malformed or cross-tenant id is
      // not an error state either; the form renders its normal defaults, and the
      // attempt stays recorded so this cannot retry in a loop.
      if (!seedMountedRef.current || !call.ok || !call.result) return
      // A second "Run again" re-points `seedAttemptedRef` while this fetch is in
      // flight; the page stays mounted across that query-only navigation, so a
      // slower first response must not overwrite the seed the second one applied.
      if (seedAttemptedRef.current !== fromRunId) return

      const source = call.result
      const integration = options.find((option) => option.integrationId === source.integrationId)
      // Validated once here so both seeding paths agree: the same-integration
      // path never re-runs the selection effect, so nothing would catch an
      // entity type the adapter has since dropped. Seeding one anyway leaves
      // Start sync enabled against a value the API answers 422 to, while the
      // banner claims everything was copied.
      if (!integration || !integration.supportedEntities.includes(source.entityType)) return

      // The shared resolver, so the banner and the form cannot disagree: it also
      // honours `entityType` scoping, which a direction-only filter missed — a
      // re-scoped parameter was counted as carried, then silently dropped.
      const declaredKeys = new Set(
        getApplicableRunParameters(integration.runParameters, source.direction, source.entityType)
          .map((param) => param.key),
      )
      const stored = source.parameters ?? {}
      const carried: Record<string, unknown> = {}
      const dropped: string[] = []
      for (const [key, value] of Object.entries(stored)) {
        if (declaredKeys.has(key)) carried[key] = value
        else dropped.push(key)
      }

      // A counter, not a timestamp: two "Run again" clicks on the same run
      // inside one millisecond would otherwise mint the same token, and the
      // parameter effect — keyed on it — would not re-run for the second.
      seedSequenceRef.current += 1
      const token = `${fromRunId}:${seedSequenceRef.current}`
      seedRef.current = {
        token,
        entityType: source.entityType,
        direction: source.direction,
        parameters: carried,
      }
      seedConsumedRef.current = { selection: null, parameters: null }

      // Applied eagerly as well as left for the effects: selecting an
      // integration that is already selected re-runs neither of them, and that
      // is the common case when "Run again" is clicked from the dashboard.
      setSelectedIntegrationId(source.integrationId)
      setSelectedEntityType(source.entityType)
      setSelectedDirection(source.direction)
      setSeedSource({ integrationId: source.integrationId, entityType: source.entityType, droppedKeys: dropped })
      setSeedToken(token)

      // Drop the parameter so a re-render or a back-navigation cannot re-seed
      // over edits the operator has since made, while keeping other params (e.g. ?search).
      const nextParams = new URLSearchParams(searchQueryRef.current)
      nextParams.delete('from')
      const nextQuery = nextParams.toString()
      router.replace(nextQuery ? `/backend/data-sync?${nextQuery}` : '/backend/data-sync', { scroll: false })
    }
    void seed()
  }, [fromRunId, isLoadingOptions, options, router])

  React.useEffect(() => {
    seedMountedRef.current = true
    return () => { seedMountedRef.current = false }
  }, [])

  const handleRetryFromBeginning = React.useCallback(async (row: SyncRunRow) => {
    const confirmed = await confirm({
      title: t('data_sync.runs.detail.retryFromBeginning.title', 'Retry from the beginning?'),
      text: [
        t('data_sync.runs.detail.retryFromBeginning.confirm', 'This ignores the saved cursor and reads the entire source again, instead of continuing.'),
        t('data_sync.runs.detail.retryFromBeginning.confirmMatched', 'Existing records are matched and updated, not duplicated.'),
      ].join(' '),
      confirmText: t('data_sync.runs.detail.retryFromBeginning.action', 'Retry from the beginning'),
      variant: 'default',
    })
    if (!confirmed) return
    const call = await runMutation({
      // optimistic-lock-exempt: starts a new retry run (create), not a concurrent record edit
      operation: () => apiCall(`/api/data_sync/runs/${encodeURIComponent(row.id)}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromBeginning: true }),
      }, { fallback: null }),
      mutationPayload: { runId: row.id, fromBeginning: true },
      context: { operation: 'create', actionId: 'retry-sync-run-from-beginning', runId: row.id },
    })
    if (call.ok) {
      flash(t('data_sync.runs.detail.retrySuccess'), 'success')
      setReloadToken((token) => token + 1)
    } else {
      flash(buildRetryFailureMessage(call.result as RetryFailureBody | null, t), 'error')
    }
  }, [confirm, runMutation, t])

  /**
   * `RowActionItem.label` is rendered as the sole child of a fixed-width,
   * `whitespace-nowrap` button, so a label carrying the resume point overflows
   * the menu box. The resume point therefore lives only on the run detail page,
   * which has room to state it in full.
   */
  const buildRetryActions = React.useCallback((row: SyncRunRow) => {
    if (!canRunSync) return []
    if (!isRetryableRunStatus(row.status)) return []
    const actions = [{
      id: 'retry',
      label: row.status === 'cancelled'
        ? t('data_sync.dashboard.actions.resume', 'Resume')
        : t('data_sync.runs.detail.retry', 'Retry'),
      onSelect: () => { void handleRetry(row) },
    }]
    // Same adapter gating as the detail page, and the same fail-open default.
    // No explanatory footnote here: a row menu lists actions, it does not
    // explain an absent one — the detail page carries that sentence.
    const integration = options.find((option) => option.integrationId === row.integrationId)
    if (applicableStartControls(integration?.startControls, row.entityType).fullSync) {
      actions.push({
        id: 'retry-from-beginning',
        label: fromBeginningLabel(row.status, t),
        onSelect: () => { void handleRetryFromBeginning(row) },
      })
    }
    return actions
  }, [canRunSync, handleRetry, handleRetryFromBeginning, options, t])

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    const next: FilterValues = {}
    Object.entries(values).forEach(([key, value]) => {
      if (value !== undefined && value !== '') next[key] = value
    })
    setFilterValues(next)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const handleStartSync = React.useCallback(async () => {
    if (!selectedIntegration || !selectedEntityType) return

    const parameters = buildRunParametersPayload(runParameters, paramValues)
    // A control the adapter declared inapplicable is left out entirely, so the
    // request carries exactly what the rendered form shows — and an omitted
    // `batchSize` reaches the adapter's declared default rather than core's.
    const requestBody: Record<string, unknown> = {
      integrationId: selectedIntegration.integrationId,
      entityType: selectedEntityType,
      direction: selectedDirection,
    }
    if (startControls.batchSize) {
      const parsedBatchSize = Number.parseInt(batchSize, 10)
      if (!Number.isFinite(parsedBatchSize) || parsedBatchSize < 1 || parsedBatchSize > 1000) {
        flash(t('data_sync.dashboard.start.invalidBatchSize', 'Batch size must be between 1 and 1000.'), 'error')
        return
      }
      requestBody.batchSize = parsedBatchSize
    }
    if (startControls.fullSync) requestBody.fullSync = fullSync
    if (runParameters.length > 0) requestBody.parameters = parameters

    try {
      const call = await runMutation({
        // optimistic-lock-exempt: starts a new sync run (create), not a concurrent record edit
        operation: () => apiCall<{ id: string }>('/api/data_sync/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
        }, { fallback: null }),
        mutationPayload: requestBody,
        context: {
          operation: 'create',
          actionId: 'start-sync-run',
          integrationId: selectedIntegration.integrationId,
        },
      })

      if (!call.ok || !call.result?.id) {
        flash(buildRunFailureMessage(
          call.result as RunFailureBody | null,
          t('data_sync.dashboard.start.error', 'Failed to start sync run'),
          t,
        ), 'error')
        return
      }

      flash(t('data_sync.dashboard.start.success', 'Sync run started'), 'success')
      setReloadToken((token) => token + 1)
      router.push(`/backend/data-sync/runs/${encodeURIComponent(call.result.id)}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : t('data_sync.dashboard.start.error', 'Failed to start sync run')
      flash(message, 'error')
    }
  }, [batchSize, fullSync, paramValues, router, runMutation, runParameters, selectedDirection, selectedEntityType, selectedIntegration, startControls, t])

  const handleSaveSchedule = React.useCallback(async () => {
    if (!selectedIntegration || !selectedEntityType) return
    const scheduleValue = scheduleEditor.scheduleValue.trim()

    // The documented interval format is checked here so a value the scheduler
    // can never run never reaches the API; cron stays server-validated and
    // comes back through the same inline field error.
    const valueError = detectScheduleValueError(scheduleEditor.scheduleType, scheduleValue)
    if (valueError) {
      setScheduleValueError(valueError)
      return
    }

    setScheduleValueError(null)
    setIsSavingSchedule(true)
    try {
      const call = await runMutation({
        // Keyed upsert (POST). When the editor holds an existing schedule's
        // `updatedAt`, the lock header version-checks the resolved row on the
        // server; a brand-new schedule has a null `updatedAt`, so the header is
        // empty and the create path stays unaffected.
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(scheduleEditor.updatedAt),
          () => apiCall<SyncScheduleRecord>('/api/data_sync/schedules', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              integrationId: selectedIntegration.integrationId,
              entityType: selectedEntityType,
              direction: selectedDirection,
              scheduleType: scheduleEditor.scheduleType,
              scheduleValue,
              timezone: scheduleEditor.timezone.trim() || resolveDisplayTimeZone(),
              fullSync: scheduleEditor.fullSync,
              isEnabled: scheduleEditor.isEnabled,
            }),
          }, { fallback: null }),
        ),
        mutationPayload: {
          integrationId: selectedIntegration.integrationId,
          entityType: selectedEntityType,
          direction: selectedDirection,
          scheduleType: scheduleEditor.scheduleType,
          scheduleValue,
          timezone: scheduleEditor.timezone.trim() || resolveDisplayTimeZone(),
          fullSync: scheduleEditor.fullSync,
          isEnabled: scheduleEditor.isEnabled,
        },
        context: {
          operation: 'update',
          actionId: 'save-sync-schedule',
          integrationId: selectedIntegration.integrationId,
        },
      })

      if (!call.ok || !call.result) {
        if (hasScheduleValueFieldError(call.result)) {
          setScheduleValueError('format')
          return
        }
        const conflictError = Object.assign(
          new Error((call.result as { error?: string } | null)?.error ?? t('data_sync.dashboard.schedule.error', 'Failed to save recurring schedule')),
          {
            status: call.status,
            ...(call.result && typeof call.result === 'object' ? call.result : {}),
          },
        )
        if (surfaceRecordConflict(conflictError, t)) {
          return
        }
        flash((call.result as { error?: string } | null)?.error ?? t('data_sync.dashboard.schedule.error', 'Failed to save recurring schedule'), 'error')
        return
      }

      setScheduleEditor({
        id: call.result.id,
        scheduleType: call.result.scheduleType,
        scheduleValue: call.result.scheduleValue,
        timezone: call.result.timezone,
        fullSync: call.result.fullSync,
        isEnabled: call.result.isEnabled,
        lastRunAt: call.result.lastRunAt,
        updatedAt: call.result.updatedAt ?? null,
      })
      flash(t('data_sync.dashboard.schedule.success', 'Recurring schedule saved'), 'success')
    } catch (error) {
      const message = error instanceof Error ? error.message : t('data_sync.dashboard.schedule.error', 'Failed to save recurring schedule')
      flash(message, 'error')
    } finally {
      setIsSavingSchedule(false)
    }
  }, [runMutation, scheduleEditor, selectedDirection, selectedEntityType, selectedIntegration, t])

  const handleDeleteSchedule = React.useCallback(async () => {
    if (!scheduleEditor.id) return

    setIsDeletingSchedule(true)
    try {
      const call = await runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(scheduleEditor.updatedAt),
          () => apiCall(`/api/data_sync/schedules/${encodeURIComponent(scheduleEditor.id as string)}`, {
            method: 'DELETE',
          }, { fallback: null }),
        ),
        mutationPayload: {
          scheduleId: scheduleEditor.id,
        },
        context: {
          operation: 'delete',
          actionId: 'delete-sync-schedule',
        },
      })

      if (!call.ok) {
        flash((call.result as { error?: string } | null)?.error ?? t('data_sync.dashboard.schedule.deleteError', 'Failed to remove recurring schedule'), 'error')
        return
      }

      setScheduleEditor(buildDefaultScheduleState(selectedEntityType))
      flash(t('data_sync.dashboard.schedule.deleteSuccess', 'Recurring schedule removed'), 'success')
    } catch (error) {
      const message = error instanceof Error ? error.message : t('data_sync.dashboard.schedule.deleteError', 'Failed to remove recurring schedule')
      flash(message, 'error')
    } finally {
      setIsDeletingSchedule(false)
    }
  }, [runMutation, scheduleEditor.id, scheduleEditor.updatedAt, selectedEntityType, t])

  const filters: FilterDef[] = [
    {
      id: 'status',
      type: 'select',
      label: t('data_sync.dashboard.filters.status'),
      options: [
        { label: t('data_sync.dashboard.filters.allStatuses'), value: '' },
        { label: t('data_sync.dashboard.status.pending'), value: 'pending' },
        { label: t('data_sync.dashboard.status.running'), value: 'running' },
        { label: t('data_sync.dashboard.status.completed'), value: 'completed' },
        { label: t('data_sync.dashboard.status.failed'), value: 'failed' },
        { label: t('data_sync.dashboard.status.cancelled'), value: 'cancelled' },
      ],
    },
    {
      id: 'direction',
      type: 'select',
      label: t('data_sync.dashboard.columns.direction'),
      options: [
        { label: t('data_sync.dashboard.filters.allDirections'), value: '' },
        { label: t('data_sync.dashboard.direction.import'), value: 'import' },
        { label: t('data_sync.dashboard.direction.export'), value: 'export' },
      ],
    },
  ]

  const columns = React.useMemo<ColumnDef<SyncRunRow>[]>(() => [
    {
      accessorKey: 'integrationId',
      header: t('data_sync.dashboard.columns.integration'),
      cell: ({ row }) => <span className="font-medium text-sm">{row.original.integrationId}</span>,
    },
    {
      accessorKey: 'entityType',
      header: t('data_sync.dashboard.columns.entityType'),
    },
    {
      accessorKey: 'direction',
      header: t('data_sync.dashboard.columns.direction'),
      cell: ({ row }) => (
        <Badge variant="outline">
          {t(`data_sync.dashboard.direction.${row.original.direction}`)}
        </Badge>
      ),
    },
    {
      accessorKey: 'status',
      header: t('data_sync.dashboard.columns.status'),
      cell: ({ row }) => (
        <StatusBadge variant={getSyncRunStatusVariant(row.original.status)}>
          {t(`data_sync.dashboard.status.${row.original.status}`)}
        </StatusBadge>
      ),
    },
    {
      accessorKey: 'createdCount',
      header: t('data_sync.dashboard.columns.created'),
    },
    {
      accessorKey: 'updatedCount',
      header: t('data_sync.dashboard.columns.updated'),
    },
    {
      accessorKey: 'failedCount',
      header: t('data_sync.dashboard.columns.failed'),
    },
    {
      accessorKey: 'createdAt',
      header: t('data_sync.dashboard.columns.createdAt'),
      cell: ({ row }) => formatDisplayDateTime(row.original.createdAt, locale),
    },
  ], [t, locale])

  const canStartSelectedIntegration = Boolean(
    canRunSync
    && selectedIntegration
    && selectedEntityType
    && selectedIntegration.isEnabled
    && selectedIntegration.canStartRun !== false
    && selectedIntegration.hasCredentials,
  )
  const hasSavedSchedule = Boolean(scheduleEditor.id)
  // One expression for all seven schedule controls: the duplication is what let
  // the two buttons drift out of the feature gate.
  const scheduleControlsDisabled = !canConfigureSync || isLoadingSchedule || isSavingSchedule || isDeletingSchedule
  const selectedEntityLabel = selectedEntityType ? formatEntityTypeLabel(selectedEntityType) : t('data_sync.dashboard.columns.entityType')
  const integrationStateVariant = getSyncSummaryVariant(selectedIntegration?.isEnabled ? 'enabled' : 'disabled')
  const credentialsVariant = getSyncSummaryVariant(selectedIntegration?.hasCredentials ? 'ready' : 'missing')
  const scheduleVariant = getSyncSummaryVariant(
    hasSavedSchedule
      ? (scheduleEditor.isEnabled ? 'scheduled' : 'paused')
      : 'none',
  )

  return (
    <Page>
      {ConfirmDialogElement}
      <PageBody className="space-y-6">
        <Card>
          <CardHeader className="space-y-4">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-widest text-muted-foreground">
                  <Repeat className="size-4" />
                  <span>{t('data_sync.dashboard.start.eyebrow', 'Run once or keep it recurring')}</span>
                </div>
                <div className="space-y-1">
                  <CardTitle>{t('data_sync.dashboard.start.title', 'Start or schedule a sync')}</CardTitle>
                  <p className="max-w-3xl text-sm text-muted-foreground">
                    {t('data_sync.dashboard.start.description', 'Pick a sync target, launch an ad-hoc run, or save a recurring schedule for the same entity and direction from this page.')}
                  </p>
                </div>
              </div>
              {selectedIntegration ? (
                <Button asChild variant="outline">
                  <Link href={selectedIntegration.settingsPath}>
                    <Settings2 className="mr-2 size-4" />
                    {t('integrations.marketplace.configure')}
                  </Link>
                </Button>
              ) : null}
            </div>

            {selectedIntegration ? (
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline" className="gap-1.5">
                  <PlugZap className="size-3.5" />
                  {selectedIntegration.title}
                </Badge>
                <Badge variant="outline" className="gap-1.5">
                  <ArrowRightLeft className="size-3.5" />
                  {t(`data_sync.dashboard.direction.${selectedDirection}`)}
                </Badge>
                <Badge variant={integrationStateVariant} className="gap-1.5">
                  <ShieldCheck className="size-3.5" />
                  {selectedIntegration.isEnabled
                    ? t('data_sync.dashboard.start.status.enabled', 'Integration enabled')
                    : t('data_sync.dashboard.start.status.disabled', 'Integration disabled')}
                </Badge>
                <Badge variant={credentialsVariant} className="gap-1.5">
                  <PlugZap className="size-3.5" />
                  {selectedIntegration.hasCredentials
                    ? t('data_sync.dashboard.start.status.credentialsReady', 'Credentials ready')
                    : t('data_sync.dashboard.start.status.credentialsMissing', 'Credentials missing')}
                </Badge>
                <Badge variant={scheduleVariant} className="gap-1.5">
                  <CalendarClock className="size-3.5" />
                  {hasSavedSchedule
                    ? (scheduleEditor.isEnabled
                      ? t('data_sync.dashboard.schedule.status.enabled', 'Recurring schedule active')
                      : t('data_sync.dashboard.schedule.status.disabled', 'Recurring schedule paused'))
                    : t('data_sync.dashboard.schedule.status.none', 'No recurring schedule')}
                </Badge>
              </div>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-6">
            {seedSource ? (
              <Alert status="information">
                <AlertDescription className="space-y-1">
                  <p>
                    {t('data_sync.dashboard.start.seededFrom', 'Integration, entity type, direction and run parameters copied from {integration} — {entityType}. Batch size and full sync are at their defaults: a past run does not record them.', {
                      integration: seedSource.integrationId,
                      entityType: seedSource.entityType,
                    })}
                  </p>
                  {seedSource.droppedKeys.length > 0 ? (
                    <p>
                      {t(
                        seedSource.droppedKeys.length === 1
                          ? 'data_sync.dashboard.start.seededDropped'
                          : 'data_sync.dashboard.start.seededDroppedPlural',
                        seedSource.droppedKeys.length === 1
                          ? 'One stored parameter was not carried over: {keys} is no longer declared by {integration}.'
                          : 'Some stored parameters were not carried over: {keys} are no longer declared by {integration}.',
                        { keys: seedSource.droppedKeys.join(', '), integration: seedSource.integrationId },
                      )}
                    </p>
                  ) : null}
                </AlertDescription>
              </Alert>
            ) : null}
            <div className="grid gap-4 xl:grid-cols-3">
              <div className="space-y-2 xl:col-span-1">
                <Label className="flex items-center gap-2 text-sm font-medium">
                  <PlugZap className="size-4 text-muted-foreground" />
                  <span>{t('data_sync.dashboard.columns.integration')}</span>
                </Label>
                <Select
                  value={selectedIntegrationId || undefined}
                  onValueChange={(value) => { retireSeed(); setSelectedIntegrationId(value ?? '') }}
                  disabled={isLoadingOptions || options.length === 0}
                >
                  <SelectTrigger size="lg">
                    <SelectValue
                      placeholder={
                        options.length === 0
                          ? t('integrations.marketplace.noResults', 'No integrations found')
                          : undefined
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {options.map((item) => (
                      <SelectItem key={item.integrationId} value={item.integrationId}>
                        {item.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label className="flex items-center gap-2 text-sm font-medium">
                  <Boxes className="size-4 text-muted-foreground" />
                  <span>{t('data_sync.dashboard.columns.entityType')}</span>
                </Label>
                <Select
                  value={selectedEntityType || undefined}
                  onValueChange={(value) => { retireSeed(); setSelectedEntityType(value ?? '') }}
                  disabled={entityOptions.length === 0}
                >
                  <SelectTrigger size="lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {entityOptions.map((entityType) => (
                      <SelectItem key={entityType} value={entityType}>
                        {formatEntityTypeLabel(entityType)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label className="flex items-center gap-2 text-sm font-medium">
                  <ArrowRightLeft className="size-4 text-muted-foreground" />
                  <span>{t('data_sync.dashboard.columns.direction')}</span>
                </Label>
                <Select
                  value={selectedDirection}
                  onValueChange={(value) => { retireSeed(); setSelectedDirection(value === 'export' ? 'export' : 'import') }}
                  disabled={selectedIntegration?.direction !== 'bidirectional'}
                >
                  <SelectTrigger size="lg">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="import">{t('data_sync.dashboard.direction.import')}</SelectItem>
                    {(selectedIntegration?.direction === 'bidirectional' || selectedIntegration?.direction === 'export') ? (
                      <SelectItem value="export">{t('data_sync.dashboard.direction.export')}</SelectItem>
                    ) : null}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {selectedIntegration?.description ? (
              <p className="text-sm text-muted-foreground">{selectedIntegration.description}</p>
            ) : null}

            <div className="grid gap-4 xl:grid-cols-2">
              <div className="rounded-xl border bg-muted/30 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <Play className="size-4 text-primary" />
                      <h3 className="text-sm font-semibold">{t('data_sync.dashboard.start.runNowTitle', 'Run once now')}</h3>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {startControls.batchSize && startControls.fullSync
                        ? t('data_sync.dashboard.start.runNowDescription', 'Use this for the next immediate sync. Batch size and full-sync mode apply only to this manual run.')
                        : t('data_sync.dashboard.start.runNowDescriptionScoped', 'Use this for the next immediate sync. Anything set here applies only to this manual run.')}
                    </p>
                  </div>
                  <Badge variant="outline">{selectedEntityLabel}</Badge>
                </div>

                <Separator className="my-4" />

                {startControls.batchSize || startControls.fullSync ? (
                  <div className={cn('grid gap-4', startControlsGridClass(startControls))}>
                    {startControls.batchSize ? (
                      <div className="space-y-2">
                        <Label className="flex items-center gap-2 text-sm font-medium">
                          <Gauge className="size-4 text-muted-foreground" />
                          <span>{t('data_sync.dashboard.start.batchSize', 'Batch size')}</span>
                        </Label>
                        <Input
                          value={batchSize}
                          onChange={(event) => setBatchSize(event.target.value)}
                          inputMode="numeric"
                        />
                      </div>
                    ) : null}
                    {startControls.fullSync ? (
                      <div className="rounded-lg border bg-background p-3">
                        <div className="flex items-center justify-between gap-3">
                          <div className="space-y-1">
                            <Label className="text-sm font-medium">{t('data_sync.dashboard.start.fullSync', 'Run as full sync')}</Label>
                            <p className="text-xs text-muted-foreground">
                              {t('data_sync.dashboard.start.fullSyncHelp', 'Ignore the saved cursor and process the entire source again for this run.')}
                            </p>
                          </div>
                          <Switch checked={fullSync} onCheckedChange={setFullSync} />
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {runParameters.length > 0 ? (
                  <div className="mt-4 space-y-3">
                    <div className="flex items-center gap-2">
                      <Settings2 className="size-4 text-muted-foreground" />
                      <h4 className="text-sm font-semibold">
                        {t('data_sync.dashboard.start.parameters', 'Run parameters')}
                      </h4>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t('data_sync.dashboard.start.parametersHelp', 'Optional values this integration accepts for the manual run.')}
                    </p>
                    <RunParameterFields
                      params={runParameters}
                      values={paramValues}
                      onChange={updateParamValue}
                    />
                  </div>
                ) : null}

                <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                  <p className="text-xs text-muted-foreground">
                    {t('data_sync.dashboard.start.runNowFootnote', 'Manual runs show progress immediately and land on the run detail page after launch.')}
                  </p>
                  <Button
                    type="button"
                    onClick={() => void handleStartSync()}
                    disabled={!canStartSelectedIntegration}
                  >
                    <Play className="mr-2 size-4" />
                    {t('data_sync.dashboard.start.submit', 'Start sync')}
                  </Button>
                </div>
              </div>

              <div className="rounded-xl border bg-muted/30 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <CalendarClock className="size-4 text-primary" />
                      <h3 className="text-sm font-semibold">{t('data_sync.dashboard.schedule.title', 'Recurring schedule')}</h3>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {t('data_sync.dashboard.schedule.description', 'Save a repeating schedule for the selected integration, entity, and direction without leaving this dashboard.')}
                    </p>
                  </div>
                  <Badge variant="outline">
                    {hasSavedSchedule
                      ? (scheduleEditor.isEnabled
                        ? t('data_sync.dashboard.schedule.status.shortEnabled', 'Scheduled')
                        : t('data_sync.dashboard.schedule.status.shortDisabled', 'Paused'))
                      : t('data_sync.dashboard.schedule.status.shortNone', 'One-time only')}
                  </Badge>
                </div>

                <Separator className="my-4" />

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label className="flex items-center gap-2 text-sm font-medium">
                      <Clock3 className="size-4 text-muted-foreground" />
                      <span>{t('data_sync.dashboard.schedule.type', 'Schedule type')}</span>
                    </Label>
                    <Select
                      value={scheduleEditor.scheduleType}
                      onValueChange={(value) => updateScheduleEditor({
                        scheduleType: value === 'cron' ? 'cron' : 'interval',
                      })}
                      disabled={scheduleControlsDisabled || !selectedIntegration || !selectedEntityType}
                    >
                      <SelectTrigger size="lg">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="interval">{t('data_sync.dashboard.schedule.interval', 'Interval')}</SelectItem>
                        <SelectItem value="cron">{t('data_sync.dashboard.schedule.cron', 'Cron')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label className="flex items-center gap-2 text-sm font-medium">
                      <CalendarClock className="size-4 text-muted-foreground" />
                      <span>
                        {scheduleEditor.scheduleType === 'cron'
                          ? t('data_sync.dashboard.schedule.cronValue', 'Cron expression')
                          : t('data_sync.dashboard.schedule.intervalValue', 'Interval')}
                      </span>
                    </Label>
                    <Input
                      value={scheduleEditor.scheduleValue}
                      onChange={(event) => updateScheduleEditor({ scheduleValue: event.target.value })}
                      disabled={scheduleControlsDisabled || !selectedIntegration || !selectedEntityType}
                      placeholder={scheduleEditor.scheduleType === 'cron' ? '0 * * * *' : '1h'}
                      aria-invalid={scheduleValueError ? true : undefined}
                      aria-describedby={scheduleValueError ? SCHEDULE_VALUE_ERROR_ID : undefined}
                    />
                    {scheduleValueError ? (
                      <p id={SCHEDULE_VALUE_ERROR_ID} className="text-xs text-status-error-text">
                        {scheduleValueErrorMessage}
                      </p>
                    ) : null}
                    <p className="text-xs text-muted-foreground">
                      {scheduleEditor.scheduleType === 'cron'
                        ? t('data_sync.dashboard.schedule.cronHelp', 'Example: `0 * * * *` runs at the start of every hour.')
                        : t('data_sync.dashboard.schedule.intervalHelp', 'Example: `1h`, `6h`, or `24h` for repeating intervals.')}
                    </p>
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <Label className="flex items-center gap-2 text-sm font-medium">
                      <Clock3 className="size-4 text-muted-foreground" />
                      <span>{t('data_sync.dashboard.schedule.timezone', 'Timezone')}</span>
                    </Label>
                    <Input
                      value={scheduleEditor.timezone}
                      onChange={(event) => updateScheduleEditor({ timezone: event.target.value })}
                      disabled={scheduleControlsDisabled || !selectedIntegration || !selectedEntityType}
                    />
                  </div>
                </div>

                <div className="mt-4 grid gap-3">
                  <div className="rounded-lg border bg-background p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="space-y-1">
                        <Label className="text-sm font-medium">{t('data_sync.dashboard.schedule.fullSync', 'Run scheduled jobs as full sync')}</Label>
                        <p className="text-xs text-muted-foreground">
                          {t('data_sync.dashboard.schedule.fullSyncHelp', 'When enabled, every recurring run starts from the beginning instead of the saved cursor.')}
                        </p>
                      </div>
                      <Switch
                        checked={scheduleEditor.fullSync}
                        onCheckedChange={(checked) => updateScheduleEditor({ fullSync: checked })}
                        disabled={scheduleControlsDisabled || !selectedIntegration || !selectedEntityType}
                      />
                    </div>
                  </div>
                  <div className="rounded-lg border bg-background p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="space-y-1">
                        <Label className="text-sm font-medium">{t('data_sync.dashboard.schedule.enabled', 'Schedule enabled')}</Label>
                        <p className="text-xs text-muted-foreground">
                          {t('data_sync.dashboard.schedule.enabledHelp', 'Pause the recurring job without deleting the schedule definition.')}
                        </p>
                      </div>
                      <Switch
                        checked={scheduleEditor.isEnabled}
                        onCheckedChange={(checked) => updateScheduleEditor({ isEnabled: checked })}
                        disabled={scheduleControlsDisabled || !selectedIntegration || !selectedEntityType}
                      />
                    </div>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1 text-xs text-muted-foreground">
                    <div>
                      {hasSavedSchedule
                        ? (scheduleEditor.lastRunAt
                          ? t('data_sync.dashboard.schedule.lastRun', 'Last scheduled run: {value}', {
                              value: formatDisplayDateTime(scheduleEditor.lastRunAt, locale) ?? scheduleEditor.lastRunAt,
                            })
                          : t('data_sync.dashboard.schedule.neverRun', 'Saved, but no scheduled execution has completed yet.'))
                        : t('data_sync.dashboard.schedule.none', 'No recurring schedule saved for this target yet.')}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void handleDeleteSchedule()}
                      disabled={scheduleControlsDisabled || !hasSavedSchedule}
                    >
                      {isDeletingSchedule
                        ? t('data_sync.dashboard.schedule.deleting', 'Removing...')
                        : t('data_sync.dashboard.schedule.delete', 'Remove schedule')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void handleSaveSchedule()}
                      disabled={scheduleControlsDisabled || !selectedIntegration || !selectedEntityType}
                    >
                      <CalendarClock className="mr-2 size-4" />
                      {isSavingSchedule
                        ? t('data_sync.dashboard.schedule.saving', 'Saving...')
                        : t('data_sync.dashboard.schedule.save', 'Save recurring schedule')}
                    </Button>
                  </div>
                </div>
              </div>
            </div>

            {selectedIntegration && !selectedIntegration.isEnabled ? (
              <Alert status="warning">
                <AlertDescription>
                  {t('integrations.detail.state.disabled', 'This integration is disabled. Enable it on the integration settings page before starting a sync.')}
                </AlertDescription>
              </Alert>
            ) : null}
            {selectedIntegration && !selectedIntegration.hasCredentials ? (
              <Alert status="warning">
                <AlertDescription>
                  {t('integrations.detail.credentials.notConfigured', 'Credentials are not configured yet. Save the integration credentials before starting a sync.')}
                </AlertDescription>
              </Alert>
            ) : null}
            {selectedIntegration && selectedIntegration.canStartRun === false ? (
              <Alert status="information">
                <AlertDescription>
                  {t('data_sync.dashboard.start.providerManaged', 'This integration starts sync runs from its own setup flow. Open the integration settings page to continue.')}
                </AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
        </Card>

        <DataTable
          stickyActionsColumn
          title={t('data_sync.dashboard.title')}
          titleHeadingLevel={1}
          columns={columns}
          data={rows}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          searchValue={search}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          searchPlaceholder={t('data_sync.dashboard.searchPlaceholder')}
          perspective={{ tableId: extensionPoints.hosts.runsTable.tableId }}
          onRowClick={(row) => {
            router.push(`/backend/data-sync/runs/${encodeURIComponent(row.id)}`)
          }}
          rowActions={(row) => (
            <RowActions items={[
              {
                id: 'view',
                label: t('data_sync.dashboard.actions.view'),
                onSelect: () => { router.push(`/backend/data-sync/runs/${encodeURIComponent(row.id)}`) },
              },
              ...(canRunSync && row.status === 'running' ? [{
                id: 'cancel',
                label: t('data_sync.runs.detail.cancel'),
                destructive: true,
                onSelect: () => { void handleCancel(row) },
              }] : []),
              ...buildRetryActions(row),
              // Completed only: on a failed run this differs from the
              // from-scratch retry solely in offering an edit step, which does
              // not earn a second near-identical item.
              ...(canRunSync && row.status === 'completed' ? [{
                id: 'run-again',
                label: t('data_sync.dashboard.actions.runAgain', 'Run again…'),
                onSelect: () => {
                  const params = new URLSearchParams(searchQueryRef.current)
                  params.set('from', row.id)
                  router.push(`/backend/data-sync?${params.toString()}`, { scroll: false })
                },
              }] : []),
            ]} />
          )}
          pagination={{ page, pageSize: 20, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={isLoading}
        />
      </PageBody>
    </Page>
  )
}
