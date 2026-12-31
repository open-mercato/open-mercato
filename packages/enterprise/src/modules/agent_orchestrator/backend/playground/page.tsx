"use client"

import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { Play, RotateCw, Server, ShieldAlert } from 'lucide-react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Input } from '@open-mercato/ui/primitives/input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { SectionHeader, CollapsibleSection } from '@open-mercato/ui/backend/SectionHeader'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { ProposeOnlyNotice } from '../../components/ProposeOnlyNotice'
import { AUTOMATION_AUTHOR_FEATURE, AUTOMATION_EDITOR_HREF } from '../../lib/automationLinks'
import { ProposalCard } from '../../components/ProposalCard'
import { WebSearchActivity } from '../../components/WebSearchActivity'
import { mapAdHocProposal, mapAgent, type AgentView } from '../../components/types'
import { toolPanelStateFromResponse, type ToolPanelState } from '../../components/playgroundToolCalls'
import { runErrorStateFromBody } from '../../components/playgroundRunError'
import { RunErrorDetail } from '../../components/RunErrorDetail'
import { Chip, TYPE_ICON, RUNTIME_ICON, resolveAgentIcon } from '../../components/agentChips'
import { PlaygroundEvalPanel } from './PlaygroundEvalPanel'
import { PlaygroundDraftBanner } from '../../components/authoring/PlaygroundDraftBanner'
import type { AgentDefinitionDetailDto } from '../../components/authoring/types'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { extensionPoints } from '../../extension-points'
import {
  EMPTY_PLAYGROUND_CALL_SETTINGS,
  buildPlaygroundCallSettings,
  type PlaygroundCallSettingsDraft,
} from '../../components/playgroundCallSettings'

const MODEL_SETTING_FIELDS: ReadonlyArray<{
  field: keyof PlaygroundCallSettingsDraft
  labelKey: string
  step: string
}> = [
  { field: 'temperature', labelKey: 'agent_orchestrator.playground.modelSettings.temperature', step: '0.1' },
  { field: 'topP', labelKey: 'agent_orchestrator.playground.modelSettings.topP', step: '0.05' },
  { field: 'maxOutputTokens', labelKey: 'agent_orchestrator.playground.modelSettings.maxOutputTokens', step: '1' },
  { field: 'seed', labelKey: 'agent_orchestrator.playground.modelSettings.seed', step: '1' },
]

type AgentsResponse = { items?: Array<Record<string, unknown>> }

type AgentResult =
  | { kind: 'research'; data: unknown }
  | { kind: 'proposal'; proposal: unknown }
  | { kind: 'pending'; runId: string; externalRunId: string; expiresAt: string }

type AgentRunResponse = AgentResult & { runId?: string | null; proposalId?: string | null }

// Connectivity state derived from the ai_assistant health endpoint — the same
// source the AI assistant settings page reads:
//   • mcpServer — the MCP HTTP server is healthy (GET {mcpUrl}/health)
// `hidden` covers callers without `ai_assistant.view`.
type ConnState = 'ok' | 'warn' | 'down' | 'unknown'

type ConnectionsState =
  | { mode: 'loading' }
  | { mode: 'hidden' }
  | {
      mode: 'ready'
      mcpServer: ConnState
      mcpServerTools: number | null
    }

type HealthResponse = {
  status?: 'ok' | 'error'
  mcpHealth?: { healthy?: boolean; status?: string; tools?: number }
}

const CONN_VARIANT: Record<ConnState, StatusBadgeVariant> = {
  ok: 'success',
  warn: 'warning',
  down: 'error',
  unknown: 'neutral',
}

function connectionsFromHealth(result: HealthResponse | null): Omit<Extract<ConnectionsState, { mode: 'ready' }>, 'mode'> {
  const mcpServer: ConnState = result?.mcpHealth
    ? result.mcpHealth.healthy === true
      ? 'ok'
      : 'down'
    : 'unknown'
  return {
    mcpServer,
    mcpServerTools: typeof result?.mcpHealth?.tools === 'number' ? result.mcpHealth.tools : null,
  }
}

function ConnectionBadges() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const requestSeqRef = React.useRef(0)
  const [state, setState] = React.useState<ConnectionsState>({ mode: 'loading' })

  const load = React.useCallback(async () => {
    const seq = ++requestSeqRef.current
    const call = await apiCall<HealthResponse>('/api/ai_assistant/health', undefined, { fallback: null })
    if (seq !== requestSeqRef.current) return
    if (!call.ok) {
      // 401/403 → the caller cannot read health at all; hide instead of guessing.
      if (call.status === 401 || call.status === 403) {
        setState({ mode: 'hidden' })
        return
      }
      setState({
        mode: 'ready',
        mcpServer: 'unknown',
        mcpServerTools: null,
      })
      return
    }
    setState({ mode: 'ready', ...connectionsFromHealth(call.result) })
  }, [])

  React.useEffect(() => {
    void load()
    return () => {
      requestSeqRef.current += 1
    }
  }, [load, scopeVersion])

  if (state.mode === 'hidden') return null
  if (state.mode === 'loading') {
    return (
      <div className="flex items-center gap-1.5">
        <StatusBadge variant="neutral" dot>
          {t('agent_orchestrator.playground.connections.checking', 'Checking…')}
        </StatusBadge>
      </div>
    )
  }

  const stateLabel = (value: ConnState) =>
    value === 'ok'
      ? t('agent_orchestrator.playground.connections.connected', 'Connected')
      : value === 'warn'
        ? t('agent_orchestrator.playground.connections.connecting', 'Connecting…')
        : value === 'down'
          ? t('agent_orchestrator.playground.connections.disconnected', 'Not connected')
          : t('agent_orchestrator.playground.connections.unknown', 'Status unknown')

  const mcpServerTooltip =
    state.mcpServer === 'ok' && state.mcpServerTools !== null
      ? `${stateLabel(state.mcpServer)} · ${t('agent_orchestrator.playground.connections.tools', '{count} tools', { count: state.mcpServerTools })}`
      : stateLabel(state.mcpServer)

  return (
    <div className="flex items-center gap-1.5">
      <SimpleTooltip content={mcpServerTooltip}>
        <span>
          <StatusBadge variant={CONN_VARIANT[state.mcpServer]} dot className="gap-1.5">
            <Server className="size-3.5 shrink-0" aria-hidden />
            {t('agent_orchestrator.playground.connections.mcp', 'MCP')}
          </StatusBadge>
        </span>
      </SimpleTooltip>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="size-7 p-0"
        aria-label={t('agent_orchestrator.playground.connections.refresh', 'Re-check connections')}
        onClick={() => {
          setState({ mode: 'loading' })
          void load()
        }}
      >
        <RotateCw className="size-3.5" />
      </Button>
    </div>
  )
}

export default function AgentPlaygroundPage() {
  const t = useT()
  const searchParams = useSearchParams()
  const scopeVersion = useOrganizationScopeVersion()
  const lastScopeVersionRef = React.useRef(scopeVersion)
  const { payload: chromePayload } = useBackendChrome()
  // The automation CTAs are hidden, not disabled, for a runner who cannot author
  // one — a dead button teaches nothing.
  const canAuthorAutomations = hasFeature(chromePayload?.grantedFeatures, AUTOMATION_AUTHOR_FEATURE)
  const [agents, setAgents] = React.useState<AgentView[]>([])
  const [agentId, setAgentId] = React.useState<string>('')
  const [draftAgent, setDraftAgent] = React.useState<{ id: string; version: number } | null>(null)
  const draftVersion = draftAgent?.id === agentId ? draftAgent.version : null
  const [requestedAgentError, setRequestedAgentError] = React.useState<string | null>(null)
  const [input, setInput] = React.useState<string>('{\n  \n}')
  const [modelSettings, setModelSettings] = React.useState<PlaygroundCallSettingsDraft>(EMPTY_PLAYGROUND_CALL_SETTINGS)
  const [running, setRunning] = React.useState(false)
  const [result, setResult] = React.useState<AgentResult | null>(null)
  const [runId, setRunId] = React.useState<string | null>(null)
  const [proposalId, setProposalId] = React.useState<string | null>(null)
  const [toolPanel, setToolPanel] = React.useState<ToolPanelState>({ mode: 'idle' })
  const [error, setError] = React.useState<string | null>(null)
  const [errorDetail, setErrorDetail] = React.useState<string | null>(null)
  const [guardrailBlock, setGuardrailBlock] = React.useState<{ guardrailKind: string; phase: string } | null>(null)

  React.useEffect(() => {
    let cancelled = false
    const scopeChanged = lastScopeVersionRef.current !== scopeVersion
    lastScopeVersionRef.current = scopeVersion
    if (scopeChanged) {
      setAgents([])
      setAgentId('')
      setDraftAgent(null)
      setRequestedAgentError(null)
      setInput('{\n  \n}')
      setModelSettings(EMPTY_PLAYGROUND_CALL_SETTINGS)
      setRunning(false)
      setResult(null)
      setRunId(null)
      setProposalId(null)
      setToolPanel({ mode: 'idle' })
      setError(null)
      setErrorDetail(null)
      setGuardrailBlock(null)
    }
    async function load() {
      setDraftAgent(null)
      setRequestedAgentError(null)
      const call = await apiCall<AgentsResponse>('/api/agent_orchestrator/agents', undefined, {
        fallback: { items: [] },
      })
      if (cancelled) return
      if (!call.ok) {
        setAgents([])
        setAgentId('')
        return
      }
      const items = Array.isArray(call.result?.items) ? call.result!.items : []
      const mapped = items
        .map((item) => mapAgent(item as Record<string, unknown>))
        .filter((agent): agent is AgentView => !!agent)
      const requested = searchParams?.get('agent')
      const requestedLifecycle = searchParams?.get('lifecycle')

      if (requested && requestedLifecycle === 'draft') {
        const defCall = await apiCall<AgentDefinitionDetailDto>(
          `/api/agent_orchestrator/agent-definitions/${encodeURIComponent(requested)}`,
        )
        if (cancelled) return
        if (!defCall.ok || !defCall.result?.draft) {
          setAgents(mapped)
          setAgentId('')
          setRequestedAgentError(
            defCall.status === 403
              ? t('agent_orchestrator.playground.draft.forbidden', 'You do not have permission to test draft agents.')
              : t('agent_orchestrator.playground.draft.notFound', 'No active draft was found for "{agent}".', { agent: requested }),
          )
          return
        }
        const draft = defCall.result.draft
        const draftView: AgentView = {
          id: draft.agentId,
          label: `${draft.label} (Draft v${draft.version})`,
          description: draft.description,
          resultKind: draft.resultKind,
          agentType: draft.agentType,
          allowedActions: draft.allowedActions,
          runtime: 'native',
          externalRunner: null,
          source: 'ui',
          version: draft.version,
          icon: null,
          tags: [],
          tools: draft.tools,
          skills: draft.skills,
          requiredFeatures: draft.requiredFeatures,
          invocable: true,
          sampleInput: draft.sampleInput ?? undefined,
          facts: draft.facts ?? undefined,
        }
        const merged = [draftView, ...mapped.filter((a) => a.id !== draftView.id)]
        setAgents(merged)
        setAgentId(draftView.id)
        setDraftAgent({ id: draft.agentId, version: draft.version })
        if (draft.sampleInput != null) {
          setInput(JSON.stringify(draft.sampleInput, null, 2))
        }
        return
      }

      setAgents(mapped)
      const firstInvocable = mapped.find((agent) => agent.invocable)
      if (requested) {
        const matched = mapped.find((agent) => agent.id === requested)
        if (matched && matched.invocable) {
          setAgentId(requested)
        } else {
          setAgentId('')
          setRequestedAgentError(
            matched
              ? t('agent_orchestrator.playground.draft.notInvocable', 'You do not have permission to invoke "{agent}".', { agent: requested })
              : t('agent_orchestrator.playground.draft.agentNotFound', 'Agent "{agent}" was not found.', { agent: requested }),
          )
        }
      } else if (firstInvocable) {
        setAgentId(firstInvocable.id)
      } else {
        setAgentId('')
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [searchParams, scopeVersion, t])

  const selectedAgent = React.useMemo(
    () => agents.find((agent) => agent.id === agentId) ?? null,
    [agents, agentId],
  )

  // Per-agent example input ships with the agent definition (code agents via
  // `defineAgent({ sampleInput })`, file agents via `agents/<id>/SAMPLE.json`)
  // and arrives on the agent list payload — the Playground no longer hardcodes
  // samples. The button hides when an agent declares none.
  const sampleInput = selectedAgent?.sampleInput

  const run = React.useCallback(async () => {
    if (!agentId) {
      setError(t('agent_orchestrator.playground.selectAgentFirst'))
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(input)
    } catch {
      setError(t('agent_orchestrator.playground.invalidJson'))
      return
    }
    const settingsSupported = selectedAgent?.runtime !== 'external'
    const builtSettings = settingsSupported
      ? buildPlaygroundCallSettings(modelSettings)
      : { ok: true as const, callSettings: null }
    if (!builtSettings.ok) {
      setError(t('agent_orchestrator.playground.modelSettings.invalid'))
      return
    }
    const runScope = lastScopeVersionRef.current
    setError(null)
    setErrorDetail(null)
    setGuardrailBlock(null)
    setRunning(true)
    setResult(null)
    setRunId(null)
    setProposalId(null)
    setToolPanel({ mode: 'idle' })
    try {
      const call = await apiCall<AgentRunResponse>(
        `/api/agent_orchestrator/agents/${encodeURIComponent(agentId)}/run`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            input: parsed,
            ...(builtSettings.callSettings ? { callSettings: builtSettings.callSettings } : {}),
            ...(draftVersion != null ? { lifecycle: 'draft' } : {}),
          }),
        },
        { fallback: null },
      )
      if (runScope !== lastScopeVersionRef.current) return
      if (!call.ok || !call.result) {
        // A guardrail block is a policy verdict with a typed reason — surface
        // it as its own alert, never the generic run-failed message (§3.6).
        const errorState = runErrorStateFromBody(call.result)
        if (errorState.kind === 'guardrail') {
          setGuardrailBlock({ guardrailKind: errorState.guardrailKind, phase: errorState.phase })
        } else {
          setErrorDetail(errorState.detail ?? null)
          setError(
            errorState.messageKey
              ? t(errorState.messageKey)
              : errorState.message ?? t('agent_orchestrator.playground.error'),
          )
        }
        return
      }
      const data = call.result
      setResult(data)
      setRunId(typeof data.runId === 'string' ? data.runId : null)
      setProposalId(typeof data.proposalId === 'string' ? data.proposalId : null)
    } catch (err) {
      if (runScope !== lastScopeVersionRef.current) return
      setError(err instanceof Error ? err.message : t('agent_orchestrator.playground.error'))
    } finally {
      if (runScope === lastScopeVersionRef.current) setRunning(false)
    }
  }, [agentId, draftVersion, input, modelSettings, selectedAgent, t])

  // Fetch the run's ACTUAL tool calls from the trace-detail route once the run
  // id is known. That route gates `trace.view` while this page gates
  // `agents.run`; a 403 (or any failure) degrades to the declared-tools list
  // under a "Declared tools" heading — never the false "Tools used" framing.
  React.useEffect(() => {
    if (!runId) {
      setToolPanel({ mode: 'idle' })
      return
    }
    let cancelled = false
    async function loadToolCalls(id: string) {
      setToolPanel({ mode: 'loading' })
      const call = await apiCall<Record<string, unknown>>(
        `/api/agent_orchestrator/runs/${encodeURIComponent(id)}`,
        undefined,
        { fallback: {} },
      )
      if (cancelled) return
      setToolPanel(toolPanelStateFromResponse(call))
    }
    void loadToolCalls(runId)
    return () => {
      cancelled = true
    }
  }, [runId])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void run()
      }
    },
    [run],
  )

  const hasOutcome = Boolean(result || running || error || guardrailBlock)

  return (
    <Page>
      <PageBody className="space-y-5" onKeyDown={handleKeyDown}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">{t('agent_orchestrator.playground.title')}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{t('agent_orchestrator.playground.subtitle')}</p>
          </div>
          <ConnectionBadges />
        </div>

        <PlaygroundDraftBanner
          draftVersion={draftVersion}
          requestedAgentError={requestedAgentError}
          onPickAnother={
            requestedAgentError && agents.some((a) => a.invocable)
              ? () => {
                  const first = agents.find((a) => a.invocable)
                  setRequestedAgentError(null)
                  if (first) setAgentId(first.id)
                }
              : undefined
          }
        />

        {/*
          Stacked, not side by side. Compose and Result shared a two-column row,
          which capped the result at half the viewport — the one panel whose
          whole job is to be read. An agent's returned payload is wide (JSON,
          prose, tool traces) and was the thing operators squinted at. Compose is
          a short form and loses nothing by being full width above it.
        */}
        <div className="grid grid-cols-1 items-start gap-4">
          {/* Compose panel */}
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
              <span className="text-sm font-semibold text-foreground">
                {t('agent_orchestrator.playground.composeTitle', 'Run an agent')}
              </span>
              {selectedAgent ? (
                <span className="flex items-center gap-1.5">
                  <Chip icon={RUNTIME_ICON[selectedAgent.runtime]}>
                    {t(`agent_orchestrator.agents.list.runtime.${selectedAgent.runtime}`)}
                  </Chip>
                  <Chip icon={TYPE_ICON[selectedAgent.resultKind]}>
                    {t(`agent_orchestrator.agents.list.resultKind.${selectedAgent.resultKind}`)}
                  </Chip>
                </span>
              ) : null}
            </div>
            <div className="space-y-4 p-4">
              <div className="space-y-1">
                <label className="text-sm font-medium" htmlFor="ao-pg-agent">
                  {t('agent_orchestrator.playground.agentLabel')}
                </label>
                <Select
                  value={agentId}
                  onValueChange={(value) => {
                    const nextId = value ?? ''
                    setAgentId(nextId)
                    setRequestedAgentError(null)
                    // Agent inputs are agent-specific: switching clears the previous
                    // agent's JSON and re-offers the new agent's declared sample.
                    const nextSample = agents.find((agent) => agent.id === nextId)?.sampleInput
                    setInput(nextSample !== undefined ? JSON.stringify(nextSample, null, 2) : '{\n  \n}')
                  }}
                >
                  <SelectTrigger id="ao-pg-agent" className="focus-visible:ring-brand-violet">
                    <SelectValue placeholder={t('agent_orchestrator.playground.agentPlaceholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {agents.map((agent) => {
                      const Glyph = resolveAgentIcon(agent.icon, agent.resultKind)
                      return (
                        <SelectItem key={agent.id} value={agent.id} disabled={!agent.invocable}>
                          {Glyph ? <Glyph className="size-4 text-muted-foreground" /> : null}
                          {agent.label}
                          {agent.invocable ? null : (
                            <span className="text-xs text-muted-foreground">
                              {t('agent_orchestrator.agents.list.notInvocable')}
                            </span>
                          )}
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
                {selectedAgent?.description ? (
                  <p className="text-xs text-muted-foreground">{selectedAgent.description}</p>
                ) : null}
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="text-sm font-medium" htmlFor="ao-pg-input">
                    {t('agent_orchestrator.playground.inputLabel')}
                  </label>
                  {sampleInput !== undefined ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setInput(JSON.stringify(sampleInput, null, 2))}
                    >
                      {t('agent_orchestrator.playground.insertSample')}
                    </Button>
                  ) : null}
                </div>
                <Textarea
                  id="ao-pg-input"
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  placeholder={t('agent_orchestrator.playground.inputPlaceholder')}
                  rows={12}
                  className="font-mono"
                />
              </div>

              <CollapsibleSection
                title={t('agent_orchestrator.playground.modelSettings.title')}
                defaultCollapsed
              >
                {selectedAgent?.runtime === 'external' ? (
                  <p className="text-xs text-muted-foreground">
                    {t('agent_orchestrator.playground.modelSettings.unsupported')}
                  </p>
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      {t('agent_orchestrator.playground.modelSettings.hint')}
                    </p>
                    <div className="grid grid-cols-2 gap-3">
                      {MODEL_SETTING_FIELDS.map(({ field, labelKey, step }) => (
                        <div key={field} className="space-y-1">
                          <label className="text-xs font-medium" htmlFor={`ao-pg-setting-${field}`}>
                            {t(labelKey)}
                          </label>
                          <Input
                            id={`ao-pg-setting-${field}`}
                            type="number"
                            inputMode="decimal"
                            step={step}
                            value={modelSettings[field]}
                            onChange={(event) => {
                              const next = event.target.value
                              setModelSettings((prev) => ({ ...prev, [field]: next }))
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </CollapsibleSection>
            </div>
            <div className="space-y-2 border-t border-border px-4 py-3">
              <ProposeOnlyNotice />
              <p className="text-sm text-muted-foreground">
                {t(
                  'agent_orchestrator.playground.rehearsalNote',
                  'This is a rehearsal — to have the agent act on real events, add an “invoke agent” step to an automation.',
                )}
              </p>
              {canAuthorAutomations ? (
                <a href={AUTOMATION_EDITOR_HREF} className="inline-flex text-sm font-medium text-brand-violet hover:underline">
                  {t('agent_orchestrator.playground.useInAutomation', 'Use this agent in an automation')}
                </a>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {t('agent_orchestrator.playground.runHint', 'Cmd/Ctrl + Enter runs the agent')}
              </span>
              <Button
                type="button"
                onClick={() => void run()}
                disabled={running || !agentId}
                className="bg-brand-violet text-brand-violet-foreground hover:bg-brand-violet/90"
              >
                {running ? <Spinner className="size-4" /> : <Play className="size-4" />}
                {running ? t('agent_orchestrator.playground.running') : t('agent_orchestrator.playground.run')}
              </Button>
            </div>
          </div>

          {/* Result panel */}
          <div className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
              <span className="text-sm font-semibold text-foreground">
                {t('agent_orchestrator.playground.resultTitle', 'Result')}
              </span>
              {result && runId ? (
                <span className="flex items-center gap-3">
                  <a
                    href={`/backend/traces/${encodeURIComponent(runId)}`}
                    className="text-xs font-medium text-brand-violet hover:underline"
                  >
                    {t('agent_orchestrator.playground.result.viewTrace')}
                  </a>
                  {proposalId ? (
                    <a
                      href={`/backend/caseload/${encodeURIComponent(proposalId)}`}
                      className="text-xs font-medium text-brand-violet hover:underline"
                    >
                      {t('agent_orchestrator.playground.result.openProposal')}
                    </a>
                  ) : null}
                  {canAuthorAutomations ? (
                    <a
                      href={AUTOMATION_EDITOR_HREF}
                      className="text-xs font-medium text-brand-violet hover:underline"
                    >
                      {t('agent_orchestrator.playground.useInAutomation', 'Use this agent in an automation')}
                    </a>
                  ) : null}
                </span>
              ) : null}
            </div>
            <div className="space-y-4 p-4">
              {error ? (
                <Alert status="error" style="light">
                  {error}
                  <RunErrorDetail detail={errorDetail} />
                </Alert>
              ) : null}

              {guardrailBlock ? (
                <Alert status="error" style="light">
                  <div className="flex items-start gap-2">
                    <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <span>
                      {t('agent_orchestrator.playground.guardrailBlocked', undefined, {
                        kind: guardrailBlock.guardrailKind,
                        phase: guardrailBlock.phase,
                      })}
                    </span>
                  </div>
                </Alert>
              ) : null}

              {running ? (
                <div className="flex flex-col items-center gap-2 py-12 text-center">
                  <Spinner className="size-5" />
                  <p className="text-sm text-muted-foreground">{t('agent_orchestrator.playground.running')}</p>
                </div>
              ) : null}

              {!hasOutcome ? (
                <EmptyState
                  title={t('agent_orchestrator.playground.noRun')}
                  description={t('agent_orchestrator.playground.noRunDescription')}
                />
              ) : null}

              {result?.kind === 'proposal' ? (
                <ProposalCard adHoc={mapAdHocProposal(agentId, result.proposal)} agentLabel={selectedAgent?.label} />
              ) : null}

              {result?.kind === 'pending' ? (
                <Alert status="information" style="light">
                  {t('agent_orchestrator.playground.result.waitingExternal')}
                </Alert>
              ) : null}

              {result?.kind === 'research' ? (
                <section className="space-y-2">
                  <SectionHeader title={t('agent_orchestrator.playground.result.research')} />
                  <JsonDisplay data={result.data} />
                </section>
              ) : null}

              {result ? (
                <CollapsibleSection title={t('agent_orchestrator.playground.result.trace')} defaultCollapsed>
                  <div className="space-y-3">
                    {toolPanel.mode === 'real' ? (
                      <section className="space-y-2">
                        <SectionHeader
                          title={t('agent_orchestrator.playground.result.toolsHeading')}
                          count={toolPanel.calls.length}
                        />
                        {toolPanel.calls.length > 0 ? (
                          <ul className="space-y-1">
                            {toolPanel.calls.map((toolCall) => (
                              <li key={toolCall.id} className="flex items-center gap-2 text-sm">
                                <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-brand-violet" />
                                <span className="min-w-0 flex-1 truncate font-mono text-xs">{toolCall.toolName}</span>
                                {toolCall.latencyMs != null ? (
                                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                                    {toolCall.latencyMs}ms
                                  </span>
                                ) : null}
                                <StatusBadge variant={toolCall.status === 'error' ? 'error' : 'success'}>
                                  {toolCall.status ?? 'ok'}
                                </StatusBadge>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-sm text-muted-foreground">
                            {t('agent_orchestrator.playground.result.noToolCalls')}
                          </p>
                        )}
                      </section>
                    ) : toolPanel.mode === 'loading' ? (
                      <section className="space-y-2">
                        <SectionHeader title={t('agent_orchestrator.playground.result.toolsHeading')} />
                        <Spinner className="size-4" />
                      </section>
                    ) : (
                      <section className="space-y-2">
                        <SectionHeader
                          title={t('agent_orchestrator.playground.result.declaredTools')}
                          count={selectedAgent?.tools.length ?? 0}
                        />
                        {selectedAgent && selectedAgent.tools.length > 0 ? (
                          <ul className="space-y-1">
                            {selectedAgent.tools.map((tool) => (
                              <li key={tool} className="flex items-center gap-2 text-sm">
                                <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-brand-violet" />
                                <span className="font-mono text-xs">{tool}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-sm text-muted-foreground">
                            {t('agent_orchestrator.playground.result.noDeclaredTools')}
                          </p>
                        )}
                      </section>
                    )}
                    <section className="space-y-2">
                      <SectionHeader title={t('agent_orchestrator.playground.result.rawOutput')} />
                      <JsonDisplay data={result} />
                    </section>
                  </div>
                </CollapsibleSection>
              ) : null}
            </div>
          </div>
        </div>
        {/* Its own card below the result: the run POST does not return until the
            agent finishes, so this is the only live view of what it is doing, and
            it stays readable afterwards as the record of which sources answered. */}
        <WebSearchActivity className="mt-4" />

        <div className="mt-4 empty:hidden">
          <InjectionSpot
            spotId={extensionPoints.hosts.playgroundPanels.spotId}
            context={{
              agentId,
              runtime: selectedAgent?.runtime ?? null,
              externalRunner: selectedAgent?.externalRunner ?? null,
              runId,
              resultKind: result?.kind ?? null,
            }}
            data={result}
          />
        </div>

        {result && runId && result.kind !== 'pending' ? (
          <div className="mt-4">
            <PlaygroundEvalPanel runId={runId} agentId={agentId} />
          </div>
        ) : null}
      </PageBody>
    </Page>
  )
}
