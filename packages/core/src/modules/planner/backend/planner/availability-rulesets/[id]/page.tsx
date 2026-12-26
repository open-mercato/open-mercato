"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Tabs, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { AvailabilityRulesEditor, type AvailabilityScheduleItemBuilder } from '@open-mercato/core/modules/planner/components/AvailabilityRulesEditor'
import { zonedDateKey } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'
import { parseAvailabilityRuleWindow } from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { extractCustomFieldEntries } from '@open-mercato/shared/lib/crud/custom-fields-client'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AvailabilityRuleSetForm, buildAvailabilityRuleSetPayload, type AvailabilityRuleSetFormValues } from '@open-mercato/core/modules/planner/components/AvailabilityRuleSetForm'

type RuleSetRecord = {
  id: string
  name: string
  description?: string | null
  timezone: string
  updatedAt?: string | null
  updated_at?: string | null
  name_raw?: string | null
} & Record<string, unknown>

type RuleSetResponse = {
  items?: RuleSetRecord[]
}

export default function PlannerAvailabilityRuleSetDetailPage({ params }: { params?: { id?: string } }) {
  const rulesetId = params?.id
  const translate = useT()
  const router = useRouter()
  // optimistic-lock: AvailabilityRuleSetForm forwards optimisticLockUpdatedAt from initialValues.updatedAt (wrapper auto-derives the header on save + delete).
  const [initialValues, setInitialValues] = React.useState<AvailabilityRuleSetFormValues | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [activeTab, setActiveTab] = React.useState<'details' | 'availability'>('details')
  const [canManageAvailability, setCanManageAvailability] = React.useState(false)

  React.useEffect(() => {
    let cancelled = false
    async function checkAvailabilityPermission() {
      try {
        const result = await readApiResultOrThrow<{ ok?: boolean }>(
          '/api/auth/feature-check',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ features: ['planner.manage_availability'] }),
          },
        )
        if (!cancelled) setCanManageAvailability(result.ok === true)
      } catch (error) {
        reportTelemetryError(error, { module: 'planner', code: 'planner.availability_permission_check_failed' })
        if (!cancelled) setCanManageAvailability(false)
      }
    }
    void checkAvailabilityPermission()
    return () => { cancelled = true }
  }, [])

  React.useEffect(() => {
    if (!rulesetId) return
    const rulesetIdValue = rulesetId
    let cancelled = false
    async function loadRuleSet() {
      if (!cancelled) {
        setError(null)
        setIsNotFound(false)
      }
      try {
        const params = new URLSearchParams({ page: '1', pageSize: '1', ids: rulesetIdValue })
        const payload = await readApiResultOrThrow<RuleSetResponse>(
          `/api/planner/availability-rule-sets?${params.toString()}`,
          undefined,
          { errorMessage: translate('planner.availabilityRuleSets.form.errors.load', 'Failed to load schedule.') },
        )
        const record = Array.isArray(payload.items) ? payload.items[0] : null
        if (!record) {
          if (!cancelled) setIsNotFound(true)
          return
        }
        const customFields = extractCustomFieldEntries(record)
        if (!cancelled) {
          setInitialValues({
            id: record.id,
            name: record.name ?? record.name_raw ?? '',
            description: record.description ?? '',
            timezone: record.timezone ?? 'UTC',
            updatedAt: typeof record.updatedAt === 'string'
              ? record.updatedAt
              : typeof record.updated_at === 'string'
                ? record.updated_at
                : null,
            ...customFields,
          })
        }
      } catch (err) {
        if (!cancelled) {
          reportTelemetryError(err, { module: 'planner', code: 'planner.ruleset_load_failed' })
          if ((err as { status?: number }).status === 404) {
            setIsNotFound(true)
          } else {
            const message = err instanceof Error ? err.message : translate('planner.availabilityRuleSets.form.errors.load', 'Failed to load schedule.')
            setError(message)
          }
        }
      }
    }
    loadRuleSet()
    return () => { cancelled = true }
  }, [rulesetId, translate])

  const handleRulesetUpdated = React.useCallback((next: { updatedAt: string; timezone: string }) => {
    setInitialValues((previous) => previous ? { ...previous, ...next } : previous)
  }, [])

  const handleSubmit = React.useCallback(async (values: AvailabilityRuleSetFormValues) => {
    if (!rulesetId || !canManageAvailability) return
    const timezone = typeof initialValues?.timezone === 'string' && initialValues.timezone.trim().length
      ? initialValues.timezone.trim()
      : 'UTC'
    const payload = buildAvailabilityRuleSetPayload(values, { id: rulesetId, timezone })
    await updateCrud('planner/availability-rule-sets', payload, {
      errorMessage: translate('planner.availabilityRuleSets.form.errors.update', 'Failed to update schedule.'),
    })
    flash(translate('planner.availabilityRuleSets.form.flash.updated', 'Schedule updated.'), 'success')
    router.push('/backend/planner/availability-rulesets')
  }, [canManageAvailability, initialValues?.timezone, router, rulesetId, translate])

  const handleDelete = React.useCallback(async () => {
    if (!rulesetId || !canManageAvailability) return
    // Let a non-ok DELETE (e.g. the 409 optimistic-lock conflict) propagate so
    // CrudForm surfaces the unified conflict bar and skips its success toast.
    // Swallowing the error here made CrudForm treat the delete as successful and
    // show a false "Schedule deleted." toast even though the record was kept.
    await deleteCrud('planner/availability-rule-sets', rulesetId, {
      errorMessage: translate('planner.availabilityRuleSets.form.errors.delete', 'Failed to delete schedule.'),
    })
    flash(translate('planner.availabilityRuleSets.form.flash.deleted', 'Schedule deleted.'), 'success')
    router.push('/backend/planner/availability-rulesets')
  }, [canManageAvailability, router, rulesetId, translate])

  const buildScheduleItems: AvailabilityScheduleItemBuilder = React.useCallback(({ availabilityRules, translate: translateLabel }) => {
    const overrideExdates = Array.from(new Set(
      availabilityRules
        .filter((rule) => rule.kind !== 'unavailability' && parseAvailabilityRuleWindow(rule).repeat === 'once')
        .map((rule) => zonedDateKey(parseAvailabilityRuleWindow(rule).startAt, rule.timezone)),
    ))
    const availabilityItems = availabilityRules.map((rule) => {
      const window = parseAvailabilityRuleWindow(rule)
      const isUnavailable = rule.kind === 'unavailability'
      const titleKey = isUnavailable
        ? 'planner.availabilityRuleSets.availability.title.unavailable'
        : `planner.availabilityRuleSets.availability.title.${window.repeat}`
      const fallback = isUnavailable
        ? 'Unavailable'
        : window.repeat === 'weekly'
          ? 'Weekly availability'
          : window.repeat === 'daily'
            ? 'Daily availability'
            : 'Availability'
      const baseTitle = translateLabel(titleKey, fallback)
      const title = rule.note ? `${baseTitle}: ${rule.note}` : baseTitle
      const exdates = window.repeat === 'once'
        ? rule.exdates ?? []
        : [...(rule.exdates ?? []), ...overrideExdates]
      return {
        id: rule.id,
        kind: isUnavailable ? 'exception' as const : 'availability' as const,
        title,
        startsAt: window.startAt,
        endsAt: window.endAt,
        metadata: { rule: { ...rule, exdates } },
      }
    })
    return availabilityItems
  }, [])

  const tabs = React.useMemo(() => ([
    { id: 'details', label: translate('planner.availabilityRuleSets.tabs.details', 'Details') },
    { id: 'availability', label: translate('planner.availabilityRuleSets.tabs.availability', 'Availability') },
  ]), [translate])

  const backHref = canManageAvailability ? '/backend/planner/availability-rulesets' : '/backend'
  const resolvedInitialValues = initialValues ?? {}

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={translate('planner.availabilityRuleSets.form.errors.notFound', 'Schedule not found.')}
            backHref={backHref}
            backLabel={translate('planner.availabilityRuleSets.actions.backToList', 'Back to schedules')}
          />
        </PageBody>
      </Page>
    )
  }

  if (error && !initialValues) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error} />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <div className="space-y-6">
          <Tabs
            value={activeTab}
            onValueChange={(value) => setActiveTab(value as 'details' | 'availability')}
            variant="underline"
          >
            <TabsList
              className="w-full flex-wrap"
              aria-label={translate('planner.availabilityRuleSets.tabs.label', 'Schedule sections')}
            >
              {tabs.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {activeTab === 'details' ? (
            <AvailabilityRuleSetForm
              title={translate('planner.availabilityRuleSets.form.editTitle', 'Edit schedule')}
              backHref={backHref}
              cancelHref={backHref}
              readOnly={!canManageAvailability}
              initialValues={resolvedInitialValues}
              onSubmit={handleSubmit}
              onDelete={canManageAvailability ? handleDelete : undefined}
              isLoading={!initialValues}
              loadingMessage={translate('planner.availabilityRuleSets.form.loading', 'Loading schedule...')}
            />
          ) : (
            <AvailabilityRulesEditor
              readOnly={!canManageAvailability}
              rulesetUpdatedAt={initialValues?.updatedAt}
              onRulesetUpdated={handleRulesetUpdated}
              subjectType="ruleset"
              subjectId={rulesetId ?? ''}
              initialTimezone={typeof initialValues?.timezone === 'string' ? initialValues.timezone : undefined}
              labelPrefix="planner.availabilityRuleSets"
              mode="availability"
              buildScheduleItems={buildScheduleItems}
            />
          )}
        </div>
      </PageBody>
    </Page>
  )
}
