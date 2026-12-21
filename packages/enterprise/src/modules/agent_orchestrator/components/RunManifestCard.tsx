"use client"

import * as React from 'react'
import { Copy } from 'lucide-react'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { RunFactsView, SpanView } from './types'
import { findRunManifestView, type RunManifestView } from '../lib/trace/runManifestView'

const HASH_PREFIX = 'sha256:'
const HASH_VISIBLE_CHARS = 12

export type { RunManifestView }

export function findRunManifest(spans: readonly SpanView[]): RunManifestView | null {
  return findRunManifestView(spans)
}

export function shortenHash(value: string): string {
  const body = value.startsWith(HASH_PREFIX) ? value.slice(HASH_PREFIX.length) : value
  if (body.length <= HASH_VISIBLE_CHARS) return value
  return `${body.slice(0, HASH_VISIBLE_CHARS)}…`
}

function HashValue({ value }: { value: string }) {
  const t = useT()
  const copy = React.useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    navigator.clipboard.writeText(value).then(
      () => flash(t('agent_orchestrator.traces.detail.manifest.copied'), 'success'),
      () => flash(t('agent_orchestrator.traces.detail.manifest.copyFailed'), 'error'),
    )
  }, [t, value])
  return (
    <span className="flex min-w-0 items-center gap-1">
      <SimpleTooltip content={value}>
        <span className="truncate font-mono text-xs text-foreground">{shortenHash(value)}</span>
      </SimpleTooltip>
      <IconButton
        type="button"
        variant="ghost"
        size="xs"
        onClick={copy}
        aria-label={t('agent_orchestrator.traces.detail.manifest.copy')}
      >
        <Copy className="size-3.5" />
      </IconButton>
    </span>
  )
}

function MonoValue({ children }: { children: React.ReactNode }) {
  return <span className="break-all font-mono text-xs text-foreground">{children}</span>
}

type ManifestRow = { key: string; label: string; value: React.ReactNode }

function idPairs(entries: Array<[string, string | null | undefined]>): string | null {
  const present = entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0)
  if (present.length === 0) return null
  return present.map(([label, value]) => `${label}: ${value}`).join(' · ')
}

function IdPairsValue({ named, raw, className }: { named: string; raw: string | null; className?: string }) {
  return <span className={className} title={raw && raw !== named ? raw : undefined}>{named}</span>
}

function buildRows(
  manifestView: RunManifestView | null,
  facts: RunFactsView,
  t: ReturnType<typeof useT>,
  userNames: Readonly<Record<string, string>>,
): ManifestRow[] {
  const manifest: RunManifestView = manifestView ?? {}
  const rows: ManifestRow[] = []
  const push = (labelKey: string, value: React.ReactNode | null | undefined) => {
    if (value == null || value === '') return
    rows.push({ key: labelKey, label: t(labelKey), value })
  }
  const definitionHash = facts.definitionHash
  push('agent_orchestrator.traces.detail.manifest.definitionHash', definitionHash ? <HashValue value={definitionHash} /> : null)
  push('agent_orchestrator.traces.detail.manifest.runtime', manifest['om.runtime'] ? <MonoValue>{manifest['om.runtime']}</MonoValue> : null)
  push('agent_orchestrator.traces.detail.manifest.source', manifest['om.agent.source'] ? <MonoValue>{manifest['om.agent.source']}</MonoValue> : null)
  const override = manifest['om.prompt.override']
  push(
    'agent_orchestrator.traces.detail.manifest.promptOverride',
    override ? (
      <MonoValue>
        {t('agent_orchestrator.traces.detail.manifest.promptOverrideValue', undefined, {
          id: override.id,
          version: override.version,
        })}
      </MonoValue>
    ) : null,
  )
  const systemPromptHash = manifest['om.prompt.system.sha256']
  push('agent_orchestrator.traces.detail.manifest.systemPromptHash', systemPromptHash ? <HashValue value={systemPromptHash} /> : null)
  const toolNames = manifest['om.tools.names']
  const toolsHash = manifest['om.tools.sha256']
  if (toolNames || toolsHash) {
    push(
      'agent_orchestrator.traces.detail.manifest.tools',
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        {toolNames ? (
          <span className="text-sm tabular-nums text-foreground">
            {t('agent_orchestrator.traces.detail.manifest.toolsCount', undefined, { count: toolNames.length })}
          </span>
        ) : null}
        {toolsHash ? <HashValue value={toolsHash} /> : null}
      </span>,
    )
  }
  push('agent_orchestrator.traces.detail.manifest.modelDeclared', manifest['om.model.declared'] ? <MonoValue>{manifest['om.model.declared']}</MonoValue> : null)
  push('agent_orchestrator.traces.detail.manifest.modelResolved', manifest['om.model.resolved'] ? <MonoValue>{manifest['om.model.resolved']}</MonoValue> : null)
  push('agent_orchestrator.traces.detail.manifest.provider', manifest['om.provider'] ? <MonoValue>{manifest['om.provider']}</MonoValue> : null)
  const knowledgeEntries = Object.entries(manifest['om.knowledge'] ?? {})
  push(
    'agent_orchestrator.traces.detail.manifest.knowledge',
    knowledgeEntries.length > 0 ? (
      <ul className="space-y-0.5">
        {knowledgeEntries.map(([key, version]) => (
          <li key={key} className="break-all font-mono text-xs text-foreground">
            {key} → {version}
          </li>
        ))}
      </ul>
    ) : null,
  )
  const nameOf = (id: string | null | undefined) => id ? userNames[id] ?? id : id
  if (facts.invokerKind) {
    const userLabel = t('agent_orchestrator.traces.detail.manifest.invokerUser')
    const apiKeyLabel = t('agent_orchestrator.traces.detail.manifest.invokerApiKey')
    const ownerLabel = t('agent_orchestrator.traces.detail.manifest.invokerOwner')
    const ids = idPairs([
      [userLabel, nameOf(facts.invokerUserId)],
      [apiKeyLabel, facts.invokerApiKeyId],
      [ownerLabel, nameOf(facts.invokerOwnerUserId)],
    ])
    const rawIds = idPairs([
      [userLabel, facts.invokerUserId],
      [apiKeyLabel, facts.invokerApiKeyId],
      [ownerLabel, facts.invokerOwnerUserId],
    ])
    push(
      'agent_orchestrator.traces.detail.manifest.invoker',
      <span className="block min-w-0">
        <MonoValue>{facts.invokerKind}</MonoValue>
        {ids ? <IdPairsValue named={ids} raw={rawIds} className="block break-all font-mono text-xs text-muted-foreground" /> : null}
      </span>,
    )
  }
  push('agent_orchestrator.traces.detail.manifest.entryPoint', facts.entryPoint ? <MonoValue>{facts.entryPoint}</MonoValue> : null)
  push('agent_orchestrator.traces.detail.manifest.channel', facts.channel ? <MonoValue>{facts.channel}</MonoValue> : null)
  push('agent_orchestrator.traces.detail.manifest.correlationId', facts.correlationId ? <MonoValue>{facts.correlationId}</MonoValue> : null)
  if (facts.principalId || facts.principalUserId || facts.onBehalfOfUserId) {
    const agentLabel = t('agent_orchestrator.traces.detail.manifest.principalAgent')
    const agentUserLabel = t('agent_orchestrator.traces.detail.manifest.principalAgentUser')
    const onBehalfOfLabel = t('agent_orchestrator.traces.detail.manifest.principalOnBehalfOf')
    const ids = idPairs([
      [agentLabel, facts.principalId],
      [agentUserLabel, nameOf(facts.principalUserId)],
      [onBehalfOfLabel, nameOf(facts.onBehalfOfUserId)],
    ])
    const rawIds = idPairs([
      [agentLabel, facts.principalId],
      [agentUserLabel, facts.principalUserId],
      [onBehalfOfLabel, facts.onBehalfOfUserId],
    ])
    push(
      'agent_orchestrator.traces.detail.manifest.principal',
      ids ? <IdPairsValue named={ids} raw={rawIds} /> : null,
    )
  }
  const toolAcl = manifest['om.tool_acl']
  if (toolAcl) {
    const deniedTools = toolAcl.denied_by_principal
    const deniedCount = Math.max(toolAcl.denied_count ?? deniedTools.length, deniedTools.length)
    const hiddenCount = deniedCount - deniedTools.length
    const isFallbackToCaller = toolAcl.effective_mode === 'caller' || Boolean(toolAcl.fallback_reason)
    push(
      'agent_orchestrator.traces.detail.manifest.toolAcl',
      <span className="block min-w-0 space-y-1" data-testid="run-manifest-tool-acl">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <MonoValue>
            {isFallbackToCaller ? `${toolAcl.mode} → ${toolAcl.effective_mode ?? 'caller'}` : toolAcl.mode}
          </MonoValue>
          {isFallbackToCaller ? (
            <StatusBadge variant="warning">
              {toolAcl.fallback_reason === 'no_principal'
                ? t('agent_orchestrator.traces.detail.manifest.toolAclFallbackNoPrincipal')
                : t('agent_orchestrator.traces.detail.manifest.toolAclFallback')}
            </StatusBadge>
          ) : deniedCount > 0 ? (
            <StatusBadge variant="warning">
              {t('agent_orchestrator.traces.detail.manifest.toolAclDenied', undefined, { count: deniedCount })}
            </StatusBadge>
          ) : (
            <span className="text-xs text-muted-foreground">
              {t('agent_orchestrator.traces.detail.manifest.toolAclNoneDenied')}
            </span>
          )}
        </span>
        {deniedTools.length > 0 ? (
          <ul className="space-y-0.5">
            {deniedTools.map((toolName) => (
              <li key={toolName} className="break-all font-mono text-xs text-foreground">
                {toolName}
              </li>
            ))}
          </ul>
        ) : null}
        {hiddenCount > 0 ? (
          <span className="block text-xs text-muted-foreground">
            {t('agent_orchestrator.traces.detail.manifest.toolAclMore', undefined, { count: hiddenCount })}
          </span>
        ) : null}
      </span>,
    )
  }
  push('agent_orchestrator.traces.detail.manifest.capture', facts.captureLevel ? <MonoValue>{facts.captureLevel}</MonoValue> : null)
  push(
    'agent_orchestrator.traces.detail.manifest.truncated',
    manifest['om.manifest.truncated'] ? (
      <StatusBadge variant="warning">{t('agent_orchestrator.traces.detail.manifest.truncatedValue')}</StatusBadge>
    ) : null,
  )
  return rows
}

const NO_USER_NAMES: Readonly<Record<string, string>> = {}

const NO_RUN_FACTS: RunFactsView = {}

export function RunManifestCard({
  spans,
  agentVersion,
  run = NO_RUN_FACTS,
  userNames = NO_USER_NAMES,
}: {
  spans: readonly SpanView[]
  agentVersion: string | null
  run?: RunFactsView
  userNames?: Readonly<Record<string, string>>
}) {
  const t = useT()
  const manifest = React.useMemo(() => findRunManifest(spans), [spans])
  const rows = buildRows(manifest, run, t, userNames)
  return (
    <section
      className="rounded-xl border border-border bg-card p-5 shadow-sm"
      data-testid="run-manifest-card"
    >
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{t('agent_orchestrator.traces.detail.manifest.title')}</h2>
      </div>
      <dl className="grid grid-cols-1 gap-x-3 gap-y-1.5 text-sm sm:grid-cols-3">
        {agentVersion ? (
          <>
            <dt className="text-muted-foreground">{t('agent_orchestrator.traces.detail.manifest.agentVersion')}</dt>
            <dd className="min-w-0 sm:col-span-2">
              <MonoValue>{agentVersion}</MonoValue>
            </dd>
          </>
        ) : null}
        {rows.map((row) => (
          <React.Fragment key={row.key}>
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="min-w-0 sm:col-span-2">{row.value}</dd>
          </React.Fragment>
        ))}
      </dl>
      {manifest || rows.length > 0 ? null : (
        <p className="mt-2 text-sm text-muted-foreground">{t('agent_orchestrator.traces.detail.manifest.notRecorded')}</p>
      )}
    </section>
  )
}
