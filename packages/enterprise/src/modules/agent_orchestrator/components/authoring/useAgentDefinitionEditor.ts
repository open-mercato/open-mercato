"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { dismissRecordConflict, surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  buildManagedProposalSchema,
  defaultResearchSchema,
  initialCreateForm,
  recordToForm,
  serializeEditorPayload,
  type AgentDefinitionDetailDto,
  type AgentDefinitionFormState,
  type AgentDefinitionRecordDto,
  type AuthoringCatalogDto,
  type AuthoringResultKind,
  type VisualFieldRow,
} from './types'
import { extractProposalPayloadSchema, updateProposalAllowedActions, validateOutcomeSchemaClient } from './schemaValidation'
import { parseSampleInputObject } from './orbTokenEstimate'
import type { AuthoringConfirmKind } from './AuthoringConfirmDialog'
import {
  translateAuthoringFieldErrors,
  translateAuthoringValidationMessage,
} from '../../lib/authoring/validationMessages'
import { runErrorStateFromBody } from '../playgroundRunError'
import { createClientRunId } from '../useAgentRunProgress'
import type { InlineDraftTestOutcome, InlineDraftTestState } from './InlineDraftTestResult'

const EMPTY_CATALOG: AuthoringCatalogDto = {
  tools: [],
  skills: [],
  allowedActions: [],
  providers: [],
  resolvedDefault: null,
  availableFeatures: [],
}

export function useAgentDefinitionEditor(mode: 'create' | 'edit', agentId?: string) {
  const t = useT()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const { payload: chromePayload, isReady: chromeReady, isLoading: chromeLoading } = useBackendChrome()
  const currentOrgId = chromePayload?.currentOrganization?.id ?? null
  const errorBannerRef = React.useRef<HTMLDivElement | null>(null)
  const loadedScopeKeyRef = React.useRef<string | null>(null)
  const scopeGenerationRef = React.useRef(0)
  const testAbortRef = React.useRef<AbortController | null>(null)
  const testAttemptRef = React.useRef(0)

  const [createdAgentId, setCreatedAgentId] = React.useState<string | null>(null)
  const effectiveMode: 'create' | 'edit' = mode === 'edit' || createdAgentId ? 'edit' : 'create'
  const effectiveAgentId = agentId ?? createdAgentId ?? undefined

  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState(false)
  const [notFound, setNotFound] = React.useState(false)
  const [orgScopeRequired, setOrgScopeRequired] = React.useState(false)
  const [catalog, setCatalog] = React.useState<AuthoringCatalogDto>(EMPTY_CATALOG)
  const [detail, setDetail] = React.useState<AgentDefinitionDetailDto | null>(null)
  const [form, setForm] = React.useState<AgentDefinitionFormState>(() => initialCreateForm())
  const [savedFormSnapshot, setSavedFormSnapshot] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string[]>>({})
  const [confirmKind, setConfirmKind] = React.useState<AuthoringConfirmKind | null>(null)
  const [reloadKey, setReloadKey] = React.useState(0)
  const [pendingVisualFields, setPendingVisualFields] = React.useState<VisualFieldRow[] | null>(null)
  const visualFieldsValid = pendingVisualFields === null
  const [testState, setTestState] = React.useState<InlineDraftTestState>({ phase: 'idle' })

  React.useEffect(() => {
    return () => {
      testAbortRef.current?.abort()
    }
  }, [])

  const { runMutation, retryLastMutation } = useGuardedMutation<{ retryLastMutation: () => Promise<boolean> }>({
    contextId: 'agent_orchestrator.agent_definitions.editor',
    blockedMessage: t('agent_orchestrator.proposal.flash.blocked', 'Action blocked'),
  })

  const showError = React.useCallback((message: string, nextFieldErrors: Record<string, string[]> = {}) => {
    setErrorMessage(message)
    setFieldErrors(nextFieldErrors)
    flash(message, 'error')
    requestAnimationFrame(() => {
      errorBannerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      errorBannerRef.current?.focus()
    })
  }, [])

  React.useEffect(() => {
    const scopeKey = `${effectiveMode}:${effectiveAgentId ?? ''}:${scopeVersion}:${reloadKey}:${currentOrgId ?? ''}`
    const resetInlineTest = () => {
      scopeGenerationRef.current += 1
      testAbortRef.current?.abort()
      testAbortRef.current = null
      setTestState({ phase: 'idle' })
    }
    if (chromeReady && !chromeLoading && currentOrgId == null) {
      loadedScopeKeyRef.current = null
      resetInlineTest()
      setDetail(null)
      setSavedFormSnapshot(null)
      setPendingVisualFields(null)
      setConfirmKind(null)
      setLoadError(false)
      setNotFound(false)
      setOrgScopeRequired(true)
      setLoading(false)
      return
    }
    if (loadedScopeKeyRef.current === scopeKey) {
      return
    }
    if (chromeLoading) {
      resetInlineTest()
      setDetail(null)
      setSavedFormSnapshot(null)
      setPendingVisualFields(null)
      setConfirmKind(null)
      setLoadError(false)
      setNotFound(false)
      setOrgScopeRequired(false)
      setLoading(true)
      return
    }
    resetInlineTest()
    setOrgScopeRequired(false)
    let cancelled = false
    async function load() {
      setDetail(null)
      setSavedFormSnapshot(null)
      setPendingVisualFields(null)
      setConfirmKind(null)
      setErrorMessage(null)
      setFieldErrors({})
      setLoading(true)
      setLoadError(false)
      setNotFound(false)
      const [catCall, defCall] = await Promise.all([
        apiCall<AuthoringCatalogDto & { code?: string }>('/api/agent_orchestrator/agent-definitions/catalog'),
        effectiveMode === 'edit' && effectiveAgentId
          ? apiCall<AgentDefinitionDetailDto & { code?: string }>(
              `/api/agent_orchestrator/agent-definitions/${encodeURIComponent(effectiveAgentId)}`,
            )
          : Promise.resolve(null),
      ])
      if (cancelled) return
      if (catCall.status === 400 && catCall.result?.code === 'organization_scope_required') {
        loadedScopeKeyRef.current = null
        setDetail(null)
        setSavedFormSnapshot(null)
        setConfirmKind(null)
        setOrgScopeRequired(true)
        setLoading(false)
        return
      }
      if (effectiveMode === 'edit') {
        if (!defCall || defCall.status === 404) {
          loadedScopeKeyRef.current = scopeKey
          setDetail(null)
          setSavedFormSnapshot(null)
          setConfirmKind(null)
          setNotFound(true)
          setLoading(false)
          return
        }
        if (defCall.status === 400 && defCall.result?.code === 'organization_scope_required') {
          loadedScopeKeyRef.current = null
          setDetail(null)
          setSavedFormSnapshot(null)
          setConfirmKind(null)
          setOrgScopeRequired(true)
          setLoading(false)
          return
        }
      }
      if (!catCall.ok || !catCall.result || (effectiveMode === 'edit' && (!defCall?.ok || !defCall.result))) {
        loadedScopeKeyRef.current = null
        setDetail(null)
        setSavedFormSnapshot(null)
        setConfirmKind(null)
        setLoadError(true)
        setLoading(false)
        return
      }
      loadedScopeKeyRef.current = scopeKey
      setCatalog(catCall.result)
      if (effectiveMode === 'edit' && defCall?.result) {
        setDetail(defCall.result)
        const active = defCall.result.draft ?? defCall.result.published ?? defCall.result.latestArchived
        if (active) {
          const nextForm = recordToForm(active)
          setForm(nextForm)
          setSavedFormSnapshot(JSON.stringify(nextForm))
          setPendingVisualFields(null)
        } else {
          setSavedFormSnapshot(null)
        }
      }
      setLoading(false)
    }
    void load().catch(() => {
      if (cancelled) return
      loadedScopeKeyRef.current = null
      setDetail(null)
      setSavedFormSnapshot(null)
      setConfirmKind(null)
      setLoadError(true)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [effectiveMode, effectiveAgentId, scopeVersion, reloadKey, chromeReady, chromeLoading, currentOrgId])

  const hasUnsavedChanges = React.useMemo(() => {
    if (effectiveMode !== 'edit' || savedFormSnapshot === null) return false
    if (!visualFieldsValid) return true
    return JSON.stringify(form) !== savedFormSnapshot
  }, [effectiveMode, savedFormSnapshot, visualFieldsValid, form])

  const requestConfirmKind = React.useCallback(
    (nextKind: AuthoringConfirmKind | null) => {
      if (nextKind === 'publish' && hasUnsavedChanges) {
        setConfirmKind(null)
        showError(
          t(
            'agent_orchestrator.authoring.errors.saveBeforePublish',
            'Save your draft changes before publishing.',
          ),
        )
        return
      }
      setConfirmKind(nextKind)
    },
    [hasUnsavedChanges, showError, t],
  )

  const inheritedTools = React.useMemo(() => {
    const set = new Set<string>()
    for (const s of catalog.skills) {
      if (form.skills.includes(s.id)) s.tools.forEach((id) => set.add(id))
    }
    return set
  }, [catalog.skills, form.skills])

  const updateField = <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  const updateOutcomeSchema = (outcomeSchema: Record<string, unknown>, jsonText?: string) => {
    setPendingVisualFields(null)
    setForm((prev) => ({ ...prev, outcomeSchema, outcomeSchemaText: jsonText ?? JSON.stringify(outcomeSchema, null, 2) }))
  }

  const handleResultKindChange = (nextKind: AuthoringResultKind) => {
    setForm((prev) => {
      if (nextKind === prev.resultKind) return prev
      const nextSchema =
        nextKind === 'proposal'
          ? buildManagedProposalSchema(extractProposalPayloadSchema(prev.outcomeSchema) ?? {}, prev.allowedActions)
          : defaultResearchSchema()
      return {
        ...prev,
        resultKind: nextKind,
        actionScopeMode: 'selected',
        allowedActions: nextKind === 'research' ? [] : prev.allowedActions,
        outcomeSchema: nextSchema,
        outcomeSchemaText: JSON.stringify(nextSchema, null, 2),
      }
    })
    if (nextKind !== form.resultKind) {
      setPendingVisualFields(null)
    }
  }

  const handleActionScopeModeChange = (nextMode: 'all' | 'selected') => {
    setForm((prev) => {
      if (nextMode === prev.actionScopeMode) return prev
      if (nextMode === 'all') {
        const outcomeSchema = prev.resultKind === 'proposal'
          ? updateProposalAllowedActions(prev.outcomeSchema, [])
          : prev.outcomeSchema
        return {
          ...prev,
          actionScopeMode: 'all',
          allowedActions: [],
          outcomeSchema,
          outcomeSchemaText: JSON.stringify(outcomeSchema, null, 2),
        }
      }
      return { ...prev, actionScopeMode: 'selected' }
    })
    if (nextMode !== form.actionScopeMode && nextMode === 'all' && form.resultKind === 'proposal') {
      setPendingVisualFields(null)
    }
  }

  const handleAllowedActionsChange = (nextActions: string[]) => {
    setForm((prev) => {
      const outcomeSchema = prev.resultKind === 'proposal'
        ? updateProposalAllowedActions(prev.outcomeSchema, nextActions)
        : prev.outcomeSchema
      return { ...prev, allowedActions: nextActions, outcomeSchema, outcomeSchemaText: JSON.stringify(outcomeSchema, null, 2) }
    })
    if (form.resultKind === 'proposal') {
      setPendingVisualFields(null)
    }
  }

  const performSave = async (): Promise<{
    ok: boolean
    savedAgentId?: string
    parsedSample?: unknown
  }> => {
    if (busy || loading || loadError || notFound || orgScopeRequired) return { ok: false }
    setErrorMessage(null)
    setFieldErrors({})
    let outcomeSchema: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(form.outcomeSchemaText)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('[internal] Invalid schema object')
      outcomeSchema = parsed as Record<string, unknown>
    } catch {
      const message = t('agent_orchestrator.authoring.outcome.invalidJson', 'Invalid JSON')
      showError(message, { outcomeSchema: [message] })
      return { ok: false }
    }
    if (!visualFieldsValid) {
      showError(t('agent_orchestrator.errors.validation_failed', 'Validation failed'))
      return { ok: false }
    }
    if (form.resultKind === 'proposal' && form.actionScopeMode === 'selected' && form.allowedActions.length === 0) {
      const message = t(
        'agent_orchestrator.authoring.allowedActions.selectAtLeastOneError',
        'Select at least one action, or switch Action scope to All workflow actions.',
      )
      showError(message, { allowedActions: [message] })
      return { ok: false }
    }
    const schemaErrors = validateOutcomeSchemaClient(outcomeSchema, form.resultKind, form.allowedActions)
    if (schemaErrors.length > 0) {
      showError(schemaErrors[0], { outcomeSchema: schemaErrors })
      return { ok: false }
    }
    const parsedSampleResult = parseSampleInputObject(form.sampleInputText)
    if (parsedSampleResult.state === 'invalid') {
      showError(t('agent_orchestrator.authoring.errors.invalidSampleJson', 'Sample input must be valid JSON'), {
        sampleInput: [t('agent_orchestrator.authoring.outcome.invalidJson', 'Invalid JSON')],
      })
      return { ok: false }
    }
    const parsedSample: unknown = parsedSampleResult.value
    const payload = serializeEditorPayload(effectiveMode, { ...form, outcomeSchema }, parsedSample)
    setBusy(true)
    try {
      if (effectiveMode === 'create') {
        const created = await runMutation({
          operation: async () => {
            const res = await apiCallOrThrow<{ item: AgentDefinitionRecordDto }>(
              '/api/agent_orchestrator/agent-definitions',
              { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) },
            )
            return res.result?.item ?? null
          },
          context: { retryLastMutation },
          mutationPayload: payload,
        })
        dismissRecordConflict()
        flash(t('agent_orchestrator.authoring.flash.created', 'Draft created'), 'success')
        if (created?.agentId) {
          const promotedScopeKey = `edit:${created.agentId}:${scopeVersion}:${reloadKey}:${currentOrgId ?? ''}`
          loadedScopeKeyRef.current = promotedScopeKey
          const nextForm = recordToForm(created)
          setDetail({
            agentId: created.agentId,
            published: null,
            draft: created,
            latestArchived: null,
            versions: [
              {
                version: created.version,
                lifecycle: created.lifecycle,
                definitionHash: created.definitionHash,
                publishedAt: created.publishedAt,
                updatedAt: created.updatedAt,
              },
            ],
          })
          setCreatedAgentId(created.agentId)
          setForm(nextForm)
          setSavedFormSnapshot(JSON.stringify(nextForm))
          setPendingVisualFields(null)
          if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
            window.history.replaceState(
              null,
              '',
              `/backend/agents/${encodeURIComponent(created.agentId)}/edit`,
            )
          }
          return { ok: true, savedAgentId: created.agentId, parsedSample }
        }
        return { ok: false }
      } else if (effectiveAgentId) {
        const lockTarget = detail?.draft ?? detail?.published ?? detail?.latestArchived
        const savedItem = await runMutation({
          operation: async () => {
            const res = await withScopedApiRequestHeaders(buildOptimisticLockHeader(lockTarget?.updatedAt), () =>
              apiCallOrThrow<{ item?: AgentDefinitionRecordDto }>(
                `/api/agent_orchestrator/agent-definitions/${encodeURIComponent(effectiveAgentId)}`,
                {
                  method: 'PUT',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(payload),
                },
              ),
            )
            return res.result?.item ?? null
          },
          context: { retryLastMutation },
          mutationPayload: payload,
        })
        dismissRecordConflict()
        flash(t('agent_orchestrator.authoring.flash.saved', 'Draft saved'), 'success')
        if (savedItem) {
          const nextForm = recordToForm(savedItem)
          setDetail((prev) => {
            if (!prev) return prev
            const nextVersionEntry = {
              version: savedItem.version,
              lifecycle: savedItem.lifecycle,
              definitionHash: savedItem.definitionHash,
              publishedAt: savedItem.publishedAt,
              updatedAt: savedItem.updatedAt,
            }
            const remainingVersions = prev.versions.filter(
              (v) => !(v.version === savedItem.version && v.lifecycle === savedItem.lifecycle),
            )
            return {
              ...prev,
              draft: savedItem,
              versions: [nextVersionEntry, ...remainingVersions],
            }
          })
          setForm(nextForm)
          setSavedFormSnapshot(JSON.stringify(nextForm))
          setPendingVisualFields(null)
        } else {
          setReloadKey((k) => k + 1)
        }
        return { ok: true, savedAgentId: effectiveAgentId, parsedSample }
      }
      return { ok: false }
    } catch (err) {
      if (surfaceRecordConflict(err, t, { onRefresh: () => setReloadKey((k) => k + 1) })) {
        return { ok: false }
      }
      const errObj = err as {
        message?: string
        fieldErrors?: Record<string, string[]>
        body?: { error?: string; code?: string; fieldErrors?: Record<string, string[]> }
      }
      const rawMessage =
        errObj?.body?.code === 'validation_failed'
          ? t('agent_orchestrator.errors.validation_failed', 'Validation failed')
          : errObj?.body?.error ?? errObj?.message ?? t('agent_orchestrator.authoring.errors.saveFailed', 'Save failed')
      const localizedMessage = translateAuthoringValidationMessage(rawMessage, t)
      const localizedFieldErrors = translateAuthoringFieldErrors(
        errObj?.fieldErrors ?? errObj?.body?.fieldErrors,
        t,
      )
      showError(localizedMessage, localizedFieldErrors)
      return { ok: false }
    } finally {
      setBusy(false)
    }
  }

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault()
    await performSave()
  }

  const handleCancelTest = React.useCallback(() => {
    testAttemptRef.current += 1
    testAbortRef.current?.abort()
    testAbortRef.current = null
    setTestState({ phase: 'idle' })
  }, [])

  const handleSaveAndTest = async () => {
    if (busy || loading || loadError || notFound || orgScopeRequired) return
    const parsedSampleResult = parseSampleInputObject(form.sampleInputText)
    if (parsedSampleResult.state === 'invalid') {
      showError(t('agent_orchestrator.authoring.errors.invalidSampleJson', 'Sample input must be valid JSON'), {
        sampleInput: [t('agent_orchestrator.authoring.outcome.invalidJson', 'Invalid JSON')],
      })
      return
    }
    const parsedInput: unknown = parsedSampleResult.value ?? {}

    const startGeneration = scopeGenerationRef.current
    testAttemptRef.current += 1
    const attempt = testAttemptRef.current
    const needsSave = effectiveMode === 'create' || hasUnsavedChanges || !detail?.draft
    let targetAgentId = effectiveAgentId
    let savedFirst = false
    if (needsSave) {
      setTestState({ phase: 'saving' })
      const saved = await performSave()
      if (scopeGenerationRef.current !== startGeneration || testAttemptRef.current !== attempt) {
        return
      }
      if (!saved.ok || !saved.savedAgentId) {
        setTestState({ phase: 'idle' })
        return
      }
      targetAgentId = saved.savedAgentId
      savedFirst = true
    }
    if (!targetAgentId || scopeGenerationRef.current !== startGeneration) {
      setTestState({ phase: 'idle' })
      return
    }

    testAbortRef.current?.abort()
    const controller = new AbortController()
    testAbortRef.current = controller
    const clientRunId = createClientRunId()
    setTestState({ phase: 'running', clientRunId })

    try {
      const runPayload = { input: parsedInput, lifecycle: 'draft', clientRunId }
      const call = await runMutation({
        operation: async () => {
          const response = await apiCall<Record<string, unknown>>(
            `/api/agent_orchestrator/agents/${encodeURIComponent(targetAgentId)}/run`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(runPayload),
              signal: controller.signal,
            },
          )
          if (!response.ok) throw new CrudHttpError(response.status, response.result ?? {})
          if (!response.result) throw new Error(t('agent_orchestrator.authoring.test.errorTitle', 'Draft test failed'))
          return response
        },
        context: { retryLastMutation },
        mutationPayload: runPayload,
        isCurrent: () => !controller.signal.aborted && scopeGenerationRef.current === startGeneration,
      })
      if (controller.signal.aborted || !call.result) return
      const res = call.result
      const outcome: InlineDraftTestOutcome = {
        runId: typeof res.runId === 'string' ? res.runId : null,
        proposalId: typeof res.proposalId === 'string' ? res.proposalId : null,
        kind: typeof res.kind === 'string' ? res.kind : form.resultKind,
        data: res.data,
        proposal: res.proposal as InlineDraftTestOutcome['proposal'],
        integrity: (res.integrity as InlineDraftTestOutcome['integrity']) ?? null,
        savedFirst,
        input: parsedInput,
      }
      setTestState({ phase: 'done', result: outcome })
    } catch (err) {
      if (controller.signal.aborted) return
      const parsedError = runErrorStateFromBody(isCrudHttpError(err) ? err.body : null)
      const message =
        parsedError.kind === 'guardrail'
          ? t('agent_orchestrator.playground.guardrailBlocked', 'Blocked by a {kind} guardrail during the {phase} phase — a policy verdict, not a model error.', {
              kind: parsedError.guardrailKind,
              phase: parsedError.phase,
            })
          : parsedError.messageKey
            ? t(parsedError.messageKey, parsedError.message ?? t('agent_orchestrator.authoring.test.errorTitle', 'Draft test failed'))
            : parsedError.message ?? (err instanceof Error ? err.message : t('agent_orchestrator.authoring.test.errorTitle', 'Draft test failed'))
      const detail = parsedError.kind === 'generic' ? parsedError.detail : null
      setTestState({ phase: 'error', message, ...(detail ? { detail } : {}) })
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null
      }
    }
  }

  const handleConfirmAction = async (opts: { includeDraft: boolean }) => {
    if (busy || loading || loadError || notFound || orgScopeRequired || !confirmKind || !effectiveAgentId) return
    if (confirmKind === 'publish' && hasUnsavedChanges) {
      setConfirmKind(null)
      showError(
        t(
          'agent_orchestrator.authoring.errors.saveBeforePublish',
          'Save your draft changes before publishing.',
        ),
      )
      return
    }
    setBusy(true)
    setErrorMessage(null)
    try {
      if (confirmKind === 'publish' && detail?.draft) {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(detail.draft!.updatedAt), () =>
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(effectiveAgentId)}/publish`, { method: 'POST' }),
            ),
          context: { retryLastMutation },
        })
        dismissRecordConflict()
        flash(t('agent_orchestrator.authoring.flash.published', 'Agent published'), 'success')
        setConfirmKind(null)
        setReloadKey((k) => k + 1)
      } else if (confirmKind === 'archive' && detail?.published) {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(detail.published!.updatedAt), () =>
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(effectiveAgentId)}/archive`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ includeDraft: opts.includeDraft }),
              }),
            ),
          context: { retryLastMutation },
        })
        dismissRecordConflict()
        flash(t('agent_orchestrator.authoring.flash.archived', 'Agent archived'), 'success')
        setConfirmKind(null)
        setReloadKey((k) => k + 1)
      } else if (confirmKind === 'discard' || confirmKind === 'delete') {
        const lockTarget = detail?.draft ?? detail?.latestArchived
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(lockTarget?.updatedAt), () =>
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(effectiveAgentId)}`, { method: 'DELETE' }),
            ),
          context: { retryLastMutation },
        })
        dismissRecordConflict()
        flash(
          confirmKind === 'delete'
            ? t('agent_orchestrator.authoring.flash.deleted', 'Agent deleted')
            : t('agent_orchestrator.authoring.flash.discarded', 'Draft discarded'),
          'success',
        )
        setConfirmKind(null)
        const noVersionsLeft = !detail?.published && (!detail?.draft || !detail?.latestArchived)
        if (noVersionsLeft) router.push('/backend/agents')
        else setReloadKey((k) => k + 1)
      }
    } catch (err) {
      setConfirmKind(null)
      if (surfaceRecordConflict(err, t, { onRefresh: () => setReloadKey((k) => k + 1) })) {
        return
      }
      showError(err instanceof Error ? err.message : t('agent_orchestrator.authoring.errors.actionFailed', 'Action failed'))
    } finally {
      setBusy(false)
    }
  }

  return {
    effectiveMode,
    effectiveAgentId,
    loading,
    loadError,
    notFound,
    orgScopeRequired,
    catalog,
    detail,
    form,
    hasUnsavedChanges,
    busy,
    errorMessage,
    fieldErrors,
    confirmKind,
    setConfirmKind: requestConfirmKind,
    errorBannerRef,
    inheritedTools,
    pendingVisualFields,
    visualFieldsValid,
    testState,
    updateField,
    updateOutcomeSchema,
    setPendingVisualFields,
    handleResultKindChange,
    handleActionScopeModeChange,
    handleAllowedActionsChange,
    handleSave,
    handleSaveAndTest,
    handleCancelTest,
    dismissTestResult: () => setTestState({ phase: 'idle' }),
    handleConfirmAction,
  }
}
