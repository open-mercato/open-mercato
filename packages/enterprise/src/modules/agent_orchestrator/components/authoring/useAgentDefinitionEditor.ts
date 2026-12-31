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
} from './types'
import { extractProposalPayloadSchema, updateProposalAllowedActions, validateOutcomeSchemaClient } from './schemaValidation'
import type { AuthoringConfirmKind } from './AuthoringConfirmDialog'
import {
  translateAuthoringFieldErrors,
  translateAuthoringValidationMessage,
} from '../../lib/authoring/validationMessages'

const EMPTY_CATALOG: AuthoringCatalogDto = { tools: [], skills: [], allowedActions: [], providers: [], resolvedDefault: null }

export function useAgentDefinitionEditor(mode: 'create' | 'edit', agentId?: string) {
  const t = useT()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const { payload: chromePayload, isReady: chromeReady, isLoading: chromeLoading } = useBackendChrome()
  const currentOrgId = chromePayload?.currentOrganization?.id ?? null
  const errorBannerRef = React.useRef<HTMLDivElement | null>(null)
  const loadedScopeKeyRef = React.useRef<string | null>(null)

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
  const [visualFieldsValid, setVisualFieldsValid] = React.useState(true)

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
    const scopeKey = `${mode}:${agentId ?? ''}:${scopeVersion}:${reloadKey}:${currentOrgId ?? ''}`
    if (chromeReady && !chromeLoading && currentOrgId == null) {
      loadedScopeKeyRef.current = null
      setDetail(null)
      setSavedFormSnapshot(null)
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
      setDetail(null)
      setSavedFormSnapshot(null)
      setConfirmKind(null)
      setLoadError(false)
      setNotFound(false)
      setOrgScopeRequired(false)
      setLoading(true)
      return
    }
    setOrgScopeRequired(false)
    let cancelled = false
    async function load() {
      setDetail(null)
      setSavedFormSnapshot(null)
      setConfirmKind(null)
      setErrorMessage(null)
      setFieldErrors({})
      setLoading(true)
      setLoadError(false)
      setNotFound(false)
      const [catCall, defCall] = await Promise.all([
        apiCall<AuthoringCatalogDto & { code?: string }>('/api/agent_orchestrator/agent-definitions/catalog'),
        mode === 'edit' && agentId
          ? apiCall<AgentDefinitionDetailDto & { code?: string }>(
              `/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}`,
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
      if (mode === 'edit') {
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
      if (!catCall.ok || !catCall.result || (mode === 'edit' && (!defCall?.ok || !defCall.result))) {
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
      if (mode === 'edit' && defCall?.result) {
        setDetail(defCall.result)
        const active = defCall.result.draft ?? defCall.result.published ?? defCall.result.latestArchived
        if (active) {
          const nextForm = recordToForm(active)
          setForm(nextForm)
          setSavedFormSnapshot(JSON.stringify(nextForm))
          setVisualFieldsValid(true)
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
  }, [mode, agentId, scopeVersion, reloadKey, chromeReady, chromeLoading, currentOrgId])

  const hasUnsavedChanges = React.useMemo(() => {
    if (mode !== 'edit' || savedFormSnapshot === null) return false
    if (!visualFieldsValid) return true
    return JSON.stringify(form) !== savedFormSnapshot
  }, [mode, savedFormSnapshot, visualFieldsValid, form])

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
        allowedActions: nextKind === 'research' ? [] : prev.allowedActions,
        outcomeSchema: nextSchema,
        outcomeSchemaText: JSON.stringify(nextSchema, null, 2),
      }
    })
  }

  const handleAllowedActionsChange = (nextActions: string[]) => {
    setForm((prev) => {
      const outcomeSchema = prev.resultKind === 'proposal'
        ? updateProposalAllowedActions(prev.outcomeSchema, nextActions)
        : prev.outcomeSchema
      return { ...prev, allowedActions: nextActions, outcomeSchema, outcomeSchemaText: JSON.stringify(outcomeSchema, null, 2) }
    })
  }

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault()
    if (busy || loading || loadError || notFound || orgScopeRequired) return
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
      return
    }
    if (!visualFieldsValid) {
      showError(t('agent_orchestrator.errors.validation_failed', 'Validation failed'))
      return
    }
    const schemaErrors = validateOutcomeSchemaClient(outcomeSchema, form.resultKind, form.allowedActions)
    if (schemaErrors.length > 0) {
      showError(schemaErrors[0], { outcomeSchema: schemaErrors })
      return
    }
    let parsedSample: unknown = null
    if (form.sampleInputText.trim()) {
      try {
        parsedSample = JSON.parse(form.sampleInputText)
      } catch {
        showError(t('agent_orchestrator.authoring.errors.invalidSampleJson', 'Sample input must be valid JSON'), {
          sampleInput: [t('agent_orchestrator.authoring.outcome.invalidJson', 'Invalid JSON')],
        })
        return
      }
    }
    const payload = serializeEditorPayload(mode, { ...form, outcomeSchema }, parsedSample)
    setBusy(true)
    try {
      if (mode === 'create') {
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
        if (created?.agentId) router.push(`/backend/agents/${encodeURIComponent(created.agentId)}/edit`)
      } else if (agentId) {
        const lockTarget = detail?.draft ?? detail?.published ?? detail?.latestArchived
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(lockTarget?.updatedAt), () =>
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
              }),
            ),
          context: { retryLastMutation },
          mutationPayload: payload,
        })
        dismissRecordConflict()
        flash(t('agent_orchestrator.authoring.flash.saved', 'Draft saved'), 'success')
        setReloadKey((k) => k + 1)
      }
    } catch (err) {
      if (surfaceRecordConflict(err, t, { onRefresh: () => setReloadKey((k) => k + 1) })) { return }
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
    } finally { setBusy(false) }
  }

  const handleConfirmAction = async (opts: { includeDraft: boolean }) => {
    if (busy || loading || loadError || notFound || orgScopeRequired || !confirmKind || !agentId) return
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
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}/publish`, { method: 'POST' }),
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
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}/archive`, {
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
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}`, { method: 'DELETE' }),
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
    updateField,
    updateOutcomeSchema,
    setVisualFieldsValid,
    handleResultKindChange,
    handleAllowedActionsChange,
    handleSave,
    handleConfirmAction,
  }
}
