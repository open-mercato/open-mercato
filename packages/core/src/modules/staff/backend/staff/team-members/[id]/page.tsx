"use client"

import * as React from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tabs, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { extractCustomFieldEntries } from '@open-mercato/shared/lib/crud/custom-fields-client'
import { updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { switchTeamMemberSchedule } from '@open-mercato/core/modules/staff/lib/scheduleSwitch'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createTranslatorWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { MemberAvailabilityRulesEditor } from '@open-mercato/core/modules/staff/components/MemberAvailabilityRulesEditor'
import { TeamMemberForm, buildTeamMemberPayload, type TeamMemberFormValues } from '@open-mercato/core/modules/staff/components/TeamMemberForm'
import { buildRecordInjectionContext, useSetCurrentRecordInjectionContext } from '@open-mercato/ui/backend/injection/recordContext'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { NotesSection } from '@open-mercato/ui/backend/detail'
import { ActivitiesSection, type SectionAction } from '@open-mercato/ui/backend/detail'
import { AddressesSection as SharedAddressesSection } from '@open-mercato/ui/backend/detail'
import { ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { renderDictionaryColor, renderDictionaryIcon, ICON_SUGGESTIONS } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { createStaffNotesAdapter } from '@open-mercato/core/modules/staff/components/detail/notesAdapter'
import { createStaffActivitiesAdapter } from '@open-mercato/core/modules/staff/components/detail/activitiesAdapter'
import { createStaffAddressAdapter, createStaffAddressTypesAdapter } from '@open-mercato/core/modules/staff/components/detail/addressesAdapter'
import { MarkdownContent } from '@open-mercato/ui/backend/markdown/MarkdownContent'
import {
  createStaffDictionaryEntry,
  loadStaffDictionary,
  type DictionaryEntryOption,
} from '@open-mercato/core/modules/staff/components/detail/dictionaries'
import { JobHistorySection } from '@open-mercato/core/modules/staff/components/detail/JobHistorySection'
import type { DictionarySelectLabels } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import { Plus } from 'lucide-react'
import { TranslationDrawerAction } from '@open-mercato/core/modules/translations/components/TranslationDrawerAction'
import { SendObjectMessageDialog } from '@open-mercato/ui/backend/messages'

const MARKDOWN_CLASSNAME =
  'text-sm text-muted-foreground break-words [&>*]:mb-2 [&>*:last-child]:mb-0 [&_ul]:ml-4 [&_ul]:list-disc [&_ol]:ml-4 [&_ol]:list-decimal [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:text-xs'

type TeamMemberRecord = {
  id: string
  teamId?: string | null
  team_id?: string | null
  displayName: string
  display_name?: string
  description?: string | null
  userId?: string | null
  user_id?: string | null
  organizationId?: string | null
  organization_id?: string | null
  roleIds?: string[]
  role_ids?: string[]
  roleNames?: string[]
  tags?: string[]
  isActive?: boolean
  is_active?: boolean
  availabilityRuleSetId?: string | null
  availability_rule_set_id?: string | null
  updatedAt?: string | null
  updated_at?: string | null
  user?: { id?: string; email?: string | null } | null
  team?: { id?: string; name?: string | null } | null
  customFields?: Record<string, unknown> | null
} & Record<string, unknown>

type TeamMemberResponse = {
  items?: TeamMemberRecord[]
}

type TeamMemberDetailMutationContext = {
  formId: string
  resourceKind: string
  resourceId?: string
  data: TeamMemberFormValues | null
  retryLastMutation: () => Promise<boolean>
}

export default function StaffTeamMemberDetailPage({ params }: { params?: { id?: string } }) {
  const memberId = params?.id
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const detailTranslator = React.useMemo(() => createTranslatorWithFallback(t), [t])
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [initialValues, setInitialValues] = React.useState<TeamMemberFormValues | null>(null)
  const [memberRecord, setMemberRecord] = React.useState<TeamMemberRecord | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [availabilityRuleSetId, setAvailabilityRuleSetId] = React.useState<string | null>(null)
  const [activePanel, setActivePanel] = React.useState<'details' | 'availability' | 'jobHistory'>('details')
  const detailsDirtyRef = React.useRef(false)
  const panelSwitchConfirmPendingRef = React.useRef(false)
  const handleDetailsDirtyChange = React.useCallback((isDirty: boolean) => {
    detailsDirtyRef.current = isDirty
  }, [])
  const handlePanelChange = React.useCallback((value: string) => {
    const nextPanel = value as 'details' | 'availability' | 'jobHistory'
    if (nextPanel === activePanel) return
    if (activePanel === 'details' && detailsDirtyRef.current) {
      if (panelSwitchConfirmPendingRef.current) return
      panelSwitchConfirmPendingRef.current = true
      void confirm({
        title: t('ui.forms.unsavedChangesTitle', 'Discard unsaved changes?'),
        description: t('ui.forms.unsavedChangesDescription', 'Your edits will be lost if you leave now.'),
        confirmText: t('ui.forms.unsavedChangesDiscard', 'Discard changes'),
        cancelText: t('ui.forms.unsavedChangesKeep', 'Keep editing'),
        variant: 'destructive',
      }).then((confirmed) => {
        if (!confirmed) return
        detailsDirtyRef.current = false
        setActivePanel(nextPanel)
      }).finally(() => {
        panelSwitchConfirmPendingRef.current = false
      })
      return
    }
    setActivePanel(nextPanel)
  }, [activePanel, confirm, t])
  const [activeTab, setActiveTab] = React.useState<'notes' | 'activities' | 'addresses'>('notes')
  const [sectionAction, setSectionAction] = React.useState<SectionAction | null>(null)
  const [activityDictionaryId, setActivityDictionaryId] = React.useState<string | null>(null)
  const [activityTypeEntries, setActivityTypeEntries] = React.useState<DictionaryEntryOption[]>([])
  const flashShownRef = React.useRef(false)

  const mutationContextId = React.useMemo(
    () => (memberId ? `staff.team_member:${memberId}` : 'staff.team_member:pending'),
    [memberId],
  )
  const { runMutation, retryLastMutation } = useGuardedMutation<TeamMemberDetailMutationContext>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const mutationContext = React.useMemo<TeamMemberDetailMutationContext>(
    () => ({
      formId: mutationContextId,
      resourceKind: 'staff.team_member',
      resourceId: memberId,
      data: initialValues,
      retryLastMutation,
    }),
    [initialValues, memberId, mutationContextId, retryLastMutation],
  )
  const runMutationWithContext = React.useCallback(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>): Promise<T> => (
      runMutation({
        operation,
        mutationPayload,
        context: mutationContext,
      })
    ),
    [mutationContext, runMutation],
  )

  const notesAdapter = React.useMemo(
    () => createStaffNotesAdapter(detailTranslator, { runMutation: runMutationWithContext }),
    [detailTranslator, runMutationWithContext],
  )
  const activitiesAdapter = React.useMemo(
    () => createStaffActivitiesAdapter(detailTranslator, { runMutation: runMutationWithContext }),
    [detailTranslator, runMutationWithContext],
  )
  const addressesAdapter = React.useMemo(
    () => createStaffAddressAdapter(detailTranslator, { runMutation: runMutationWithContext }),
    [detailTranslator, runMutationWithContext],
  )
  const addressTypesAdapter = React.useMemo(() => createStaffAddressTypesAdapter(detailTranslator), [detailTranslator])

  const activityTypeLabels = React.useMemo<DictionarySelectLabels>(() => ({
    placeholder: t('staff.teamMembers.detail.activities.dictionary.placeholder', 'Select an activity type'),
    addLabel: t('staff.teamMembers.detail.activities.dictionary.add', 'Add type'),
    addPrompt: t('staff.teamMembers.detail.activities.dictionary.prompt', 'Name the type'),
    dialogTitle: t('staff.teamMembers.detail.activities.dictionary.dialogTitle', 'Add activity type'),
    valueLabel: t('staff.teamMembers.detail.activities.dictionary.valueLabel', 'Name'),
    valuePlaceholder: t('staff.teamMembers.detail.activities.dictionary.valuePlaceholder', 'Name'),
    labelLabel: t('staff.teamMembers.detail.activities.dictionary.labelLabel', 'Label'),
    labelPlaceholder: t('staff.teamMembers.detail.activities.dictionary.labelPlaceholder', 'Display name shown in UI'),
    emptyError: t('staff.teamMembers.detail.activities.dictionary.emptyError', 'Please enter a name'),
    cancelLabel: t('staff.teamMembers.detail.activities.dictionary.cancel', 'Cancel'),
    saveLabel: t('staff.teamMembers.detail.activities.dictionary.save', 'Save'),
    saveShortcutHint: t('staff.teamMembers.detail.activities.dictionary.saveShortcut', '⌘/Ctrl + Enter'),
    errorLoad: t('staff.teamMembers.detail.activities.dictionary.errorLoad', 'Failed to load options'),
    errorSave: t('staff.teamMembers.detail.activities.dictionary.errorSave', 'Failed to save option'),
    loadingLabel: t('staff.teamMembers.detail.activities.dictionary.loading', 'Loading…'),
    manageTitle: t('staff.teamMembers.detail.activities.dictionary.manage', 'Manage dictionary'),
  }), [t])

  const loadActivityOptions = React.useCallback(async () => {
    const { dictionary, entries } = await loadStaffDictionary('activityTypes')
    setActivityDictionaryId(dictionary?.id ?? null)
    setActivityTypeEntries(entries)
    return entries
  }, [])

  const createActivityOption = React.useCallback(
    async (input: { value: string; label?: string; color?: string | null; icon?: string | null }) => {
      const entry = await createStaffDictionaryEntry('activityTypes', input)
      if (!entry) {
        throw new Error(t('staff.teamMembers.detail.activities.dictionary.errorSave', 'Failed to save option'))
      }
      return entry
    },
    [t],
  )

  React.useEffect(() => {
    loadActivityOptions().catch(() => {})
  }, [loadActivityOptions])

  const activityTypeMap = React.useMemo(
    () => new Map(activityTypeEntries.map((entry) => [entry.value, entry])),
    [activityTypeEntries],
  )

  const resolveActivityPresentation = React.useCallback(
    (activity: { activityType: string; appearanceIcon?: string | null; appearanceColor?: string | null }) => {
      const entry = activityTypeMap.get(activity.activityType)
      return {
        label: entry?.label ?? activity.activityType,
        icon: entry?.icon ?? activity.appearanceIcon ?? null,
        color: entry?.color ?? activity.appearanceColor ?? null,
      }
    },
    [activityTypeMap],
  )

  const manageActivityHref = React.useMemo(() => {
    if (!activityDictionaryId) return '/backend/config/dictionaries'
    return `/backend/config/dictionaries?dictionaryId=${encodeURIComponent(activityDictionaryId)}`
  }, [activityDictionaryId])

  const appearanceLabels = React.useMemo(() => ({
    colorLabel: t('staff.teamMembers.detail.activities.appearance.colorLabel', 'Color'),
    colorHelp: t('staff.teamMembers.detail.activities.appearance.colorHelp', 'Pick a highlight color for this entry.'),
    colorClearLabel: t('staff.teamMembers.detail.activities.appearance.colorClear', 'Remove color'),
    iconLabel: t('staff.teamMembers.detail.activities.appearance.iconLabel', 'Icon or emoji'),
    iconPlaceholder: t('staff.teamMembers.detail.activities.appearance.iconPlaceholder', 'Type an emoji or pick one of the suggestions.'),
    iconPickerTriggerLabel: t('staff.teamMembers.detail.activities.appearance.iconBrowse', 'Browse icons and emojis'),
    iconSearchPlaceholder: t('staff.teamMembers.detail.activities.appearance.iconSearchPlaceholder', 'Search icons or emojis…'),
    iconSearchEmptyLabel: t('staff.teamMembers.detail.activities.appearance.iconSearchEmpty', 'No icons match your search.'),
    iconSuggestionsLabel: t('staff.teamMembers.detail.activities.appearance.iconSuggestions', 'Suggestions'),
    iconClearLabel: t('staff.teamMembers.detail.activities.appearance.iconClear', 'Remove icon'),
    previewEmptyLabel: t('staff.teamMembers.detail.activities.appearance.previewEmpty', 'No appearance selected'),
  }), [t])

  const renderCustomFields = React.useCallback((activity: { id?: string; customFields?: Array<{ key: string; label?: string | null; value: unknown }> }) => {
    const entries = Array.isArray(activity.customFields) ? activity.customFields : []
    if (!entries.length) return null
    const emptyLabel = t('staff.teamMembers.detail.activities.customFields.empty', 'Not provided')
    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {entries.map((entry, index) => {
          const label = entry.label ?? entry.key
          const value = entry.value
          const hasValue = !(value == null || value === '' || (Array.isArray(value) && value.length === 0))
          const content = hasValue
            ? Array.isArray(value)
              ? value.map((item) => String(item)).join(', ')
              : String(value)
            : emptyLabel
          return (
            <div
              key={`activity-${activity.id ?? 'row'}-custom-${index}`}
              className="rounded-md border border-border/70 bg-muted/30 px-3 py-2"
            >
              <div className="text-xs font-medium text-muted-foreground">{label}</div>
              <div className="mt-1 text-sm text-foreground">{content}</div>
            </div>
          )
        })}
      </div>
    )
  }, [t])

  React.useEffect(() => {
    if (!memberId) return
    const memberIdValue = memberId
    let cancelled = false
    async function loadMember() {
      if (!cancelled) {
        setError(null)
        setIsNotFound(false)
      }
      try {
        const params = new URLSearchParams({ page: '1', pageSize: '1', ids: memberIdValue })
        const payload = await readApiResultOrThrow<TeamMemberResponse>(
          `/api/staff/team-members?${params.toString()}`,
          undefined,
          { errorMessage: t('staff.teamMembers.form.errors.load', 'Failed to load team member.') },
        )
        const record = Array.isArray(payload.items) ? payload.items[0] : null
        if (!record) {
          if (!cancelled) setIsNotFound(true)
          return
        }
        const customFields = extractCustomFieldEntries(record)
        if (!cancelled) {
          const resolvedTeamId = record.teamId ?? record.team_id ?? null
          const normalizedRoleIds = normalizeStringList(resolvePreferredArray(record.roleIds, record.role_ids))
          setInitialValues({
            id: record.id,
            teamId: resolvedTeamId,
            userId: record.userId ?? record.user_id ?? null,
            displayName: record.displayName ?? record.display_name ?? '',
            description: record.description ?? '',
            roleIds: normalizedRoleIds,
            tags: normalizeStringList(record.tags),
            isActive: record.isActive ?? record.is_active ?? true,
            updatedAt: typeof record.updatedAt === 'string'
              ? record.updatedAt
              : typeof record.updated_at === 'string'
                ? record.updated_at
                : null,
            ...customFields,
          })
          setMemberRecord(record)
          setAvailabilityRuleSetId(
            typeof record.availabilityRuleSetId === 'string'
              ? record.availabilityRuleSetId
              : typeof record.availability_rule_set_id === 'string'
                ? record.availability_rule_set_id
                : null,
          )
        }
      } catch (err) {
        if (!cancelled) {
          if ((err as { status?: number }).status === 404) {
            setIsNotFound(true)
          } else {
            const message = err instanceof Error ? err.message : t('staff.teamMembers.form.errors.load', 'Failed to load team member.')
            setError(message)
          }
        }
      }
    }
    void loadMember()
    return () => { cancelled = true }
  }, [memberId, t])

  React.useEffect(() => {
    if (!searchParams) return
    const created = searchParams.get('created') === '1'
    if (created && !flashShownRef.current) {
      flashShownRef.current = true
      flash(t('staff.teamMembers.flash.createdAvailability', 'Saved. You can now set availability.'), 'success')
      const nextParams = new URLSearchParams(searchParams.toString())
      nextParams.delete('created')
      const nextQuery = nextParams.toString()
      const nextPath = memberId
        ? `/backend/staff/team-members/${encodeURIComponent(memberId)}${nextQuery ? `?${nextQuery}` : ''}`
        : `/backend/staff/team-members${nextQuery ? `?${nextQuery}` : ''}`
      router.replace(nextPath)
    }
  }, [memberId, router, searchParams, t])

  // optimistic-lock-exempt: the inline updateCrud/deleteCrud below run inside the
  // TeamMemberForm <CrudForm> host, which auto-derives the version header from
  // initialValues.updatedAt and surfaces 409 conflicts for both submit and delete.
  // The availability-schedule switch is version-locked separately via
  // switchTeamMemberSchedule (see ../../../../lib/scheduleSwitch).
  const handleSubmit = React.useCallback(async (values: TeamMemberFormValues) => {
    if (!memberId) return
    const payload = buildTeamMemberPayload(values, { id: memberId })
    await updateCrud('staff/team-members', payload, {
      errorMessage: t('staff.teamMembers.form.errors.update', 'Failed to update team member.'),
    })
    flash(t('staff.teamMembers.form.flash.updated', 'Team member updated.'), 'success')
  }, [memberId, t])

  const handleDelete = React.useCallback(async () => {
    if (!memberId) return
    await deleteCrud('staff/team-members', memberId, {
      errorMessage: t('staff.teamMembers.form.errors.delete', 'Failed to delete team member.'),
    })
    flash(t('staff.teamMembers.form.flash.deleted', 'Team member deleted.'), 'success')
    router.push('/backend/staff/team-members')
  }, [memberId, router, t])

  const handleRulesetChange = React.useCallback(async (nextId: string | null) => {
    if (!memberId) return
    const { updatedAt: nextUpdatedAt } = await switchTeamMemberSchedule({
      memberId,
      nextRuleSetId: nextId,
      expectedUpdatedAt: initialValues?.updatedAt,
      t,
    })
    // Advance the optimistic-lock token so the next sequential switch sends the
    // fresh updatedAt instead of the stale one and does not falsely 409 (#2848).
    if (nextUpdatedAt) {
      setInitialValues((prev) => (prev ? { ...prev, updatedAt: nextUpdatedAt } : prev))
    }
    setAvailabilityRuleSetId(nextId)
    flash(t('staff.teamMembers.availability.ruleset.updateSuccess', 'Schedule updated.'), 'success')
  }, [initialValues?.updatedAt, memberId, t])

  const panelTabs = React.useMemo(() => ([
    { id: 'details' as const, label: t('staff.teamMembers.detail.tabs.details', 'Details') },
    { id: 'availability' as const, label: t('staff.teamMembers.detail.tabs.availability', 'Availability') },
    { id: 'jobHistory' as const, label: t('staff.teamMembers.detail.tabs.jobHistory', 'Job history') },
  ]), [t])

  const tabs = React.useMemo(() => ([
    { id: 'notes' as const, label: t('staff.teamMembers.detail.tabs.notes', 'Notes') },
    { id: 'activities' as const, label: t('staff.teamMembers.detail.tabs.activities', 'Activities') },
    { id: 'addresses' as const, label: t('staff.teamMembers.detail.tabs.addresses', 'Addresses') },
  ]), [t])

  const resolvedInitialValues = initialValues ?? {
    roleIds: [],
    isActive: true,
  }

  const displayName = memberRecord?.displayName ?? memberRecord?.display_name ?? resolvedInitialValues.displayName ?? ''
  const teamLabel = memberRecord?.team?.name ?? t('staff.teamMembers.detail.team.unassigned', 'Unassigned team')
  const roleLabels = Array.isArray(memberRecord?.roleNames) && memberRecord?.roleNames.length
    ? memberRecord?.roleNames
    : [t('staff.teamMembers.detail.roles.unassigned', 'No roles assigned')]
  const userEmail = memberRecord?.user?.email ?? null

  // Publish page-load record context to the AppShell-owned `backend:record:current`
  // mount so the enterprise record_locks widget resolves `staff.teamMember` + id
  // explicitly. The resourceKind mirrors the TeamMemberForm `versionHistory` so the held
  // lock matches the save-time conflict surface for the same team member.
  useSetCurrentRecordInjectionContext(
    buildRecordInjectionContext({
      resourceKind: 'staff.teamMember',
      resourceId: memberId || null,
      updatedAt: initialValues?.updatedAt ?? null,
      data: initialValues as Record<string, unknown> | null,
      path: pathname,
    }),
  )

  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('staff.teamMembers.form.errors.notFound', 'Team member not found.')}
            backHref="/backend/staff/team-members"
            backLabel={t('staff.teamMembers.actions.backToList', 'Back to team members')}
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
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Link
                href="/backend/staff/team-members"
                className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
              >
                <span aria-hidden className="mr-1 text-base">←</span>
                <span className="sr-only">{t('staff.teamMembers.detail.back', 'Back to team members')}</span>
              </Link>
              <div className="space-y-1">
                <h1 className="text-2xl font-semibold text-foreground">
                  {displayName || t('staff.teamMembers.detail.untitled', 'Unnamed team member')}
                </h1>
                <p className="text-sm text-muted-foreground">
                  {t('staff.teamMembers.detail.subtitle', 'Team member profile and activity')}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {memberId ? (
                <SendObjectMessageDialog
                  object={{
                    entityModule: 'staff',
                    entityType: 'team_member',
                    entityId: memberId,
                    previewData: {
                      title: displayName,
                      metadata: {
                        [t('staff.teamMembers.detail.fields.team')]: teamLabel,
                        [t('staff.teamMembers.detail.fields.user')]: userEmail ?? t('staff.teamMembers.detail.fields.userEmpty', 'No user linked'),
                        [t('staff.teamMembers.detail.fields.roles')]: roleLabels.join(', '),
                      },
                    },
                  }}
                  viewHref={`/backend/staff/team-members/${memberId}`}
                />
              ) : null}
              <TranslationDrawerAction
                config={memberId ? {
                  entityType: 'staff:staff_team_member',
                  recordId: memberId,
                  baseValues: memberRecord ?? undefined,
                } : null}
              />
            </div>
          </div>

          <Tabs
            value={activePanel}
            onValueChange={handlePanelChange}
            variant="underline"
          >
            <TabsList
              className="w-full flex-wrap"
              aria-label={t('staff.teamMembers.detail.tabs.label', 'Team member sections')}
            >
              {panelTabs.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id}>
                  {tab.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>

          {activePanel === 'details' ? (
            <>
              <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr),minmax(0,1.1fr)]">
                <div className="space-y-6">
                  <div className="rounded-lg border bg-card p-4">
                    <h2 className="mb-4 text-sm font-semibold uppercase text-muted-foreground">
                      {t('staff.teamMembers.detail.highlights', 'Highlights')}
                    </h2>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div>
                        <p className="text-xs font-medium uppercase text-muted-foreground">
                          {t('staff.teamMembers.detail.fields.team', 'Team')}
                        </p>
                        <p className="text-base text-foreground">{teamLabel}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium uppercase text-muted-foreground">
                          {t('staff.teamMembers.detail.fields.roles', 'Roles')}
                        </p>
                        <p className="text-base text-foreground">{roleLabels.join(', ')}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium uppercase text-muted-foreground">
                          {t('staff.teamMembers.detail.fields.user', 'User')}
                        </p>
                        <p className="text-base text-foreground">
                          {userEmail ?? t('staff.teamMembers.detail.fields.userEmpty', 'No user linked')}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs font-medium uppercase text-muted-foreground">
                          {t('staff.teamMembers.detail.fields.status', 'Status')}
                        </p>
                        <p className="text-base text-foreground">
                          {memberRecord?.isActive ?? memberRecord?.is_active
                            ? t('staff.teamMembers.detail.status.active', 'Active')
                            : t('staff.teamMembers.detail.status.inactive', 'Inactive')}
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-lg border bg-card p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <Tabs
                        value={activeTab}
                        onValueChange={(value) => setActiveTab(value as 'notes' | 'activities' | 'addresses')}
                        variant="underline"
                      >
                        <TabsList className="h-auto flex-wrap border-b-0">
                          {tabs.map((tab) => (
                            <TabsTrigger key={tab.id} value={tab.id}>
                              {tab.label}
                            </TabsTrigger>
                          ))}
                        </TabsList>
                      </Tabs>
                      {sectionAction ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={sectionAction.disabled}
                          onClick={() => sectionAction.onClick()}
                        >
                          {sectionAction.icon ?? (activeTab === 'addresses' ? <Plus className="mr-2 h-4 w-4" /> : null)}
                          {sectionAction.label}
                        </Button>
                      ) : null}
                    </div>
                    {activeTab === 'notes' ? (
                      <NotesSection
                        entityId={memberId ?? null}
                        emptyLabel={t('staff.teamMembers.detail.notes.empty', 'No notes yet.')}
                        viewerUserId={null}
                        viewerName={null}
                        viewerEmail={null}
                        addActionLabel={t('staff.teamMembers.detail.notes.add', 'Add note')}
                        emptyState={{
                          title: t('staff.teamMembers.detail.notes.emptyTitle', 'Keep everyone in the loop'),
                          actionLabel: t('staff.teamMembers.detail.notes.emptyAction', 'Add a note'),
                        }}
                        onActionChange={setSectionAction}
                        translator={detailTranslator}
                        labelPrefix="staff.teamMembers.detail.notes"
                        inlineLabelPrefix="staff.teamMembers.detail.inline"
                        dataAdapter={notesAdapter}
                        renderIcon={renderDictionaryIcon}
                        renderColor={renderDictionaryColor}
                        iconSuggestions={ICON_SUGGESTIONS}
                      />
                    ) : null}
                    {activeTab === 'activities' ? (
                      <ActivitiesSection
                        entityId={memberId ?? null}
                        addActionLabel={t('staff.teamMembers.detail.activities.add', 'Log activity')}
                        emptyState={{
                          title: t('staff.teamMembers.detail.activities.emptyTitle', 'No activities yet'),
                          actionLabel: t('staff.teamMembers.detail.activities.emptyAction', 'Add an activity'),
                        }}
                        onActionChange={setSectionAction}
                        dataAdapter={activitiesAdapter}
                        activityTypeLabels={activityTypeLabels}
                        loadActivityOptions={loadActivityOptions}
                        createActivityOption={createActivityOption}
                        resolveActivityPresentation={resolveActivityPresentation}
                        renderCustomFields={renderCustomFields}
                        labelPrefix="staff.teamMembers.detail.activities"
                        renderIcon={renderDictionaryIcon}
                        renderColor={renderDictionaryColor}
                        appearanceLabels={appearanceLabels}
                        manageHref={manageActivityHref}
                        customFieldEntityIds={['staff:staff_team_member_activity']}
                      />
                    ) : null}
                    {activeTab === 'addresses' ? (
                      <SharedAddressesSection
                        entityId={memberId ?? null}
                        emptyLabel={t('staff.teamMembers.detail.addresses.empty', 'No addresses yet.')}
                        addActionLabel={t('staff.teamMembers.detail.addresses.add', 'Add address')}
                        emptyState={{
                          title: t('staff.teamMembers.detail.addresses.emptyTitle', 'No addresses yet'),
                          actionLabel: t('staff.teamMembers.detail.addresses.emptyAction', 'Add an address'),
                        }}
                        onActionChange={setSectionAction}
                        dataAdapter={addressesAdapter}
                        addressTypesAdapter={addressTypesAdapter}
                        labelPrefix="staff.teamMembers.detail.addresses"
                      />
                    ) : null}
                  </div>
                </div>
                <div className="space-y-4">
                  <div className="rounded-lg border bg-card p-4">
                    <h2 className="mb-4 text-sm font-semibold uppercase text-muted-foreground">
                      {t('staff.teamMembers.detail.details', 'Member details')}
                    </h2>
                    <div className="space-y-2">
                      {memberRecord?.description ? (
                        <MarkdownContent body={memberRecord.description} format="markdown" className={MARKDOWN_CLASSNAME} />
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          {t('staff.teamMembers.detail.descriptionEmpty', 'No description provided.')}
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-lg border bg-card p-4">
                <h2 className="mb-4 text-sm font-semibold uppercase text-muted-foreground">
                  {t('staff.teamMembers.detail.formTitle', 'Member settings')}
                </h2>
                <TeamMemberForm
                  embedded
                  trackDirtyWhenEmbedded
                  onDirtyChange={handleDetailsDirtyChange}
                  title={t('staff.teamMembers.form.editTitle', 'Edit team member')}
                  backHref="/backend/staff/team-members"
                  cancelHref="/backend/staff/team-members"
                  successRedirect="/backend/staff/team-members"
                  initialValues={resolvedInitialValues}
                  onSubmit={handleSubmit}
                  onDelete={handleDelete}
                  isLoading={!initialValues}
                  loadingMessage={t('staff.teamMembers.form.loading', 'Loading team member...')}
                />
              </div>
            </>
          ) : activePanel === 'availability' ? (
            <MemberAvailabilityRulesEditor
              subjectId={memberId ?? ''}
              memberUserId={memberRecord?.id === memberId ? memberRecord?.userId ?? memberRecord?.user_id : null}
              memberOrganizationId={memberRecord?.id === memberId ? memberRecord?.organizationId ?? memberRecord?.organization_id : null}
              mode="availability"
              rulesetId={availabilityRuleSetId}
              onRulesetChange={handleRulesetChange}
              allowRuleSetDelete
            />
          ) : (
            <div className="rounded-lg border bg-card p-4">
              <JobHistorySection memberId={memberId ?? null} />
            </div>
          )}
        </div>
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0)
}

function resolvePreferredArray<T>(primary?: T[] | null, fallback?: T[] | null): T[] | undefined {
  if (Array.isArray(primary) && primary.length) return primary
  if (Array.isArray(fallback) && fallback.length) return fallback
  return Array.isArray(primary) ? primary : Array.isArray(fallback) ? fallback : undefined
}
