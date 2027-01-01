"use client"

/**
 * Module settings — screen 16 (T7.1).
 *
 * One page, four groups, and one thing that is not decoration: the worked examples
 * under the rounding control recompute live from `roundMinutes`, the same helper the
 * write path uses (mockup note 1). Rounding is the rule people misread, and its
 * effect is otherwise invisible until an invoice goes out.
 *
 * Two deliberate departures from the mockup:
 *
 *  * **"Apply retroactively" is an action, not a switch** (note 3 read strictly). A
 *    switch that restates `rounded_minutes` across a tenant's history as a side
 *    effect of saving a form is a silent rewrite of billed amounts. It is a button
 *    that names the number of affected entries, asks for confirmation, and queues a
 *    `ProgressJob` that can never touch a locked entry.
 *  * **The access grace window is on this page.** It is live behaviour — a member
 *    loses project access this many days after their assignment ends (D-12) — and it
 *    had no UI at all before this screen.
 *
 * Every rule here is tenant-global by decision §10; the card on the right says so,
 * because "why can't I set this per project" is otherwise a support ticket.
 *
 * The form above is the "Time tracking" tab. Modules add further tabs through the
 * `staff.time_tracking.settings:tabs` spot (staff's own Support routing is one); a tab
 * owns its saves, so the Save bar lives inside this tab only, and `?tab=` deep-links.
 */

import { InjectionSpot, useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { extensionPoints } from '@open-mercato/core/modules/staff/extension-points'
import * as React from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { AlertTriangle, History, Info, Save } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Card, CardContent, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import {
  getCurrentOrganizationScopeVersion,
  readPersistedTenantId,
  requestOrganizationScopeSync,
  type OrganizationScopeChangedDetail,
} from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeDetail, useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { formatDuration } from '../../../../lib/time-tracking/duration'
import type { RoundingUnitMinutes } from '../../../../lib/time-tracking/rounding'
import type { TimeTrackingSettings } from '../../../../lib/time-tracking/settings'
import { contributedTimeTrackingSettingKeys } from '../../../../lib/time-tracking/settingKeys'
import {
  ROUNDING_UNIT_OPTIONS,
  buildRoundingExamples,
  changedTimeTrackingSettingKeys,
  draftRounding,
  formatSignedMinutes,
  isSettingsDraftDirty,
  rebaseSettingsDraft,
  settingsDraftErrors,
  toSettingsDraft,
  toSettingsPayload,
  type TimeTrackingSettingsDraft,
} from '../../../../lib/time-tracking-ui/timeTrackingSettingsForm'
import {
  TIME_TRACKING_SETTINGS_GENERAL_TAB,
  TIME_TRACKING_SETTINGS_TAB_PARAM,
  type TimeTrackingSettingsTabContext,
} from '../../../../lib/time-tracking-ui/settingsTabs'

const logger = createLogger('staff').child({ component: 'time-tracking/settings' })

const SETTINGS_API = '/api/staff/timesheets/settings'
const IMPACT_API = '/api/staff/timesheets/settings/rounding-impact'
const REAPPLY_API = '/api/staff/timesheets/settings/reapply-rounding'
const MANAGE_FEATURE = 'staff.timesheets.settings.manage'
const MUTATION_CONTEXT_ID = 'staff.time_tracking.settings'
const RESOURCE_KIND = 'staff.timesheets.settings'
const RESOURCE_ID = 'time_tracking'
const IMPACT_DEBOUNCE_MS = 350
const TENANT_SCOPE_CHANGED_CODE = 'tenant_scope_changed'

class TenantScopeChangedError extends Error {
  constructor() {
    super('[internal] tenant scope changed before the settings save was applied')
    this.name = 'TenantScopeChangedError'
  }
}

function isTenantScopeChangedResponse(status: number, result: unknown): boolean {
  return status === 409
    && typeof result === 'object'
    && result !== null
    && (result as { code?: unknown }).code === TENANT_SCOPE_CHANGED_CODE
}

type MutationContext = {
  formId: string
  resourceKind: string
  resourceId: string
  retryLastMutation: () => Promise<boolean>
}

type RoundingImpactTotals = {
  entryCount: number
  rawMinutes: number
  roundedMinutes: number
  deltaMinutes: number
}

type RoundingImpactResponse = {
  windowDays: number
  projected: RoundingImpactTotals
  lockedEntryCount: number
}

const TIME_TRACKING_SETTINGS_MODULE_ID = 'staff.time_tracking'
const EMPTY_CONTRIBUTED_SETTINGS: Record<string, unknown> = {}

export default function TimeTrackingSettingsPage() {
  const t = useT()
  const translateRef = React.useRef(t)
  translateRef.current = t
  const locale = useLocale()
  const localeRef = React.useRef(locale)
  localeRef.current = locale
  const { payload } = useBackendChrome()
  const scopeVersion = useOrganizationScopeVersion()
  const scope = useOrganizationScopeDetail()
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  const loadedScopeRef = React.useRef<OrganizationScopeChangedDetail | null>(null)
  const latestLoadRef = React.useRef(0)
  const tenantSwitchVersionRef = React.useRef(0)
  const previousTenantIdRef = React.useRef<string | null>(scope.tenantId)
  const effectivePreviousTenantId = previousTenantIdRef.current ?? loadedScopeRef.current?.tenantId ?? null
  if (previousTenantIdRef.current !== scope.tenantId) {
    if (effectivePreviousTenantId !== null && scope.tenantId !== effectivePreviousTenantId) {
      tenantSwitchVersionRef.current += 1
    }
    previousTenantIdRef.current = scope.tenantId
  }
  const discardDraftOnNextLoadRef = React.useRef(false)
  const activeSyncTokenRef = React.useRef(0)
  const awaitingSyncResultRef = React.useRef(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const canManage = hasFeature(payload?.grantedFeatures, MANAGE_FEATURE)
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const activeTab = searchParams?.get(TIME_TRACKING_SETTINGS_TAB_PARAM) ?? TIME_TRACKING_SETTINGS_GENERAL_TAB

  const [savedSettings, setSavedSettings] = React.useState<TimeTrackingSettings | null>(null)
  const [baseline, setBaseline] = React.useState<TimeTrackingSettingsDraft | null>(null)
  const versionRef = React.useRef<string | null>(null)
  const [draft, setDraft] = React.useState<TimeTrackingSettingsDraft | null>(null)
  const draftRef = React.useRef(draft)
  draftRef.current = draft
  const baselineRef = React.useRef(baseline)
  baselineRef.current = baseline
  const [isLoading, setIsLoading] = React.useState(true)
  const [isSyncingScope, setIsSyncingScope] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [isSaving, setIsSaving] = React.useState(false)
  const [isReapplying, setIsReapplying] = React.useState(false)

  const [impact, setImpact] = React.useState<RoundingImpactResponse | null>(null)
  const [impactState, setImpactState] = React.useState<'idle' | 'loading' | 'error'>('idle')

  const { runMutation, retryLastMutation } = useGuardedMutation<MutationContext>({
    contextId: MUTATION_CONTEXT_ID,
    blockedMessage: t('staff.time_tracking.settings.saveError', 'Failed to save the settings.'),
  })

  const loadSettings = React.useCallback(async (options?: { discardDraft?: boolean }) => {
    if (awaitingSyncResultRef.current && options?.discardDraft !== true) return
    const requestId = latestLoadRef.current + 1
    latestLoadRef.current = requestId
    const requestScope = {
      tenantId: scopeRef.current.tenantId ?? readPersistedTenantId(),
      organizationId: scopeRef.current.organizationId,
    }
    setIsSyncingScope(false)
    setIsLoading(true)
    setLoadError(null)
    try {
      const call = await apiCall<TimeTrackingSettings>(SETTINGS_API)
      if (requestId !== latestLoadRef.current) return
      if (!call.ok || !call.result) {
        setLoadError(translateRef.current('staff.time_tracking.settings.loadError', 'Failed to load the settings.'))
        return
      }
      const shouldDiscard = options?.discardDraft === true || discardDraftOnNextLoadRef.current
      if (shouldDiscard) discardDraftOnNextLoadRef.current = false
      versionRef.current = call.response?.headers?.get(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME) ?? null
      const next = toSettingsDraft(call.result, localeRef.current)
      setSavedSettings(call.result)
      const pending = draftRef.current
      const previous = baselineRef.current
      const loadedScope = loadedScopeRef.current
      const scopeUnresolved = loadedScope === null || (loadedScope.tenantId === null && loadedScope.organizationId === null)
      const scopeUnchanged = loadedScope !== null
        && loadedScope.tenantId === requestScope.tenantId
        && (loadedScope.organizationId === requestScope.organizationId || loadedScope.organizationId === null)
      const hasUnsavedEdit = pending !== null && previous !== null && isSettingsDraftDirty(pending, previous)
      const keepDraft = !shouldDiscard && hasUnsavedEdit && (scopeUnresolved || scopeUnchanged)
      loadedScopeRef.current = requestScope
      setBaseline(next)
      setDraft(keepDraft ? rebaseSettingsDraft(pending, previous, next) : next)
    } catch (err) {
      if (requestId !== latestLoadRef.current) return
      logger.error('time tracking settings load failed', { err })
      setLoadError(translateRef.current('staff.time_tracking.settings.loadError', 'Failed to load the settings.'))
    } finally {
      if (requestId === latestLoadRef.current) setIsLoading(false)
    }
  }, [])

  const syncScopeFromServer = React.useCallback(() => {
    const syncToken = activeSyncTokenRef.current + 1
    activeSyncTokenRef.current = syncToken
    const versionBeforeSync = getCurrentOrganizationScopeVersion()
    awaitingSyncResultRef.current = true
    setIsSyncingScope(true)
    setLoadError(null)
    const handled = requestOrganizationScopeSync({
      onSettled: (result) => {
        if (syncToken !== activeSyncTokenRef.current) return
        awaitingSyncResultRef.current = false
        if (!result.ok) {
          activeSyncTokenRef.current += 1
          setIsSyncingScope(false)
          if (!result.aborted) {
            setLoadError(translateRef.current('staff.time_tracking.settings.loadError', 'Failed to load the settings.'))
          }
          return
        }
        if (getCurrentOrganizationScopeVersion() !== versionBeforeSync) {
          return
        }
        void loadSettings({ discardDraft: true })
      },
    })
    if (!handled && syncToken === activeSyncTokenRef.current) {
      awaitingSyncResultRef.current = false
      setIsSyncingScope(false)
      void loadSettings({ discardDraft: true })
    }
  }, [loadSettings])

  React.useEffect(() => {
    void loadSettings()
  }, [loadSettings, locale, scopeVersion])

  React.useEffect(() => () => {
    activeSyncTokenRef.current += 1
    awaitingSyncResultRef.current = false
  }, [])

  const rounding = draft ? draftRounding(draft) : null
  const roundingUnit = rounding?.unitMinutes ?? null
  const roundingDirection = rounding?.direction ?? null

  // The impact preview follows the CANDIDATE rule, not the stored one, so the
  // warning card answers "what would this do" before Save is pressed.
  React.useEffect(() => {
    if (roundingUnit === null || roundingDirection === null || isSyncingScope) return
    let cancelled = false
    setImpactState('loading')
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const call = await apiCall<RoundingImpactResponse>(
            `${IMPACT_API}?unitMinutes=${roundingUnit}&direction=${roundingDirection}`,
          )
          if (cancelled) return
          if (!call.ok || !call.result) {
            setImpactState('error')
            return
          }
          setImpact(call.result)
          setImpactState('idle')
        } catch (err) {
          if (cancelled) return
          logger.error('rounding impact preview failed', { err })
          setImpactState('error')
        }
      })()
    }, IMPACT_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [roundingUnit, roundingDirection, scopeVersion, isSyncingScope])

  const patchDraft = React.useCallback((patch: Partial<TimeTrackingSettingsDraft>) => {
    setDraft((current) => (current ? { ...current, ...patch } : current))
  }, [])

  const fieldErrors = draft ? settingsDraftErrors(draft) : []
  const isDirty = draft && baseline ? isSettingsDraftDirty(draft, baseline) : false
  /**
   * EP-42/EP-26 — a contributed setting key is rendered by a widget on this spot, and
   * the widget edits it through `setValue`: the value lands in the page draft, the
   * page's own Save sends it with everything else, and the tenant-scoped PUT stores it.
   * `values` is keyed by the key's `<group>.<key>` id and holds contributed keys only.
   */
  const setContributedSetting = React.useCallback((id: string, value: unknown) => {
    setDraft((current) =>
      current ? { ...current, contributed: { ...current.contributed, [id]: value } } : current,
    )
  }, [])
  const contributedValues = draft?.contributed ?? EMPTY_CONTRIBUTED_SETTINGS
  const settingsInjectionContext = React.useMemo(
    () => ({
      moduleId: TIME_TRACKING_SETTINGS_MODULE_ID,
      canManage,
      keys: contributedTimeTrackingSettingKeys(),
      values: contributedValues,
      setValue: setContributedSetting,
    }),
    [canManage, contributedValues, setContributedSetting],
  )

  const handleTabSettingsSaved = React.useCallback(
    (saved: TimeTrackingSettings, version?: string | null) => {
      versionRef.current = version ?? null
      const nextBaseline = toSettingsDraft(saved, localeRef.current)
      const previous = baselineRef.current
      setSavedSettings(saved)
      setDraft((current) => (current && previous ? rebaseSettingsDraft(current, previous, nextBaseline) : nextBaseline))
      setBaseline(nextBaseline)
    },
    [],
  )
  const tabInjectionContext = React.useMemo<TimeTrackingSettingsTabContext | null>(
    () =>
      savedSettings
        ? {
            moduleId: TIME_TRACKING_SETTINGS_MODULE_ID,
            canManage,
            settings: savedSettings,
            settingsVersion: versionRef.current,
            onSettingsSaved: handleTabSettingsSaved,
          }
        : null,
    [canManage, handleTabSettingsSaved, savedSettings],
  )
  const { widgets: tabWidgets } = useInjectionWidgets<TimeTrackingSettingsTabContext | null>(
    extensionPoints.hosts.timeTrackingSettingsTabs.spotId,
    { context: tabInjectionContext, triggerOnLoad: true },
  )
  const injectedTabs = React.useMemo(
    () =>
      tabWidgets
        .filter((widget) => (widget.placement?.kind ?? 'tab') === 'tab')
        .map((widget) => {
          const tabId = widget.placement?.groupId ?? widget.widgetId
          const groupLabel = widget.placement?.groupLabel
          const label = groupLabel ? t(groupLabel, widget.module.metadata.title ?? tabId) : widget.module.metadata.title ?? tabId
          const priority = typeof widget.placement?.priority === 'number' ? widget.placement.priority : 0
          return { tabId, label, priority, Widget: widget.module.Widget }
        })
        .sort((left, right) => right.priority - left.priority),
    [t, tabWidgets],
  )
  const selectedTab = injectedTabs.some((tab) => tab.tabId === activeTab) ? activeTab : TIME_TRACKING_SETTINGS_GENERAL_TAB
  const selectTab = React.useCallback(
    (tabId: string) => {
      const params = new URLSearchParams(searchParams?.toString() ?? '')
      if (tabId === TIME_TRACKING_SETTINGS_GENERAL_TAB) params.delete(TIME_TRACKING_SETTINGS_TAB_PARAM)
      else params.set(TIME_TRACKING_SETTINGS_TAB_PARAM, tabId)
      const query = params.toString()
      router.replace(query ? `${pathname}?${query}` : pathname ?? '')
    },
    [pathname, router, searchParams],
  )
  const canSave = canManage && isDirty && fieldErrors.length === 0 && !isSaving && !isLoading && !isSyncingScope

  // optimistic-lock-exempt: tenant settings save named keys independently and have no aggregate version.
  const handleSave = React.useCallback(async () => {
    if (!draft || !baseline) return
    const body = toSettingsPayload(draft)
    const previousBody = toSettingsPayload(baseline)
    if (!body || !previousBody) return
    const changedKeys = changedTimeTrackingSettingKeys(body, previousBody)
    if (changedKeys.length === 0) {
      setDraft(baseline)
      return
    }
    const saveTenantVersion = tenantSwitchVersionRef.current
    const saveScope = scopeRef.current
    const saveTenantId = saveScope.tenantId ?? readPersistedTenantId()
    const query = new URLSearchParams()
    if (saveTenantId) query.set('expectedTenantId', saveTenantId)
    for (const key of changedKeys) query.append('changedKeys', key)
    const saveUrl = `${SETTINGS_API}?${query.toString()}`
    const reportTenantScopeChanged = (fromServer = false) => {
      flash(
        translateRef.current(
          'staff.time_tracking.settings.tenantChanged',
          'The tenant changed before the settings were saved. Nothing was saved.',
        ),
        'warning',
      )
      tenantSwitchVersionRef.current += 1
      discardDraftOnNextLoadRef.current = true
      const cookieTenant = readPersistedTenantId()
      if (fromServer || (cookieTenant !== null && cookieTenant !== scopeRef.current.tenantId)) {
        syncScopeFromServer()
        return
      }
      void loadSettings({ discardDraft: true })
    }
    let refusedByServer = false
    setIsSaving(true)
    try {
      const call = await runMutation({
        operation: async () => {
          const currentCookieTenant = readPersistedTenantId()
          if (
            saveTenantId !== null
            && (
              (scopeRef.current.tenantId !== null && scopeRef.current.tenantId !== saveTenantId)
              || (currentCookieTenant !== null && currentCookieTenant !== saveTenantId)
            )
          ) {
            throw new TenantScopeChangedError()
          }
          const response = await apiCall<TimeTrackingSettings>(saveUrl, {
            method: 'PUT',
            headers: { 'content-type': 'application/json', ...buildOptimisticLockHeader(versionRef.current) },
            body: JSON.stringify(body),
          })
          if (isTenantScopeChangedResponse(response.status, response.result)) {
            refusedByServer = true
            throw new TenantScopeChangedError()
          }
          return response
        },
        context: {
          formId: MUTATION_CONTEXT_ID,
          resourceKind: RESOURCE_KIND,
          resourceId: RESOURCE_ID,
          retryLastMutation,
        },
        mutationPayload: body as unknown as Record<string, unknown>,
      })
      if (!call.ok || !call.result) {
        if (surfaceRecordConflict({ status: call.status, body: call.result }, translateRef.current, { onRefresh: () => loadSettings() })) return
        flash(translateRef.current('staff.time_tracking.settings.saveError', 'Failed to save the settings.'), 'error')
        return
      }
      const currentTenantId = scopeRef.current.tenantId
      const currentCookieTenant = readPersistedTenantId()
      const tenantMoved =
        saveTenantVersion !== tenantSwitchVersionRef.current
        || (saveTenantId !== null
          ? (
              (currentTenantId !== null && currentTenantId !== saveTenantId)
              || (currentCookieTenant !== null && currentCookieTenant !== saveTenantId)
            )
          : (currentTenantId !== saveScope.tenantId || currentCookieTenant !== null))
      if (tenantMoved) {
        if (currentCookieTenant !== null && currentCookieTenant !== currentTenantId) {
          discardDraftOnNextLoadRef.current = true
          syncScopeFromServer()
          return
        }
        void loadSettings()
        return
      }
      // Supersede any same-tenant GET started while the PUT was in flight so a
      // stale read cannot revert the freshly saved response or suppress the toast.
      latestLoadRef.current += 1
      setIsLoading(false)
      setLoadError(null)
      versionRef.current = call.response?.headers?.get(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME) ?? null
      const saved = toSettingsDraft(call.result, localeRef.current)
      setSavedSettings(call.result)
      setBaseline(saved)
      setDraft((current) => (current ? rebaseSettingsDraft(current, draft, saved) : saved))
      if (saveTenantId !== null && loadedScopeRef.current && loadedScopeRef.current.tenantId === saveTenantId) {
        loadedScopeRef.current = {
          tenantId: saveTenantId,
          organizationId: scopeRef.current.organizationId ?? loadedScopeRef.current.organizationId,
        }
      }
      flash(translateRef.current('staff.time_tracking.settings.saved', 'Settings saved.'), 'success')
    } catch (err) {
      if (err instanceof TenantScopeChangedError) {
        reportTenantScopeChanged(refusedByServer)
        return
      }
      logger.error('time tracking settings save failed', { err })
      flash(translateRef.current('staff.time_tracking.settings.saveError', 'Failed to save the settings.'), 'error')
    } finally {
      setIsSaving(false)
    }
  }, [baseline, draft, loadSettings, retryLastMutation, runMutation, syncScopeFromServer])

  const handleReapply = React.useCallback(async () => {
    const candidateCount = impact?.projected.entryCount ?? 0
    const confirmed = await confirm({
      title: t('staff.time_tracking.settings.retro.confirmTitle', 'Reapply rounding to existing entries?'),
      text: t(
        'staff.time_tracking.settings.retro.confirmText',
        'Rounded time will be recomputed on existing entries using the saved rule. Entries locked in closed reports are never changed.',
      ),
      confirmText: t('staff.time_tracking.settings.retro.cta', 'Reapply to existing entries'),
    })
    if (!confirmed) return
    setIsReapplying(true)
    try {
      const call = await runMutation({
        operation: () =>
          apiCall<{ progressJobId: string | null; candidateCount: number }>(REAPPLY_API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }),
        context: {
          formId: MUTATION_CONTEXT_ID,
          resourceKind: RESOURCE_KIND,
          resourceId: RESOURCE_ID,
          retryLastMutation,
        },
        mutationPayload: { action: 'reapply-rounding', candidateCount },
      })
      if (!call.ok) {
        flash(t('staff.time_tracking.settings.retro.error', 'Failed to start the recalculation.'), 'error')
        return
      }
      if (!call.result?.candidateCount) {
        flash(t('staff.time_tracking.settings.retro.nothing', 'There is nothing to recalculate.'), 'info')
        return
      }
      if (!call.result.progressJobId) {
        flash(
          t(
            'staff.time_tracking.settings.retro.queuedWithoutProgress',
            'Recalculating rounded time on {count} entries in the background.',
            { count: call.result.candidateCount },
          ),
          'success',
        )
        return
      }
      flash(
        t(
          'staff.time_tracking.settings.retro.queued',
          'Recalculating rounded time on {count} entries. Progress is shown in the top bar.',
          { count: call.result.candidateCount },
        ),
        'success',
      )
    } catch (err) {
      logger.error('reapply rounding request failed', { err })
      flash(t('staff.time_tracking.settings.retro.error', 'Failed to start the recalculation.'), 'error')
    } finally {
      setIsReapplying(false)
    }
  }, [confirm, impact, retryLastMutation, runMutation, t])

  const examples = rounding ? buildRoundingExamples(rounding) : []

  const ruleLabel = React.useMemo(() => {
    if (!rounding) return ''
    if (rounding.unitMinutes === 0) {
      return t('staff.time_tracking.settings.impact.rule.none', 'no rounding')
    }
    return rounding.direction === 'up'
      ? t('staff.time_tracking.settings.impact.rule.up', '{unit} min up', { unit: rounding.unitMinutes })
      : t('staff.time_tracking.settings.impact.rule.nearest', '{unit} min to nearest', {
          unit: rounding.unitMinutes,
        })
  }, [rounding, t])

  if (isLoading && !draft) {
    return (
      <Page>
        <PageHeader title={t('staff.time_tracking.settings.title', 'Module settings')} />
        <PageBody>
          <LoadingMessage label={t('staff.time_tracking.settings.loading', 'Loading settings…')} />
        </PageBody>
      </Page>
    )
  }

  if (loadError || !draft) {
    return (
      <Page>
        <PageHeader title={t('staff.time_tracking.settings.title', 'Module settings')} />
        <PageBody>
          <ErrorMessage
            label={loadError ?? t('staff.time_tracking.settings.loadError', 'Failed to load the settings.')}
            action={
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  const cookieTenant = readPersistedTenantId()
                  if (cookieTenant !== null && cookieTenant !== scopeRef.current.tenantId) {
                    syncScopeFromServer()
                    return
                  }
                  void loadSettings()
                }}
              >
                {t('staff.time_tracking.settings.retry', 'Try again')}
              </Button>
            }
          />
        </PageBody>
      </Page>
    )
  }

  const generalSettings = (
    <>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>{t('staff.time_tracking.settings.rounding.title', 'Time rounding')}</CardTitle>
              <p className="text-sm text-muted-foreground">
                {t(
                  'staff.time_tracking.settings.rounding.description',
                  'Applies to all projects. The rounded value is the one cost is calculated from.',
                )}
              </p>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-2">
                  <Label>{t('staff.time_tracking.settings.rounding.unit', 'Unit')}</Label>
                  <SegmentedControl
                    value={String(draft.roundingUnitMinutes)}
                    onValueChange={(value) => {
                      const parsed = Number(value)
                      if (!ROUNDING_UNIT_OPTIONS.includes(parsed as RoundingUnitMinutes)) return
                      patchDraft({ roundingUnitMinutes: parsed as RoundingUnitMinutes })
                    }}
                    disabled={!canManage}
                    aria-label={t('staff.time_tracking.settings.rounding.unit', 'Unit')}
                  >
                    {ROUNDING_UNIT_OPTIONS.map((unit) => (
                      <SegmentedControlItem key={unit} value={String(unit)}>
                        {unit === 0
                          ? t('staff.time_tracking.settings.rounding.unit.none', 'None')
                          : t('staff.time_tracking.settings.rounding.unit.minutes', '{count} min', {
                              count: unit,
                            })}
                      </SegmentedControlItem>
                    ))}
                  </SegmentedControl>
                </div>
                <div className="flex flex-col gap-2">
                  <Label>{t('staff.time_tracking.settings.rounding.direction', 'Direction')}</Label>
                  <SegmentedControl
                    value={draft.roundingDirection}
                    onValueChange={(value) => {
                      if (value !== 'up' && value !== 'nearest') return
                      patchDraft({ roundingDirection: value })
                    }}
                    disabled={!canManage || draft.roundingUnitMinutes === 0}
                    aria-label={t('staff.time_tracking.settings.rounding.direction', 'Direction')}
                  >
                    <SegmentedControlItem value="up">
                      {t('staff.time_tracking.settings.rounding.direction.up', 'Up')}
                    </SegmentedControlItem>
                    <SegmentedControlItem value="nearest">
                      {t('staff.time_tracking.settings.rounding.direction.nearest', 'To nearest')}
                    </SegmentedControlItem>
                  </SegmentedControl>
                </div>
              </div>

              <Alert status="information" icon={<Info aria-hidden="true" />}>
                <AlertTitle>
                  {t('staff.time_tracking.settings.rounding.examples.title', 'Examples at the current setting')}
                </AlertTitle>
                <AlertDescription>
                  <span className="font-mono text-sm" data-testid="rounding-examples">
                    {examples
                      .map((example) => `${example.rawLabel} → ${example.roundedLabel}`)
                      .join(', ')}
                  </span>
                </AlertDescription>
              </Alert>

              <div className="flex flex-col gap-2 rounded-md border border-border p-4">
                <span className="text-sm font-medium">
                  {t(
                    'staff.time_tracking.settings.retro.title',
                    'Apply retroactively to existing entries',
                  )}
                </span>
                <span className="text-xs text-muted-foreground">
                  {t(
                    'staff.time_tracking.settings.retro.hint',
                    'Saving changes new entries only. Recalculating existing ones is a separate, explicit action — and it never changes entries locked in closed reports.',
                  )}
                </span>
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleReapply()}
                    disabled={!canManage || isReapplying || isDirty || isSyncingScope}
                    data-testid="reapply-rounding"
                  >
                    {isReapplying ? <Spinner className="size-4" /> : <History className="size-4" aria-hidden="true" />}
                    {t('staff.time_tracking.settings.retro.cta', 'Reapply to existing entries')}
                  </Button>
                </div>
                {isDirty ? (
                  <span className="text-xs text-muted-foreground">
                    {t(
                      'staff.time_tracking.settings.retro.saveFirst',
                      'Save the rule first — the recalculation uses the saved rule, not the one on screen.',
                    )}
                  </span>
                ) : null}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t('staff.time_tracking.settings.defaults.title', 'Entry defaults')}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label>
                  {t('staff.time_tracking.settings.defaults.entryMode', 'New entries are logged against')}
                </Label>
                <SegmentedControl
                  value={draft.defaultsEntryMode ?? 'task'}
                  onValueChange={(value) => {
                    if (value !== 'task' && value !== 'project') return
                    patchDraft({ defaultsEntryMode: value })
                  }}
                  disabled={!canManage}
                  aria-label={t('staff.time_tracking.settings.defaults.entryMode', 'New entries are logged against')}
                  data-testid="time-tracking-settings-entry-mode"
                >
                  <SegmentedControlItem value="task">
                    {t('staff.time_tracking.settings.defaults.entryModeTask', 'a task')}
                  </SegmentedControlItem>
                  <SegmentedControlItem value="project">
                    {t('staff.time_tracking.settings.defaults.entryModeProject', 'a project')}
                  </SegmentedControlItem>
                </SegmentedControl>
                <p className="text-xs text-muted-foreground">
                  {t(
                    'staff.time_tracking.settings.defaults.entryModeHint',
                    'Project mode lets people log time to a project without picking a task. Tasks stay optional.',
                  )}
                </p>
              </div>
              <SwitchField
                label={t('staff.time_tracking.settings.defaults.billable', 'New entries are billable')}
                description={t(
                  'staff.time_tracking.settings.defaults.billableHint',
                  'A project can override this.',
                )}
                checked={draft.defaultsBillable}
                onCheckedChange={(value) => patchDraft({ defaultsBillable: value === true })}
                disabled={!canManage}
              />
              <SwitchField
                label={t(
                  'staff.time_tracking.settings.defaults.chainStart',
                  'Start = end of the previous entry',
                )}
                description={t(
                  'staff.time_tracking.settings.defaults.chainStartHint',
                  'A suggestion when adding another entry on the same day.',
                )}
                checked={draft.defaultsChainStartFromPreviousEnd}
                onCheckedChange={(value) =>
                  patchDraft({ defaultsChainStartFromPreviousEnd: value === true })
                }
                disabled={!canManage}
              />
              <div className="flex flex-col gap-2">
                <Label htmlFor="time-tracking-daily-hours">
                  {t('staff.time_tracking.settings.targets.dailyHours', 'Daily hours target')}
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="time-tracking-daily-hours"
                    className="max-w-28"
                    inputMode="decimal"
                    value={draft.dailyHoursText}
                    onChange={(event) => patchDraft({ dailyHoursText: event.target.value })}
                    disabled={!canManage}
                    aria-invalid={fieldErrors.includes('dailyHours')}
                  />
                  <span className="text-sm text-muted-foreground">
                    {t('staff.time_tracking.settings.targets.hoursUnit', 'h')}
                  </span>
                </div>
                <span className="text-xs text-muted-foreground">
                  {t(
                    'staff.time_tracking.settings.targets.dailyHoursHint',
                    'Scales the load bars in the timesheet. Leave empty to turn targets off.',
                  )}
                </span>
                {fieldErrors.includes('dailyHours') ? (
                  <span className="text-xs text-status-error-text">
                    {t(
                      'staff.time_tracking.settings.targets.dailyHoursError',
                      'Enter a number of hours between 0 and 24, or leave the field empty.',
                    )}
                  </span>
                ) : null}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t('staff.time_tracking.settings.warnings.title', 'Warnings')}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <SwitchField
                label={t('staff.time_tracking.settings.warnings.overlap', 'Warn about overlapping entries')}
                description={t('staff.time_tracking.settings.warnings.overlapHint', 'A warning, not a block.')}
                checked={draft.warningsOverlap}
                onCheckedChange={(value) => patchDraft({ warningsOverlap: value === true })}
                disabled={!canManage}
              />
              <SwitchField
                label={t('staff.time_tracking.settings.warnings.runningTimer', 'Remind about a running timer')}
                description={t(
                  'staff.time_tracking.settings.warnings.runningTimerHint',
                  'An unobtrusive reminder when leaving the module and after 8 h of continuous running.',
                )}
                checked={draft.warningsRunningTimer}
                onCheckedChange={(value) => patchDraft({ warningsRunningTimer: value === true })}
                disabled={!canManage}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t('staff.time_tracking.settings.access.title', 'Project access')}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              <Label htmlFor="time-tracking-grace-days">
                {t(
                  'staff.time_tracking.settings.access.graceDays',
                  'Access grace period after an assignment ends',
                )}
              </Label>
              <div className="flex items-center gap-2">
                <Input
                  id="time-tracking-grace-days"
                  className="max-w-28"
                  inputMode="numeric"
                  value={draft.assignmentGraceDaysText}
                  onChange={(event) => patchDraft({ assignmentGraceDaysText: event.target.value })}
                  disabled={!canManage}
                  aria-invalid={fieldErrors.includes('assignmentGraceDays')}
                />
                <span className="text-sm text-muted-foreground">
                  {t('staff.time_tracking.settings.access.daysUnit', 'days')}
                </span>
              </div>
              <span className="text-xs text-muted-foreground">
                {t(
                  'staff.time_tracking.settings.access.graceDaysHint',
                  'A member keeps access to a project for this many days after their assignment end date, so the last week of work can still be logged and corrected. 0 ends access on the end date itself.',
                )}
              </span>
              {fieldErrors.includes('assignmentGraceDays') ? (
                <span className="text-xs text-status-error-text">
                  {t(
                    'staff.time_tracking.settings.access.graceDaysError',
                    'Enter a whole number of days between 0 and 365.',
                  )}
                </span>
              ) : null}
            </CardContent>
          </Card>

          <InjectionSpot
            spotId={extensionPoints.hosts.timeTrackingSettingsSections.spotId}
            context={settingsInjectionContext}
            data={draft}
          />
        </div>

        <div className="flex flex-col gap-6">
          <Alert status="warning" icon={<AlertTriangle aria-hidden="true" />}>
            <AlertTitle>
              {t('staff.time_tracking.settings.impact.title', 'Changing rounding affects amounts')}
            </AlertTitle>
            <AlertDescription>
              {impactState === 'loading' && !impact ? (
                <span className="text-sm">
                  {t('staff.time_tracking.settings.impact.loading', 'Calculating the impact…')}
                </span>
              ) : impactState === 'error' ? (
                <span className="text-sm">
                  {t('staff.time_tracking.settings.impact.error', 'The impact preview is unavailable.')}
                </span>
              ) : impact && impact.projected.entryCount > 0 ? (
                <div className="flex flex-col gap-1" data-testid="rounding-impact">
                  <span className="text-sm">
                    {t(
                      'staff.time_tracking.settings.impact.body',
                      'With the current {count} entries from the last {days} days, {rule} gives {rounded} ({delta} against raw time). Closed reports stay unchanged.',
                      {
                        count: impact.projected.entryCount,
                        days: impact.windowDays,
                        rule: ruleLabel,
                        rounded: formatDuration(impact.projected.roundedMinutes, 'clock'),
                        delta: formatSignedMinutes(impact.projected.deltaMinutes),
                      },
                    )}
                  </span>
                  {impact.lockedEntryCount > 0 ? (
                    <span className="text-xs">
                      {t(
                        'staff.time_tracking.settings.impact.locked',
                        '{count} entries in the window are locked in closed reports and are excluded.',
                        { count: impact.lockedEntryCount },
                      )}
                    </span>
                  ) : null}
                </div>
              ) : (
                <span className="text-sm">
                  {t(
                    'staff.time_tracking.settings.impact.empty',
                    'There are no unlocked entries in the last {days} days to project against.',
                    { days: impact?.windowDays ?? 90 },
                  )}
                </span>
              )}
            </AlertDescription>
          </Alert>

          <Card>
            <CardHeader>
              <CardTitle>{t('staff.time_tracking.settings.scope.title', 'Settings scope')}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              <span className="text-sm">
                {t(
                  'staff.time_tracking.settings.scope.body',
                  'These rules are global — they cannot be set per customer or per project.',
                )}
              </span>
              <span className="text-xs text-muted-foreground">
                {t(
                  'staff.time_tracking.settings.scope.hint',
                  'The rate and currency stay at project level, and a rate override stays at entry level.',
                )}
              </span>
            </CardContent>
          </Card>
        </div>
      </div>

      <div className="mt-6 flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          onClick={() => setDraft(baseline)}
          disabled={!isDirty || isSaving || isLoading || isSyncingScope}
        >
          {t('staff.time_tracking.settings.actions.cancel', 'Cancel')}
        </Button>
        <Button type="button" onClick={() => void handleSave()} disabled={!canSave} data-testid="save-settings">
          {isSaving ? <Spinner className="size-4" /> : <Save className="size-4" aria-hidden="true" />}
          {t('staff.time_tracking.settings.actions.save', 'Save')}
        </Button>
      </div>
    </>
  )

  return (
    <Page>
      <PageHeader
        title={t('staff.time_tracking.settings.title', 'Module settings')}
        description={t(
          'staff.time_tracking.settings.subtitle',
          'Rules shared by all customers and projects',
        )}
      />
      <PageBody>
        {injectedTabs.length > 0 ? (
          <Tabs value={selectedTab} onValueChange={selectTab} variant="underline">
            <TabsList aria-label={t('staff.time_tracking.settings.tabs.label', 'Settings sections')} className="mb-4">
              <TabsTrigger value={TIME_TRACKING_SETTINGS_GENERAL_TAB}>
                {t('staff.time_tracking.settings.tabs.general', 'Time tracking')}
              </TabsTrigger>
              {injectedTabs.map((tab) => (
                <TabsTrigger key={tab.tabId} value={tab.tabId}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value={TIME_TRACKING_SETTINGS_GENERAL_TAB}>{generalSettings}</TabsContent>
            {injectedTabs.map((tab) => (
              <TabsContent key={tab.tabId} value={tab.tabId}>
                {tabInjectionContext ? <tab.Widget context={tabInjectionContext} /> : null}
              </TabsContent>
            ))}
          </Tabs>
        ) : (
          generalSettings
        )}
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
