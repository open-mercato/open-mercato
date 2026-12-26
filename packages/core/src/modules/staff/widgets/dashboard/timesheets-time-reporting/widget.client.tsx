"use client"

import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useActiveTimesheetTimer } from '../../../lib/timesheets-ui/useActiveTimesheetTimer'
import { useTimesheetPreference } from '../../../lib/timesheets-ui/useTimesheetPreference'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { startTimerEntry } from '../../../lib/timesheets-ui/startTimer'
import { resolveTimerActionError } from '../../../lib/timesheets-ui/timerErrors'
import { DEFAULT_SETTINGS, hydrateSettings, type TimeReportingSettings } from './config'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { todayIso } from '../../../lib/time-tracking-ui/timesheetPeriod'

const logger = createLogger('staff')

type ProjectOption = { id: string; name: string; code: string | null }

const TIMER_WIDGET_MUTATION_CONTEXT_ID = 'staff-timesheets-time-reporting-widget'

// No record-lock resource on these one-shot writes, for the same reason as the
// TimerBar's (#8236): it would open a record-lock editing session nothing here
// heartbeats, releases or resolves. The server still guards every write.
type TimerWidgetMutationContext = {
  formId: string
  staffMemberId: string
  action: 'timer-create' | 'timer-start' | 'timer-stop'
  retryLastMutation: () => Promise<boolean>
}

function formatElapsed(startedAt: string): string {
  const elapsed = Math.max(0, Date.now() - new Date(startedAt).getTime())
  const totalSeconds = Math.floor(elapsed / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

const TimeReportingWidget: React.FC<DashboardWidgetComponentProps<TimeReportingSettings>> = props => {
  const scopeVersion = useOrganizationScopeVersion()
  return <ScopedTimeReportingWidget key={scopeVersion} {...props} />
}

const ScopedTimeReportingWidget: React.FC<DashboardWidgetComponentProps<TimeReportingSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation<TimerWidgetMutationContext>({
    contextId: TIMER_WIDGET_MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const hydrated = React.useMemo(() => hydrateSettings(settings), [settings])

  const [projects, setProjects] = React.useState<ProjectOption[]>([])
  // Seeded asynchronously — see the seed effect below. Initialising from
  // `hydrated.lastProjectId` here would keep the legacy per-widget memory as the
  // source of truth and defeat the point of the shared preference.
  const [selectedProjectId, setSelectedProjectId] = React.useState<string | null>(null)
  const [notes, setNotes] = React.useState('')
  const [elapsed, setElapsed] = React.useState('00:00:00')
  const [loading, setLoading] = React.useState(true)
  const [actionLoading, setActionLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const didLoadRef = React.useRef(false)
  const hasSeededRef = React.useRef(false)
  const activeTimer = useActiveTimesheetTimer()
  const {
    staffMemberId,
    entryId: activeEntryId,
    running: timerRunning,
    startedAt: timerStartedAt,
    projectId: activeProjectId,
    projectName: activeProjectName,
    isLoading: activeTimerLoading,
    error: activeTimerError,
    refresh: refreshActiveTimer,
  } = activeTimer
  const preference = useTimesheetPreference(staffMemberId)
  const {
    lastProjectId: sharedLastProjectId,
    isLoading: preferenceLoading,
    error: preferenceError,
    save: savePreference,
  } = preference

  const loadState = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      // Load assigned projects
      const assignmentsRes = await readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
        '/api/staff/timesheets/my-projects?pageSize=100',
        undefined,
        { errorMessage: '', fallback: { items: [] } },
      )
      const assignmentItems = Array.isArray(assignmentsRes.items) ? assignmentsRes.items : []
      const projectIds = assignmentItems
        .map((item) => String(item.time_project_id ?? item.timeProjectId ?? ''))
        .filter((id) => id.length > 0)

      if (projectIds.length > 0) {
        const projectsRes = await readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
          `/api/staff/timesheets/time-projects?ids=${projectIds.join(',')}&pageSize=100`,
          undefined,
          { errorMessage: '', fallback: { items: [] } },
        )
        const items = Array.isArray(projectsRes.items) ? projectsRes.items : []
        setProjects(items.map((item) => ({
          id: String(item.id ?? ''),
          name: String(item.name ?? ''),
          code: typeof item.code === 'string' ? item.code : null,
        })))
      } else {
        setProjects([])
      }

    } catch (err) {
      logger.error('staff.timesheets.timeReporting.load', { err })
      setError(t('staff.timesheets.widgets.timeReporting.error', 'Failed to load timer state'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [onRefreshStateChange, t])

  React.useEffect(() => {
    if (!didLoadRef.current) {
      didLoadRef.current = true
      void loadState()
      return
    }
    void Promise.allSettled([loadState(), refreshActiveTimer()])
  }, [loadState, refreshActiveTimer, refreshToken])

  // Seed the picker from the shared preference, falling back to the legacy
  // per-widget setting.
  //
  // The settings used to arrive as props, so the seed could run synchronously in
  // the `useState` initialiser. A fetched preference reintroduces the race the
  // TimerBar solves the same way: wait for the sources to settle, seed at most
  // once per mount, and only while the selection is still null — a deliberate
  // `<select>` change always beats a late-arriving fetch.
  React.useEffect(() => {
    if (hasSeededRef.current) return
    if (loading || activeTimerLoading) return
    // A failed active-timer lookup leaves `staffMemberId` null even though the
    // query has stopped loading. Seeding here would skip the preference wait
    // below, latch the ref on the legacy value, and lock the shared preference
    // out for the rest of the mount once the query recovers on its next
    // interval. An unresolved member id is "not settled yet", not "no member".
    if (activeTimerError) return
    if (projects.length === 0) return
    if (selectedProjectId !== null) return
    // Genuinely no staff member: nothing is coming from the shared store, so the
    // legacy setting is the only memory available.
    if (staffMemberId && preferenceLoading) return
    // Same guard the TimerBar applies, for the same reason: a failed fetch settles
    // with `lastProjectId: null`, so falling through to the legacy value here would
    // latch it for the rest of the mount even after the query recovers. The stakes
    // are higher on this surface than the symmetry suggests — the TimerBar writes
    // only the shared store, so a member who starts timers from the timesheets page
    // has a legacy value that is legitimately stale, and preselecting it invites the
    // wrong project to be started. An unresolved preference is "not settled yet",
    // not "no preference"; the honest state is no seed, which costs one click.
    if (staffMemberId && preferenceError) return

    hasSeededRef.current = true
    // Read-through fallback: the shared store wins, the legacy setting covers
    // members whose only memory predates it, and the next successful start
    // writes that value through so the row self-heals.
    const candidate = sharedLastProjectId ?? hydrated.lastProjectId
    // An id the `<select>` cannot display would render a blank selection with an
    // enabled Start button — strictly worse than no seed.
    if (candidate && projects.some((project) => project.id === candidate)) {
      setSelectedProjectId(candidate)
    }
  }, [
    loading,
    activeTimerLoading,
    activeTimerError,
    projects,
    selectedProjectId,
    staffMemberId,
    preferenceLoading,
    preferenceError,
    sharedLastProjectId,
    hydrated.lastProjectId,
  ])

  // Tick elapsed time
  React.useEffect(() => {
    if (!timerRunning || !timerStartedAt) {
      setElapsed('00:00:00')
      return
    }
    const tick = () => setElapsed(formatElapsed(timerStartedAt))
    tick()
    const interval = setInterval(tick, 1000)
    return () => clearInterval(interval)
  }, [timerRunning, timerStartedAt])

  const handleStart = React.useCallback(async () => {
    if (!selectedProjectId || !staffMemberId) return
    if (timerRunning) return
    setActionLoading(true)
    try {
      const today = todayIso()
      // Single atomic create+start request (issue #3311): a partial failure can
      // no longer leave an orphaned, unstarted timer entry, and a rejected start
      // now surfaces here instead of being silently ignored. The call is routed
      // through the mutation guard (issue #3308) so global injection modules can
      // run onBeforeSave/onAfterSave and surface conflicts consistently.
      const startPayload = {
        staffMemberId,
        timeProjectId: selectedProjectId,
        date: today,
        notes: notes.trim() || null,
      }
      await runMutation({
        operation: () => startTimerEntry(startPayload),
        context: {
          formId: TIMER_WIDGET_MUTATION_CONTEXT_ID,
          staffMemberId,
          action: 'timer-start',
          retryLastMutation,
        },
        mutationPayload: startPayload,
      })

      // Dual write for the deprecation window: the shared preference is the new
      // source of truth, and the legacy widget setting keeps being written so a
      // rollback does not lose the member's default (see `UPGRADE_NOTES.md`).
      onSettingsChange({ ...hydrated, lastProjectId: selectedProjectId })
      // Non-blocking and non-surfacing: the timer is already running, so a failed
      // preference write must not fail the start. The next start corrects it.
      void savePreference(selectedProjectId).catch((prefErr: unknown) => {
        logger.warn('staff.timesheets.timeReporting.preferenceWriteFailed', { err: prefErr })
      })
      await refreshActiveTimer()
    } catch (err) {
      logger.error('staff.timesheets.timeReporting.start', { err })
      setError(resolveTimerActionError(err, t('staff.timesheets.widgets.timeReporting.startError', 'Failed to start timer')))
    } finally {
      setActionLoading(false)
    }
  }, [selectedProjectId, staffMemberId, timerRunning, notes, runMutation, retryLastMutation, hydrated, onSettingsChange, savePreference, refreshActiveTimer, t])

  const handleStop = React.useCallback(async () => {
    if (!activeEntryId || !staffMemberId) return
    setActionLoading(true)
    try {
      const stopPayload = {
        id: activeEntryId,
        action: 'timer-stop',
        staffMemberId,
      }
      await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(buildOptimisticLockHeader(activeTimer.updatedAt), () =>
            apiCallOrThrow(`/api/staff/timesheets/time-entries/${activeEntryId}/timer-stop`, { method: 'POST' }),
          ),
        context: {
          formId: TIMER_WIDGET_MUTATION_CONTEXT_ID,
          staffMemberId,
          action: 'timer-stop',
          retryLastMutation,
        },
        mutationPayload: stopPayload,
      })
      await refreshActiveTimer()
    } catch (err) {
      if (surfaceRecordConflict(err, t)) return
      logger.error('staff.timesheets.timeReporting.stop', { err })
      setError(resolveTimerActionError(err, t('staff.timesheets.widgets.timeReporting.stopError', 'Failed to stop timer')))
    } finally {
      setActionLoading(false)
    }
  }, [activeEntryId, activeTimer.updatedAt, staffMemberId, runMutation, retryLastMutation, refreshActiveTimer, t])

  if (mode === 'settings') {
    return (
      <div className="space-y-2 text-sm">
        <p className="text-muted-foreground">
          {t('staff.timesheets.widgets.timeReporting.settings.description', 'No additional settings. Select a project and start tracking from the widget.')}
        </p>
      </div>
    )
  }

  if (loading || activeTimerLoading) {
    return (
      <div className="flex h-full items-center justify-center py-8">
        <p className="text-sm text-muted-foreground">{t('staff.timesheets.widgets.timeReporting.loading', 'Loading...')}</p>
      </div>
    )
  }

  if (error || activeTimerError) {
    return (
      <div className="flex h-full items-center justify-center py-8">
        <p role="alert" className="text-sm text-destructive">
          {error ?? t('staff.timesheets.widgets.timeReporting.error', 'Failed to load timer state')}
        </p>
      </div>
    )
  }

  if (!timerRunning && projects.length === 0) {
    return (
      <div className="flex h-full items-center justify-center py-8">
        <p className="text-sm text-muted-foreground">
          {t('staff.timesheets.widgets.timeReporting.noProjects', 'No projects assigned.')}
        </p>
      </div>
    )
  }

  // Timer is running
  if (timerRunning) {
    const runningProject = projects.find((p) => p.id === activeProjectId)
    return (
      <div className="space-y-3">
        <div className="text-sm text-muted-foreground">
          {runningProject?.name ?? activeProjectName ?? t('staff.timesheets.widgets.timeReporting.unknownProject', 'Unknown project')}
        </div>
        <div className="text-center">
          <p className="font-mono text-3xl font-bold tabular-nums">{elapsed}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t('staff.timesheets.widgets.timeReporting.running', 'Timer running')}
          </p>
        </div>
        <Button
          type="button"
          variant="destructive"
          className="w-full"
          onClick={handleStop}
          disabled={actionLoading}
        >
          {t('staff.timesheets.widgets.timeReporting.stop', 'Stop Timer')}
        </Button>
      </div>
    )
  }

  // Timer not running — show start form
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="timer-project">
          {t('staff.timesheets.widgets.timeReporting.project', 'Project')}
        </label>
        <select
          id="timer-project"
          className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          value={selectedProjectId ?? ''}
          onChange={(e) => setSelectedProjectId(e.target.value || null)}
        >
          <option value="">{t('staff.timesheets.widgets.timeReporting.selectProject', 'Select project...')}</option>
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}{project.code ? ` (${project.code})` : ''}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <label className="text-xs font-medium text-muted-foreground" htmlFor="timer-notes">
          {t('staff.timesheets.widgets.timeReporting.taskNote', 'Task / Note')}
        </label>
        <Input
          id="timer-notes"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder={t('staff.timesheets.widgets.timeReporting.notesPlaceholder', 'What are you working on?')}
        />
      </div>
      <div className="text-center">
        <p className="text-sm text-muted-foreground">
          {t('staff.timesheets.widgets.timeReporting.notRunning', 'Not running')}
        </p>
      </div>
      <Button
        type="button"
        className="w-full"
        onClick={handleStart}
        disabled={actionLoading || !selectedProjectId}
      >
        {t('staff.timesheets.widgets.timeReporting.start', 'Start Timer')}
      </Button>
    </div>
  )
}

export default TimeReportingWidget
