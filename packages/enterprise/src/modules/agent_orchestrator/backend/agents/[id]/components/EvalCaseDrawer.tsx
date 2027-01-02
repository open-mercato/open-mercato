"use client"

import * as React from 'react'
import { z } from 'zod'
import { Archive, Check } from 'lucide-react'
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
  DrawerBody,
  DrawerFooter,
  DrawerClose,
} from '@open-mercato/ui/primitives/drawer'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Pencil } from 'lucide-react'
import { StatusBadge, type StatusMap } from '@open-mercato/ui/primitives/status-badge'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { JsonBuilder } from '@open-mercato/ui/backend/JsonBuilder'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { CrudForm, type CrudField, type CrudFieldOption } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { ContentHiddenNotice } from '../../../../components/ContentHiddenNotice'
import { formatDateTime } from '../../../../components/types'
import { formatEvalSetOverflow, type EvalCaseStatusResult } from '../../../../components/evalSetOverflow'
import type { StoredCaseMocks } from '../../../../lib/eval/caseMocks'
import { buildMocksFromDraft, createMocksDraft, sameStoredMocks, type MocksDraft } from '../../../../lib/eval/caseMocksDraft'
import { EvalCaseMocksEditor, EvalCaseMocksSummary } from './EvalCaseMocksEditor'

type EvalCaseStatus = 'draft' | 'approved' | 'archived'
type EvalCaseSourceType = 'correction' | 'golden_run' | 'file' | 'manual'

const SOURCE_TYPE_LABEL_KEY: Record<EvalCaseSourceType, string> = {
  correction: 'agent_orchestrator.evalCases.sourceType.correction',
  golden_run: 'agent_orchestrator.evalCases.sourceType.goldenRun',
  file: 'agent_orchestrator.evalCases.sourceType.file',
  manual: 'agent_orchestrator.evalCases.sourceType.manual',
}

function parseSourceType(raw: string | null): EvalCaseSourceType {
  return raw === 'correction' || raw === 'file' || raw === 'manual' ? raw : 'golden_run'
}

const STATUS_TONE: StatusMap<EvalCaseStatus> = {
  draft: 'info',
  approved: 'success',
  archived: 'neutral',
}

type EvalCaseDetail = {
  id: string
  name: string | null
  status: EvalCaseStatus
  sourceType: EvalCaseSourceType
  sourceId: string | null
  agentDefinitionId: string
  processType: string | null
  input: unknown
  expected: unknown
  mocks: StoredCaseMocks | null
  approvedByUserId: string | null
  createdAt: string | null
  updatedAt: string | null
  contentRedacted: boolean
}

type CaseFormValues = {
  agentDefinitionId: string
  name?: string
  processType?: string
  input: string
  expected?: string
  mocks?: MocksDraft
}

export type EvalCaseDrawerProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** `view` opens an existing case by id; `create` shows the authoring form. */
  mode: 'view' | 'create'
  caseId: string | null
  agentId: string
  agentLabel: string
  onChanged: () => void
  /** Open an existing case straight in edit mode, once it has loaded. */
  initialEditing?: boolean
}

function readString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return ''
}

function mapDetail(record: Record<string, unknown>): EvalCaseDetail | null {
  const id = readString(record, 'id')
  if (!id) return null
  const statusRaw = readString(record, 'status')
  const sourceTypeRaw = readString(record, 'source_type', 'sourceType')
  return {
    id,
    name: readString(record, 'name') || null,
    status: statusRaw === 'approved' ? 'approved' : statusRaw === 'archived' ? 'archived' : 'draft',
    sourceType: parseSourceType(sourceTypeRaw),
    sourceId: readString(record, 'source_id', 'sourceId'),
    agentDefinitionId: readString(record, 'agent_definition_id', 'agentDefinitionId'),
    processType: readString(record, 'process_type', 'processType') || null,
    input: record.input ?? null,
    expected: record.expected ?? null,
    mocks: (record.mocks as StoredCaseMocks | null | undefined) ?? null,
    approvedByUserId: readString(record, 'approved_by_user_id', 'approvedByUserId') || null,
    createdAt: readString(record, 'created_at', 'createdAt') || null,
    updatedAt: readString(record, 'updated_at', 'updatedAt') || null,
    contentRedacted: record.contentRedacted === true,
  }
}

function MetaRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-2">
      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="text-sm text-foreground">{value}</span>
    </div>
  )
}

/**
 * Per-agent eval-case drawer. In `view` mode it fetches the full case
 * (`GET /eval-cases/{id}` — input/expected are encrypted and only returned by
 * that route) and offers Approve/Archive; in `create` mode it authors a new case
 * with the agent prefilled to the host agent.
 */
export function EvalCaseDrawer({ open, onOpenChange, mode, caseId, agentId, agentLabel, onChanged, initialEditing }: EvalCaseDrawerProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const scopeVersion = useOrganizationScopeVersion()
  const [detail, setDetail] = React.useState<EvalCaseDetail | null>(null)
  const [isLoading, setIsLoading] = React.useState(false)
  const [isBusy, setIsBusy] = React.useState(false)

  const { runMutation, retryLastMutation } = useGuardedMutation<{ retryLastMutation: () => Promise<boolean> }>({
    contextId: 'agent_orchestrator.agentDetail.evalCase',
    blockedMessage: t('agent_orchestrator.evalCases.flash.actionError'),
  })

  const loadGenerationRef = React.useRef(0)

  const load = React.useCallback(async (opts?: { silent?: boolean }) => {
    if (!caseId) return
    const generation = ++loadGenerationRef.current
    if (!opts?.silent) setIsLoading(true)
    const call = await apiCall<Record<string, unknown>>(
      `/api/agent_orchestrator/eval-cases/${encodeURIComponent(caseId)}`,
      undefined,
      { fallback: {} },
    )
    if (generation !== loadGenerationRef.current) return
    setDetail(call.ok && call.result ? mapDetail(call.result) : null)
    setIsLoading(false)
  }, [caseId])

  React.useEffect(() => {
    setEditing(false)
    if (!open || mode !== 'view' || !caseId) {
      setDetail(null)
      return
    }
    setDetail(null)
    void load()
    return () => {
      loadGenerationRef.current += 1
    }
  }, [open, mode, caseId, load, scopeVersion])

  const changeStatus = React.useCallback(async (action: 'approve' | 'archive') => {
    if (!detail) return
    setIsBusy(true)
    try {
      const call = await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(
            buildOptimisticLockHeader(detail.updatedAt),
            () => apiCallOrThrow<EvalCaseStatusResult>(
              `/api/agent_orchestrator/eval-cases/${encodeURIComponent(detail.id)}/${action}`,
              { method: 'POST' },
            ),
          ),
        context: { retryLastMutation },
      })
      const overflow = call.result?.evalSetOverflow
      if (overflow) {
        flash(formatEvalSetOverflow(t, overflow), 'warning')
      } else {
        flash(
          t(action === 'approve' ? 'agent_orchestrator.evalCases.flash.approved' : 'agent_orchestrator.evalCases.flash.archived'),
          'success',
        )
      }
      await load({ silent: true })
      onChanged()
    } catch (err) {
      if (!surfaceRecordConflict(err, t)) flash(t('agent_orchestrator.evalCases.flash.actionError'), 'error')
    } finally {
      setIsBusy(false)
    }
  }, [detail, runMutation, retryLastMutation, load, onChanged, t])

  // Inline edit of an existing case: its name and the golden `expected` output
  // (edited with the JSON tree builder). `input` stays read-only — it defines
  // what live runs this case golden-matches, so editing it here would silently
  // change the match key.
  const [editing, setEditing] = React.useState(false)
  const [editName, setEditName] = React.useState('')
  const [editExpected, setEditExpected] = React.useState<unknown>({})
  const [editMocks, setEditMocks] = React.useState<MocksDraft>(() => createMocksDraft(null))
  const [showMockErrors, setShowMockErrors] = React.useState(false)
  const initialEditAppliedRef = React.useRef(false)

  const startEdit = React.useCallback(() => {
    if (!detail) return
    setEditName(detail.name ?? '')
    setEditExpected(detail.expected ?? {})
    setEditMocks(createMocksDraft(detail.mocks))
    setShowMockErrors(false)
    setEditing(true)
  }, [detail])

  React.useEffect(() => {
    if (!open) {
      initialEditAppliedRef.current = false
      return
    }
    if (!initialEditing || initialEditAppliedRef.current || !detail || detail.status === 'archived' || detail.contentRedacted) return
    initialEditAppliedRef.current = true
    startEdit()
  }, [open, initialEditing, detail, startEdit])

  const saveEdit = React.useCallback(async () => {
    if (!detail) return
    const built = buildMocksFromDraft(editMocks)
    if (!built.ok) {
      setShowMockErrors(true)
      flash(t('agent_orchestrator.evalCases.mocks.errors.invalid'), 'error')
      return
    }
    // Only changed fields are sent: an untouched missing `expected` must not become `{}`
    // and count as a content change that removes the approval.
    const changes: Record<string, unknown> = {}
    const name = editName.trim() || null
    if (name !== detail.name) changes.name = name
    if (!sameStoredMocks(editExpected, detail.expected ?? {})) changes.expected = editExpected
    if (!sameStoredMocks(built.mocks, detail.mocks)) changes.mocks = built.mocks
    if (Object.keys(changes).length === 0) {
      setEditing(false)
      return
    }
    setIsBusy(true)
    try {
      await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(
            buildOptimisticLockHeader(detail.updatedAt),
            () => apiCallOrThrow('/api/agent_orchestrator/eval-cases', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: detail.id, ...changes }),
            }),
          ),
        context: { retryLastMutation },
      })
      flash(t('agent_orchestrator.evalCases.flash.saved', 'Case saved.'), 'success')
      setEditing(false)
      await load({ silent: true })
      onChanged()
    } catch (err) {
      if (!surfaceRecordConflict(err, t)) flash(t('agent_orchestrator.evalCases.flash.actionError'), 'error')
    } finally {
      setIsBusy(false)
    }
  }, [detail, editName, editExpected, editMocks, runMutation, retryLastMutation, load, onChanged, t])

  const createSchema = React.useMemo(
    () =>
      z.object({
        agentDefinitionId: z.string().min(1, 'agent_orchestrator.evalCases.form.errors.agentRequired'),
        name: z.string().optional(),
        processType: z.string().optional(),
        input: z.string().min(1, 'agent_orchestrator.evalCases.form.errors.inputRequired'),
        expected: z.string().optional(),
        mocks: z.custom<MocksDraft>().optional(),
      }),
    [],
  )

  const agentOptions = React.useMemo<CrudFieldOption[]>(
    () => [{ value: agentId, label: agentLabel || agentId }],
    [agentId, agentLabel],
  )

  const createFields = React.useMemo<CrudField[]>(
    () => [
      {
        id: 'agentDefinitionId',
        label: t('agent_orchestrator.evalCases.form.agent'),
        type: 'combobox',
        options: agentOptions,
        seedOptions: agentOptions,
        allowCustomValues: true,
        required: true,
      },
      {
        id: 'name',
        label: t('agent_orchestrator.evalCases.form.name', 'Name'),
        type: 'text',
        description: t('agent_orchestrator.evalCases.form.nameHint', 'Optional label shown in the cases list.'),
      },
      {
        id: 'processType',
        label: t('agent_orchestrator.evalCases.form.processType'),
        type: 'text',
        description: t('agent_orchestrator.evalCases.form.processTypeHint'),
      },
      {
        id: 'input',
        label: t('agent_orchestrator.evalCases.form.input'),
        type: 'textarea',
        description: t('agent_orchestrator.evalCases.form.jsonHint'),
        required: true,
      },
      {
        id: 'expected',
        label: t('agent_orchestrator.evalCases.form.expected'),
        type: 'textarea',
        description: t('agent_orchestrator.evalCases.form.jsonHint'),
      },
      {
        id: 'mocks',
        label: t('agent_orchestrator.evalCases.mocks.section'),
        type: 'custom',
        component: ({ value, setValue, values, error, disabled }) => (
          <EvalCaseMocksEditor
            value={(value as MocksDraft | undefined) ?? createMocksDraft(null)}
            onChange={setValue}
            agentId={String(values?.agentDefinitionId ?? agentId)}
            showErrors={Boolean(error)}
            disabled={disabled}
          />
        ),
      },
    ],
    [t, agentOptions, agentId],
  )

  const createInitialValues = React.useMemo(
    () => ({ agentDefinitionId: agentId, input: '', mocks: createMocksDraft(null) }),
    [agentId],
  )

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent
        side="right"
        className="max-w-xl"
        onKeyDown={(event) => {
          if (!editing || !(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return
          event.preventDefault()
          if (!isBusy) void saveEdit()
        }}
      >
        <DrawerHeader>
          <span className="text-xs font-medium uppercase tracking-wide text-brand-violet">
            {t('agent_orchestrator.agentDetail.evaluation.section.cases', 'Cases')}
          </span>
          <DrawerTitle>
            {mode === 'create'
              ? t('agent_orchestrator.evalCases.form.createTitle')
              : t('agent_orchestrator.agentDetail.evaluation.cases.viewTitle', 'Evaluation case')}
          </DrawerTitle>
          <DrawerDescription>{agentLabel || agentId}</DrawerDescription>
        </DrawerHeader>

        {mode === 'create' ? (
          <DrawerBody className="pb-6">
            <CrudForm<CaseFormValues>
              embedded
              fields={createFields}
              initialValues={createInitialValues}
              entityIds={['agent_orchestrator:agent_eval_case']}
              schema={createSchema}
              submitLabel={t('agent_orchestrator.evalCases.form.submit')}
              onSubmit={async (values) => {
                let parsedInput: unknown
                try {
                  parsedInput = JSON.parse(values.input)
                } catch {
                  const message = t('agent_orchestrator.evalCases.form.errors.inputJson')
                  throw createCrudFormError(message, { input: message })
                }
                let parsedExpected: unknown
                const expectedRaw = values.expected?.trim() ?? ''
                if (expectedRaw) {
                  try {
                    parsedExpected = JSON.parse(expectedRaw)
                  } catch {
                    const message = t('agent_orchestrator.evalCases.form.errors.expectedJson')
                    throw createCrudFormError(message, { expected: message })
                  }
                }
                const built = buildMocksFromDraft(values.mocks ?? createMocksDraft(null))
                if (!built.ok) {
                  const message = t('agent_orchestrator.evalCases.mocks.errors.invalid')
                  throw createCrudFormError(message, { mocks: message })
                }
                const processType = values.processType?.trim() ?? ''
                await createCrud('agent_orchestrator/eval-cases', {
                  agentDefinitionId: values.agentDefinitionId,
                  name: values.name?.trim() || undefined,
                  input: parsedInput,
                  expected: expectedRaw ? parsedExpected : undefined,
                  processType: processType || undefined,
                  mocks: built.mocks ?? undefined,
                })
                flash(t('agent_orchestrator.evalCases.flash.created'), 'success')
                onOpenChange(false)
                onChanged()
              }}
            />
          </DrawerBody>
        ) : (
          <>
            <DrawerBody className="space-y-5 pb-6">
              {isLoading ? (
                <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                  <Spinner className="size-4" />
                  {t('agent_orchestrator.agentDetail.evaluation.cases.loading', 'Loading case…')}
                </div>
              ) : !detail ? (
                <p className="py-6 text-sm text-muted-foreground">
                  {t('agent_orchestrator.agentDetail.evaluation.cases.loadError', 'Could not load this case.')}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge variant={STATUS_TONE[detail.status]} dot>
                      {t(`agent_orchestrator.evalCases.status.${detail.status}`)}
                    </StatusBadge>
                    <span className="text-xs text-muted-foreground">
                      {t(SOURCE_TYPE_LABEL_KEY[detail.sourceType])}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">{detail.id}</span>
                  </div>

                  <section className="space-y-2">
                    <SectionHeader title={t('agent_orchestrator.evalCases.form.name', 'Name')} />
                    {editing ? (
                      <Input
                        value={editName}
                        onChange={(event) => setEditName(event.target.value)}
                        placeholder={t('agent_orchestrator.evalCases.form.nameHint', 'Optional label shown in the cases list.')}
                      />
                    ) : (
                      <p className={detail.name ? 'text-sm font-medium text-foreground' : 'text-sm text-muted-foreground'}>
                        {detail.name || t('agent_orchestrator.evalCases.col.unnamed', 'Unnamed case')}
                      </p>
                    )}
                  </section>

                  <section className="space-y-2">
                    <SectionHeader title={t('agent_orchestrator.evalCases.detail.input')} />
                    {detail.contentRedacted ? (
                      <ContentHiddenNotice />
                    ) : detail.input == null ? (
                      <p className="text-sm text-muted-foreground">{t('agent_orchestrator.evalCases.detail.noPayload')}</p>
                    ) : (
                      <JsonDisplay data={detail.input} maxHeight="16rem" />
                    )}
                  </section>

                  <section className="space-y-2">
                    <SectionHeader title={t('agent_orchestrator.evalCases.detail.expected')} />
                    {detail.contentRedacted ? (
                      <ContentHiddenNotice />
                    ) : editing ? (
                      <JsonBuilder value={editExpected} onChange={setEditExpected} />
                    ) : detail.expected == null ? (
                      <p className="text-sm text-muted-foreground">{t('agent_orchestrator.evalCases.detail.noPayload')}</p>
                    ) : (
                      <JsonDisplay data={detail.expected} maxHeight="16rem" />
                    )}
                  </section>

                  <section className="space-y-2">
                    <SectionHeader title={t('agent_orchestrator.evalCases.mocks.section')} />
                    {detail.contentRedacted ? (
                      <ContentHiddenNotice />
                    ) : editing ? (
                      <EvalCaseMocksEditor
                        value={editMocks}
                        onChange={setEditMocks}
                        agentId={detail.agentDefinitionId}
                        showErrors={showMockErrors}
                        approved={detail.status === 'approved'}
                        disabled={isBusy}
                      />
                    ) : (
                      <EvalCaseMocksSummary mocks={detail.mocks} />
                    )}
                  </section>

                  <section className="space-y-2">
                    <SectionHeader title={t('agent_orchestrator.agentDetail.evaluation.cases.provenance', 'Provenance')} />
                    <div className="grid gap-3 sm:grid-cols-2">
                      <MetaRow
                        label={t('agent_orchestrator.evalCases.col.sourceType')}
                        value={t(SOURCE_TYPE_LABEL_KEY[detail.sourceType])}
                      />
                      <MetaRow
                        label={t('agent_orchestrator.evalCases.col.sourceId')}
                        value={<span className="font-mono text-xs">{detail.sourceId || '—'}</span>}
                      />
                      <MetaRow
                        label={t('agent_orchestrator.evalCases.detail.processType')}
                        value={<span className="font-mono text-xs">{detail.processType ?? '—'}</span>}
                      />
                      <MetaRow
                        label={t('agent_orchestrator.evalCases.detail.approvedBy')}
                        value={<span className="font-mono text-xs">{detail.approvedByUserId ?? '—'}</span>}
                      />
                      <MetaRow
                        label={t('agent_orchestrator.evalCases.col.created')}
                        value={formatDateTime(detail.createdAt, locale, dateLocaleSettings) ?? '—'}
                      />
                      <MetaRow
                        label={t('agent_orchestrator.evalCases.detail.updated')}
                        value={formatDateTime(detail.updatedAt, locale, dateLocaleSettings) ?? '—'}
                      />
                    </div>
                  </section>
                </>
              )}
            </DrawerBody>
            <DrawerFooter>
              {editing ? (
                <>
                  <Button type="button" variant="outline" disabled={isBusy} onClick={() => setEditing(false)}>
                    {t('agent_orchestrator.evalCases.actions.cancel', 'Cancel')}
                  </Button>
                  <Button type="button" disabled={isBusy} onClick={() => { void saveEdit() }}>
                    <Check className="size-4" />
                    {t('agent_orchestrator.evalCases.actions.save', 'Save')}
                  </Button>
                </>
              ) : (
                <>
                  <DrawerClose asChild>
                    <Button type="button" variant="outline">
                      {t('agent_orchestrator.evalCases.detail.back')}
                    </Button>
                  </DrawerClose>
                  {detail && detail.status !== 'archived' && !detail.contentRedacted ? (
                    <Button type="button" variant="outline" disabled={isBusy} onClick={startEdit}>
                      <Pencil className="size-4" />
                      {t('agent_orchestrator.evalCases.actions.edit', 'Edit')}
                    </Button>
                  ) : null}
                  {detail && detail.status === 'draft' ? (
                    <Button type="button" size="default" disabled={isBusy} onClick={() => { void changeStatus('approve') }}>
                      <Check className="size-4" />
                      {t('agent_orchestrator.evalCases.actions.approve')}
                    </Button>
                  ) : null}
                  {detail && (detail.status === 'draft' || detail.status === 'approved') ? (
                    <Button type="button" variant="outline" disabled={isBusy} onClick={() => { void changeStatus('archive') }}>
                      <Archive className="size-4" />
                      {t('agent_orchestrator.evalCases.actions.archive')}
                    </Button>
                  ) : null}
                </>
              )}
            </DrawerFooter>
          </>
        )}
      </DrawerContent>
    </Drawer>
  )
}

export default EvalCaseDrawer
