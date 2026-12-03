"use client"

import * as React from 'react'
import { ChevronLeft, ChevronRight, Download, RefreshCw } from 'lucide-react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import type { ProgressJobDto } from '@open-mercato/ui/backend/progress/useProgressPoll'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import {
  cancelContactsImport,
  fetchContactsPage,
  fetchContactsStatus,
  fetchImportRecord,
  isContactsImportApiError,
  startContactsImport,
} from './api'
import { CompanyDecisionCell } from './CompanyDecisionCell'
import { ChooseCompanyDialog, type ChosenCompany } from './ChooseCompanyDialog'
import { EmailCell, NameCell, SelectCell, StateCell } from './ContactCells'
import { ContactsImportGate } from './ContactsImportGate'
import { resolveStatusGate, type ContactsImportGate as GateState } from './gates'
import { ImportResultPanel } from './ImportResultPanel'
import { errorLabel, hasErrorLabel, importStatusLabel } from './labels'
import { LiveImportProgress } from './LiveImportProgress'
import {
  buildSubmittedItems,
  createDraft,
  selectedDrafts,
  selectionBlockReason,
  summarizeSelection,
  toRequestItems,
  type SelectionBlockReason,
} from './selection'
import { useCursorPager } from './useCursorPager'
import { useRefetchOnVisible } from './useImportRefetchTriggers'
import { guardBlockMessage, reportContactsImportUiError } from './uiErrors'
import {
  MAX_ITEMS_PER_IMPORT,
  isGateCode,
  isTerminalImportStatus,
  type CompanyDecision,
  type ContactCandidate,
  type ContactRowDraft,
  type ContactsImportStatus,
  type ImportRecord,
  type SubmittedImportItem,
} from './types'

const EXTENSION_TABLE_ID = 'channel_ms365.contacts.import'
const IMPORT_MUTATION_CONTEXT_ID = 'channel-ms365-contacts-import'
const IMPORT_RESOURCE_KIND = 'channel_ms365.contact_import'

type ContactRow = ContactCandidate & {
  id: string
  draft: ContactRowDraft
  blockReason: SelectionBlockReason | null
}

type PageSelection = {
  checked: boolean | 'indeterminate'
  disabled: boolean
  onToggle: (checked: boolean) => void
}

const PageSelectionContext = React.createContext<PageSelection | null>(null)

function PageSelectHeader({ label }: { label: string }) {
  const selection = React.useContext(PageSelectionContext)
  return (
    <Checkbox
      checked={selection?.checked ?? false}
      disabled={!selection || selection.disabled}
      onCheckedChange={(checked) => selection?.onToggle(checked === true)}
      aria-label={label}
    />
  )
}

type TrackedImport = { importId: string; progressJobId: string | null }

const IMPORT_ID_PARAM = 'importId'
const IMPORT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readImportIdFromUrl(): string | null {
  if (typeof window === 'undefined') return null
  const value = new URLSearchParams(window.location.search).get(IMPORT_ID_PARAM)
  return value && IMPORT_ID_PATTERN.test(value) ? value : null
}

function writeImportIdToUrl(importId: string | null): void {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (url.searchParams.get(IMPORT_ID_PARAM) === importId) return
  if (importId) url.searchParams.set(IMPORT_ID_PARAM, importId)
  else url.searchParams.delete(IMPORT_ID_PARAM)
  window.history.replaceState(null, '', url)
}

type StatusState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'ready'; status: ContactsImportStatus | null }

function gateFromError(error: unknown): GateState | null {
  if (!isContactsImportApiError(error) || !isGateCode(error.code)) return null
  return {
    kind: error.code,
    organizationId: error.body.organizationId ?? null,
    organizationName: error.body.organizationName ?? null,
  }
}

function queuedRecord(importId: string, progressJobId: string | null, itemCount: number): ImportRecord {
  return {
    id: importId,
    status: 'queued',
    effectiveStatus: 'queued',
    itemCount,
    createdCount: 0,
    skippedCount: 0,
    failedCount: 0,
    errorCode: null,
    progressJobId,
    createdAt: null,
    completedAt: null,
    results: [],
  }
}

export default function ContactsImportPage() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const pager = useCursorPager()
  const { cursor: pagerCursor, recordPage: recordPagerPage, reset: resetPager } = pager
  const [statusState, setStatusState] = React.useState<StatusState>({ phase: 'loading' })
  const [statusToken, setStatusToken] = React.useState(0)
  const [contactsGate, setContactsGate] = React.useState<GateState | null>(null)
  const [contacts, setContacts] = React.useState<ContactCandidate[]>([])
  const [contactsLoading, setContactsLoading] = React.useState(false)
  const [contactsError, setContactsError] = React.useState<string | null>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [drafts, setDrafts] = React.useState<Record<string, ContactRowDraft>>({})
  const [chooseForId, setChooseForId] = React.useState<string | null>(null)
  const [tracked, setTracked] = React.useState<TrackedImport | null>(null)
  const [importRecord, setImportRecord] = React.useState<ImportRecord | null>(null)
  const [submitted, setSubmitted] = React.useState<SubmittedImportItem[] | null>(null)
  const [submitting, setSubmitting] = React.useState(false)
  const [cancelling, setCancelling] = React.useState(false)
  const [liveJob, setLiveJob] = React.useState<ProgressJobDto | null>(null)
  const trackedIdRef = React.useRef<string | null>(null)
  const completedImportsRef = React.useRef<Set<string>>(new Set())
  const scopeVersionRef = React.useRef(scopeVersion)
  scopeVersionRef.current = scopeVersion
  const restoreImportIdRef = React.useRef<string | null | undefined>(undefined)
  if (restoreImportIdRef.current === undefined) restoreImportIdRef.current = readImportIdFromUrl()
  const mountedRef = React.useRef(false)
  const resetScopeVersionRef = React.useRef(scopeVersion)

  React.useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId?: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: IMPORT_MUTATION_CONTEXT_ID,
    blockedMessage: t('channel_ms365.contactsImport.errors.blocked', 'The import was blocked.'),
  })

  const status = statusState.phase === 'ready' ? statusState.status : null
  const statusGate = status ? resolveStatusGate(status) : null
  const gate = statusGate ?? contactsGate
  const canImport = status?.canImport === true
  const canCreateCompanies = status?.canCreateCompanies === true
  const canViewProgress = status?.canViewProgress === true
  const maxItems = status?.policy?.maxItemsPerImport ?? MAX_ITEMS_PER_IMPORT
  const importTerminal = importRecord ? isTerminalImportStatus(importRecord.effectiveStatus) : false
  const importActive = Boolean(tracked) && !importTerminal

  const handleImportRecord = React.useCallback((record: ImportRecord) => {
    if (trackedIdRef.current !== record.id) return
    const terminal = isTerminalImportStatus(record.effectiveStatus)
    const alreadyCompleted = completedImportsRef.current.has(record.id)
    if (!terminal && alreadyCompleted) return
    setImportRecord(record)
    if (!terminal || alreadyCompleted) return
    completedImportsRef.current.add(record.id)
    setLiveJob(null)
    setReloadToken((token) => token + 1)
    const message = t('channel_ms365.contactsImport.flash.completed', '{status}: {created} imported, {skipped} skipped, {failed} failed', {
      status: importStatusLabel(t, record.effectiveStatus),
      created: record.createdCount,
      skipped: record.skippedCount,
      failed: record.failedCount,
    })
    const kind = record.effectiveStatus === 'failed'
      ? 'error'
      : record.effectiveStatus === 'cancelled'
        ? 'info'
        : record.failedCount > 0 ? 'warning' : 'success'
    flash(message, kind)
  }, [t])

  const refreshImport = React.useCallback(async (importId?: string) => {
    const targetId = importId ?? trackedIdRef.current
    if (!targetId) return
    try {
      const record = await fetchImportRecord(targetId)
      handleImportRecord(record)
    } catch (error) {
      if (trackedIdRef.current !== targetId) return
      if (isContactsImportApiError(error) && error.status === 404) {
        trackedIdRef.current = null
        setTracked(null)
        setImportRecord(null)
        if (mountedRef.current) writeImportIdToUrl(null)
        return
      }
      reportContactsImportUiError(error, 'import_refresh')
      flash(errorLabel(t, isContactsImportApiError(error) ? error.code : null), 'error')
    }
  }, [handleImportRecord, t])

  const attachImport = React.useCallback((next: TrackedImport | null) => {
    if ((next?.importId ?? null) !== trackedIdRef.current) setImportRecord(null)
    trackedIdRef.current = next?.importId ?? null
    setTracked(next)
    setLiveJob(null)
    if (mountedRef.current) writeImportIdToUrl(next?.importId ?? null)
  }, [])

  const attachExistingImport = React.useCallback((next: TrackedImport) => {
    if (trackedIdRef.current !== next.importId) setSubmitted(null)
    attachImport(next)
  }, [attachImport])

  const restoreFinishedImport = React.useCallback(async (importId: string, requestScopeVersion: number) => {
    try {
      const record = await fetchImportRecord(importId)
      if (scopeVersionRef.current !== requestScopeVersion || trackedIdRef.current) return
      if (!isTerminalImportStatus(record.effectiveStatus)) {
        if (mountedRef.current) writeImportIdToUrl(null)
        return
      }
      completedImportsRef.current.add(record.id)
      attachExistingImport({ importId: record.id, progressJobId: record.progressJobId })
      handleImportRecord(record)
    } catch (error) {
      reportContactsImportUiError(error, 'import_restore')
      const unrestorable = isContactsImportApiError(error) && (error.status === 403 || error.status === 404)
      if (unrestorable && mountedRef.current && !trackedIdRef.current) writeImportIdToUrl(null)
    }
  }, [attachExistingImport, handleImportRecord])

  React.useEffect(() => {
    if (resetScopeVersionRef.current === scopeVersion) return
    resetScopeVersionRef.current = scopeVersion
    attachImport(null)
    setImportRecord(null)
    setSubmitted(null)
  }, [attachImport, scopeVersion])

  React.useEffect(() => {
    let cancelled = false
    setStatusState({ phase: 'loading' })
    setContactsGate(null)
    setDrafts({})
    setContacts([])
    resetPager()
    fetchContactsStatus()
      .then((loaded) => {
        if (cancelled) return
        setStatusState({ phase: 'ready', status: loaded })
        if (loaded.activeImport) {
          restoreImportIdRef.current = null
          attachExistingImport({ importId: loaded.activeImport.id, progressJobId: loaded.activeImport.progressJobId })
          void refreshImport(loaded.activeImport.id)
          return
        }
        if (resolveStatusGate(loaded)) return
        const restoreImportId = restoreImportIdRef.current
        restoreImportIdRef.current = null
        if (restoreImportId) {
          void restoreFinishedImport(restoreImportId, scopeVersionRef.current)
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const gateState = gateFromError(error)
        if (gateState) {
          setContactsGate(gateState)
          setStatusState({ phase: 'ready', status: null })
          return
        }
        reportContactsImportUiError(error, 'status_load')
        const message = isContactsImportApiError(error) && hasErrorLabel(error.code)
          ? errorLabel(t, error.code)
          : t('channel_ms365.contactsImport.errors.statusLoad', 'Could not load the contacts import status.')
        setStatusState({ phase: 'error', message })
      })
    return () => { cancelled = true }
  }, [attachExistingImport, refreshImport, resetPager, restoreFinishedImport, scopeVersion, statusToken, t])

  const contactsEnabled = statusState.phase === 'ready' && !statusGate && !contactsGate

  React.useEffect(() => {
    if (!contactsEnabled) return
    let cancelled = false
    setContactsLoading(true)
    setContactsError(null)
    fetchContactsPage(pagerCursor)
      .then((page) => {
        if (cancelled) return
        setContacts(page.items)
        recordPagerPage({ hasMore: page.hasMore, nextCursor: page.nextCursor })
        setDrafts((prev) => {
          let changed = false
          const next = { ...prev }
          for (const item of page.items) {
            const draft = next[item.contactId]
            if (draft?.selected && item.state !== 'new') {
              next[item.contactId] = { ...draft, selected: false }
              changed = true
            }
          }
          return changed ? next : prev
        })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const gateState = gateFromError(error)
        if (gateState) {
          setContactsGate(gateState)
          return
        }
        if (isContactsImportApiError(error) && error.code === 'invalid_cursor') {
          flash(errorLabel(t, 'invalid_cursor'), 'warning')
          resetPager()
          setReloadToken((token) => token + 1)
          return
        }
        if (isContactsImportApiError(error) && error.status === 429) {
          setContactsError(errorLabel(t, 'rate_limited'))
          return
        }
        reportContactsImportUiError(error, 'contacts_load')
        setContactsError(
          isContactsImportApiError(error) && hasErrorLabel(error.code)
            ? errorLabel(t, error.code)
            : t('channel_ms365.contactsImport.errors.contactsLoad', 'Could not load your Outlook contacts.'),
        )
      })
      .finally(() => {
        if (!cancelled) setContactsLoading(false)
      })
    return () => { cancelled = true }
  }, [contactsEnabled, pagerCursor, recordPagerPage, reloadToken, resetPager, t])

  useRefetchOnVisible(importActive, () => { void refreshImport() })

  const handleLiveRefetch = React.useCallback(() => { void refreshImport() }, [refreshImport])

  const draftFor = (contact: ContactCandidate): ContactRowDraft =>
    drafts[contact.contactId] ?? createDraft(contact, canCreateCompanies)

  const updateDraft = React.useCallback((contact: ContactCandidate, patch: Partial<ContactRowDraft>) => {
    setDrafts((prev) => {
      const base = prev[contact.contactId] ?? createDraft(contact, canCreateCompanies)
      const merged = { ...base, ...patch }
      const blocked = selectionBlockReason(contact, merged, canImport) !== null
      return { ...prev, [contact.contactId]: blocked ? { ...merged, selected: false } : merged }
    })
  }, [canCreateCompanies, canImport])

  const selected = React.useMemo(() => selectedDrafts(drafts), [drafts])

  const rows = React.useMemo<ContactRow[]>(
    () => contacts.map((contact) => {
      const draft = drafts[contact.contactId] ?? createDraft(contact, canCreateCompanies)
      return { ...contact, id: contact.contactId, draft, blockReason: selectionBlockReason(contact, draft, canImport) }
    }),
    [canCreateCompanies, canImport, contacts, drafts],
  )

  const togglePage = React.useCallback((checked: boolean) => {
    setDrafts((prev) => {
      const next = { ...prev }
      for (const contact of contacts) {
        const base = next[contact.contactId] ?? createDraft(contact, canCreateCompanies)
        if (selectionBlockReason(contact, base, canImport) !== null) continue
        next[contact.contactId] = { ...base, selected: checked }
      }
      return next
    })
  }, [canCreateCompanies, canImport, contacts])

  const pageSelection = React.useMemo<PageSelection>(() => {
    const selectable = rows.filter((row) => row.blockReason === null)
    const selectedCount = selectable.filter((row) => row.draft.selected).length
    const checked = selectable.length > 0 && selectedCount === selectable.length
      ? true
      : selectedCount > 0 ? 'indeterminate' : false
    return { checked, disabled: selectable.length === 0, onToggle: togglePage }
  }, [rows, togglePage])

  const chooseForContact = chooseForId ? contacts.find((contact) => contact.contactId === chooseForId) ?? null : null

  const handleCompanyChosen = React.useCallback((company: ChosenCompany) => {
    if (chooseForContact) {
      updateDraft(chooseForContact, {
        decision: { action: 'link', companyEntityId: company.entityId, displayName: company.displayName },
      })
    }
    setChooseForId(null)
  }, [chooseForContact, updateDraft])

  const columns = React.useMemo<ColumnDef<ContactRow>[]>(() => [
    {
      id: 'select',
      header: () => (
        <PageSelectHeader
          label={t('channel_ms365.contactsImport.selection.selectPage', 'Select all importable contacts on this page')}
        />
      ),
      meta: { maxWidth: '48px' },
      cell: ({ row }) => (
        <SelectCell
          draft={row.original.draft}
          blockReason={row.original.blockReason}
          onToggle={(next) => updateDraft(row.original, { selected: next })}
        />
      ),
    },
    {
      id: 'name',
      header: t('channel_ms365.contactsImport.columns.name', 'Name'),
      meta: { truncate: false },
      cell: ({ row }) => (
        <NameCell
          contact={row.original}
          draft={row.original.draft}
          disabled={!canImport || row.original.state !== 'new'}
          onNameChange={(patch) => updateDraft(row.original, patch)}
        />
      ),
    },
    {
      id: 'email',
      header: t('channel_ms365.contactsImport.columns.email', 'Email'),
      meta: { maxWidth: '240px' },
      cell: ({ row }) => <EmailCell contact={row.original} />,
    },
    {
      id: 'outlookCompany',
      header: t('channel_ms365.contactsImport.columns.outlookCompany', 'Company in Outlook'),
      meta: { maxWidth: '200px', truncate: true, tooltipContent: (row: ContactRow) => row.companyName ?? undefined },
      cell: ({ row }) => row.original.companyName
        ? <span className="text-sm">{row.original.companyName}</span>
        : <span className="text-sm text-muted-foreground">{t('channel_ms365.contactsImport.noValue', '—')}</span>,
    },
    {
      id: 'state',
      header: t('channel_ms365.contactsImport.columns.state', 'State'),
      meta: { truncate: false },
      cell: ({ row }) => <StateCell contact={row.original} />,
    },
    {
      id: 'companyDecision',
      header: t('channel_ms365.contactsImport.columns.companyDecision', 'Company decision'),
      meta: { truncate: false },
      cell: ({ row }) => {
        const contact = row.original
        if (contact.state !== 'new') {
          return <span className="text-sm text-muted-foreground">{t('channel_ms365.contactsImport.noValue', '—')}</span>
        }
        return (
          <CompanyDecisionCell
            contact={contact}
            decision={contact.draft.decision}
            canCreateCompanies={canCreateCompanies}
            disabled={!canImport}
            onChange={(decision: CompanyDecision) => updateDraft(contact, { decision })}
            onChooseOther={() => setChooseForId(contact.contactId)}
          />
        )
      },
    },
  ], [canCreateCompanies, canImport, t, updateDraft])

  const attachActiveImport = React.useCallback(async (submittedScopeVersion: number) => {
    try {
      const loaded = await fetchContactsStatus()
      if (scopeVersionRef.current !== submittedScopeVersion || !loaded.activeImport) return
      attachExistingImport({ importId: loaded.activeImport.id, progressJobId: loaded.activeImport.progressJobId })
      await refreshImport(loaded.activeImport.id)
    } catch (error) {
      reportContactsImportUiError(error, 'status_load')
    }
  }, [attachExistingImport, refreshImport])

  const submitImport = React.useCallback(async (items: SubmittedImportItem[]) => {
    if (!items.length) return
    const submittedScopeVersion = scopeVersionRef.current
    setSubmitting(true)
    try {
      const created = await runMutation({
        operation: () => startContactsImport(toRequestItems(items)),
        context: {
          formId: IMPORT_MUTATION_CONTEXT_ID,
          resourceKind: IMPORT_RESOURCE_KIND,
          retryLastMutation,
        },
        mutationPayload: { itemCount: items.length },
      })
      if (scopeVersionRef.current !== submittedScopeVersion) return
      const submittedIds = new Set(items.map((item) => item.contactId))
      setDrafts((prev) => {
        const next = { ...prev }
        for (const id of submittedIds) {
          if (next[id]) next[id] = { ...next[id], selected: false }
        }
        return next
      })
      setSubmitted(items)
      attachImport({ importId: created.importId, progressJobId: created.progressJobId ?? null })
      setImportRecord(queuedRecord(created.importId, created.progressJobId ?? null, items.length))
      flash(t('channel_ms365.contactsImport.flash.started', 'Import started for {count} contacts.', { count: items.length }), 'info')
    } catch (error) {
      if (scopeVersionRef.current !== submittedScopeVersion) return
      const gateState = gateFromError(error)
      if (gateState) {
        setContactsGate(gateState)
        return
      }
      reportContactsImportUiError(error, 'import_start')
      if (error instanceof ForbiddenError) {
        flash(errorLabel(t, 'forbidden'), 'error')
        return
      }
      if (!isContactsImportApiError(error)) {
        flash(guardBlockMessage(error) ?? errorLabel(t, null), 'error')
        return
      }
      const fieldErrorValues = Object.values(error.body.fieldErrors ?? {})
      const code = error.code
        ?? (fieldErrorValues.some((value) => value.includes('company_not_found')) ? 'company_not_found' : null)
        ?? (error.status === 400 ? 'validation_failed' : null)
        ?? (error.status === 403 ? 'forbidden' : null)
        ?? (error.status === 429 ? 'rate_limited' : null)
      flash(hasErrorLabel(code) ? errorLabel(t, code) : error.body.error ?? errorLabel(t, null), 'error')
      if (code === 'import_in_progress') await attachActiveImport(submittedScopeVersion)
    } finally {
      setSubmitting(false)
    }
  }, [attachActiveImport, attachImport, retryLastMutation, runMutation, t])

  const handleImportClick = React.useCallback(async () => {
    if (!selected.length || selected.length > maxItems) return
    const summary = summarizeSelection(selected)
    const confirmedScopeVersion = scopeVersionRef.current
    const confirmed = await confirm({
      title: t('channel_ms365.contactsImport.confirm.title', 'Import {count} contacts?', { count: summary.people }),
      description: t(
        'channel_ms365.contactsImport.confirm.description',
        'People to create: {people}. Companies to create: {create}. Companies to link: {link}.',
        { people: summary.people, create: summary.companiesToCreate, link: summary.companiesToLink },
      ),
      confirmText: t('channel_ms365.contactsImport.confirm.confirm', 'Import'),
      cancelText: t('channel_ms365.contactsImport.actions.cancel', 'Cancel'),
    })
    if (!confirmed || scopeVersionRef.current !== confirmedScopeVersion) return
    await submitImport(buildSubmittedItems(selected))
  }, [confirm, maxItems, selected, submitImport, t])

  const handleImportAnyway = React.useCallback(async (items: SubmittedImportItem[]) => {
    const confirmedScopeVersion = scopeVersionRef.current
    const confirmed = await confirm({
      title: t('channel_ms365.contactsImport.importAnyway.title', 'Import {count} contacts anyway?', { count: items.length }),
      description: t(
        'channel_ms365.contactsImport.importAnyway.description',
        'An earlier import of these contacts was interrupted, so they may already be in the CRM. Check for duplicates before you continue.',
      ),
      confirmText: t('channel_ms365.contactsImport.importAnyway.confirm', 'Import anyway'),
      cancelText: t('channel_ms365.contactsImport.actions.cancel', 'Cancel'),
      variant: 'warning',
    })
    if (!confirmed || scopeVersionRef.current !== confirmedScopeVersion) return
    await submitImport(items)
  }, [confirm, submitImport, t])

  const handleCancelImport = React.useCallback(async () => {
    const importId = trackedIdRef.current
    if (!importId) return
    setCancelling(true)
    try {
      await runMutation({
        operation: () => cancelContactsImport(importId),
        context: {
          formId: IMPORT_MUTATION_CONTEXT_ID,
          resourceKind: IMPORT_RESOURCE_KIND,
          resourceId: importId,
          retryLastMutation,
        },
        mutationPayload: { importId },
      })
      await refreshImport(importId)
    } catch (error) {
      reportContactsImportUiError(error, 'import_cancel')
      const message = error instanceof ForbiddenError
        ? errorLabel(t, 'forbidden')
        : guardBlockMessage(error) ?? errorLabel(t, isContactsImportApiError(error) ? error.code : null)
      flash(message, 'error')
    } finally {
      setCancelling(false)
    }
  }, [refreshImport, retryLastMutation, runMutation, t])

  if (statusState.phase === 'loading') {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('channel_ms365.contactsImport.loading', 'Loading contacts import…')} />
        </PageBody>
      </Page>
    )
  }

  if (statusState.phase === 'error') {
    return (
      <Page>
        <PageBody>
          <ErrorMessage
            label={statusState.message}
            action={(
              <Button type="button" variant="outline" onClick={() => setStatusToken((token) => token + 1)}>
                {t('channel_ms365.contactsImport.actions.retry', 'Try again')}
              </Button>
            )}
          />
        </PageBody>
      </Page>
    )
  }

  const isQueued = liveJob
    ? liveJob.status === 'pending' || liveJob.meta?.phase === 'queued'
    : importRecord?.effectiveStatus === 'queued'
  const overLimit = selected.length > maxItems

  return (
    <Page>
      <PageBody>
        <div className="space-y-4">
          {gate ? <ContactsImportGate gate={gate} /> : null}
          {!gate && !canImport ? (
            <Alert status="warning">
              <AlertTitle>{t('channel_ms365.contactsImport.gates.importPermission.title', 'You can review contacts but not import them')}</AlertTitle>
              <AlertDescription>
                {t(
                  'channel_ms365.contactsImport.gates.importPermission.description',
                  'Importing requires the "{feature}" permission. Ask an administrator to grant it.',
                  { feature: 'customers.people.manage' },
                )}
              </AlertDescription>
            </Alert>
          ) : null}
          {tracked && importActive ? (
            <section className="space-y-3 rounded-lg border bg-background p-4" data-testid="contacts-import-active">
              <Alert
                status="information"
                action={(
                  <Button type="button" variant="outline" size="sm" disabled={cancelling} onClick={() => void handleCancelImport()}>
                    {t('channel_ms365.contactsImport.actions.cancelImport', 'Cancel import')}
                  </Button>
                )}
              >
                <AlertTitle>
                  {isQueued
                    ? t('channel_ms365.contactsImport.queued.title', 'Import queued')
                    : t('channel_ms365.contactsImport.running.title', 'Import in progress')}
                </AlertTitle>
                <AlertDescription>
                  {isQueued
                    ? t('channel_ms365.contactsImport.queued.description', 'The import starts as soon as a worker is free. You can leave this page.')
                    : t('channel_ms365.contactsImport.running.description', 'Contacts are being imported. You can leave this page; progress is also shown in the top bar.')}
                </AlertDescription>
              </Alert>
              {canViewProgress && tracked.progressJobId ? (
                <LiveImportProgress
                  progressJobId={tracked.progressJobId}
                  onRefetch={handleLiveRefetch}
                  onJobChange={setLiveJob}
                />
              ) : (
                <Button type="button" variant="outline" onClick={() => void refreshImport()}>
                  <RefreshCw aria-hidden="true" />
                  {t('channel_ms365.contactsImport.actions.refreshStatus', 'Refresh status')}
                </Button>
              )}
            </section>
          ) : null}
          {importRecord && importTerminal ? (
            <ImportResultPanel
              record={importRecord}
              submitted={submitted}
              importAnywayPending={submitting}
              onImportAnyway={(items) => void handleImportAnyway(items)}
            />
          ) : null}
          {!gate ? (
            <>
              {status?.channel?.email ? (
                <p className="text-sm text-muted-foreground">
                  {t('channel_ms365.contactsImport.mailbox', 'Contacts from {email}', { email: status.channel.email })}
                </p>
              ) : null}
              <PageSelectionContext.Provider value={pageSelection}>
                <DataTable<ContactRow>
                  title={t('channel_ms365.contactsImport.title', 'Import contacts from Outlook')}
                  titleHeadingLevel={1}
                  extensionTableId={EXTENSION_TABLE_ID}
                  columns={columns}
                  data={rows}
                  isLoading={contactsLoading}
                  error={contactsError}
                  disableRowClick
                  refreshButton={{
                    label: t('channel_ms365.contactsImport.actions.refresh', 'Refresh'),
                    onRefresh: () => setReloadToken((token) => token + 1),
                  }}
                  emptyState={t('channel_ms365.contactsImport.empty', 'No contacts found in your Outlook Contacts folder.')}
                />
              </PageSelectionContext.Provider>
              <nav
                className="flex items-center justify-end gap-2"
                aria-label={t('channel_ms365.contactsImport.pager.label', 'Contacts pages')}
              >
                <Button
                  type="button"
                  variant="outline"
                  disabled={!pager.canGoPrevious || contactsLoading}
                  onClick={pager.goPrevious}
                >
                  <ChevronLeft aria-hidden="true" />
                  {t('channel_ms365.contactsImport.pager.previous', 'Previous')}
                </Button>
                <span className="text-sm text-muted-foreground" data-testid="contacts-import-page-number">
                  {t('channel_ms365.contactsImport.pager.page', 'Page {page}', { page: pager.pageNumber })}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!pager.canGoNext || contactsLoading}
                  onClick={pager.goNext}
                >
                  {t('channel_ms365.contactsImport.pager.next', 'Next')}
                  <ChevronRight aria-hidden="true" />
                </Button>
              </nav>
              <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-background p-3 shadow-sm">
                <div className="flex flex-col">
                  <span className="text-sm font-medium" data-testid="contacts-import-selected-count">
                    {t('channel_ms365.contactsImport.selection.count', '{count} selected', { count: selected.length })}
                  </span>
                  {overLimit ? (
                    <span className="text-xs text-status-error-text">
                      {t('channel_ms365.contactsImport.selection.overLimit', 'You can import at most {max} contacts at once. Deselect {extra} to continue.', {
                        max: maxItems,
                        extra: selected.length - maxItems,
                      })}
                    </span>
                  ) : null}
                  {importActive ? (
                    <span className="text-xs text-muted-foreground">
                      {t('channel_ms365.contactsImport.selection.importRunning', 'Wait for the current import to finish before starting another.')}
                    </span>
                  ) : null}
                </div>
                <Button
                  type="button"
                  onClick={() => void handleImportClick()}
                  disabled={!canImport || selected.length === 0 || overLimit || submitting || importActive}
                >
                  <Download aria-hidden="true" />
                  {t('channel_ms365.contactsImport.actions.import', 'Import {count} contacts', { count: selected.length })}
                </Button>
              </div>
            </>
          ) : null}
        </div>
        <ChooseCompanyDialog
          open={chooseForContact !== null}
          contactLabel={chooseForContact ? draftFor(chooseForContact).label : null}
          onCancel={() => setChooseForId(null)}
          onSelect={handleCompanyChosen}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
