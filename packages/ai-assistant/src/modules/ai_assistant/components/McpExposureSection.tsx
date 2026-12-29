'use client'

import * as React from 'react'
import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { ArrowRight } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'

type McpMutationMode = 'direct' | 'deny' | 'approval'

type McpHiddenReason =
  | 'expose_false'
  | 'denylist'
  | 'not_allowlisted'
  | 'mutation_mode'
  | 'agent_tools_off'
  | 'agent_unavailable'

export type McpExposureTool = {
  name: string
  module: string
  exposed: boolean
  hiddenReason: McpHiddenReason | null
  isMutation: boolean
  agentRef: { agentId: string; engine: string } | null
  effectiveMutationMode?: McpMutationMode | null
  mutationModeSource?: 'tool_override' | 'tenant_override' | 'env' | 'default' | null
  isDestructive?: boolean
  externalWriteEligible?: boolean
}

export type McpExposureView = {
  mutationMode: McpMutationMode
  envCeiling?: McpMutationMode | null
  allowlist: string[] | null
  denylist: string[]
  agentToolsEnabled: boolean
  tools: McpExposureTool[]
}

type TranslateFn = ReturnType<typeof useT>

async function fetchMcpExposure(): Promise<McpExposureView> {
  const result = await apiCall<McpExposureView>('/api/ai_assistant/tools?view=mcp')
  if (!result.ok || !result.result) throw new Error('[internal] Failed to fetch MCP exposure')
  return result.result
}

function mutationModeLabel(t: TranslateFn, mode: McpMutationMode): string {
  switch (mode) {
    case 'deny':
      return t('ai_assistant.mcp.exposure.mutationMode.deny', 'Deny: mutation tools are hidden and refused')
    case 'approval':
      return t('ai_assistant.mcp.exposure.mutationMode.approval', 'Approval: mutation calls wait for human approval')
    default:
      return t('ai_assistant.mcp.exposure.mutationMode.direct', 'Direct: mutation tools run without approval')
  }
}

function ceilingModeLabel(t: TranslateFn, mode: McpMutationMode): string {
  switch (mode) {
    case 'deny':
      return t('ai_assistant.mcpPolicies.modes.deny', 'Deny')
    case 'approval':
      return t('ai_assistant.mcpPolicies.modes.approval', 'Approval')
    default:
      return t('ai_assistant.mcpPolicies.modes.direct', 'Direct')
  }
}

function computePostureCounts(view: McpExposureView) {
  let direct = 0
  let directDestructive = 0
  let approval = 0
  let deny = 0
  let readOnly = 0

  for (const tool of view.tools) {
    if (!tool.isMutation) {
      readOnly += 1
      continue
    }
    const hiddenByExposure =
      !tool.exposed && tool.hiddenReason !== null && tool.hiddenReason !== 'mutation_mode'
    if (hiddenByExposure) continue
    const effective = tool.effectiveMutationMode ?? view.mutationMode
    if (effective === 'direct') {
      direct += 1
      if (tool.isDestructive) directDestructive += 1
    } else if (effective === 'approval') {
      approval += 1
    } else {
      deny += 1
    }
  }

  return { direct, directDestructive, approval, deny, readOnly }
}

export function McpExposureSectionContent({ view }: { view: McpExposureView }) {
  const t = useT()
  const counts = React.useMemo(() => computePostureCounts(view), [view])

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-mcp-exposure-posture="">
        <div className="rounded-md bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t('ai_assistant.mcpPolicies.kpi.direct', 'Direct')}
            </span>
            {counts.direct > 0 ? (
              <StatusBadge variant={counts.directDestructive > 0 ? 'error' : 'warning'} dot>
                {counts.direct}
              </StatusBadge>
            ) : (
              <Badge variant="outline">{counts.direct}</Badge>
            )}
          </div>
        </div>
        <div className="rounded-md bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t('ai_assistant.mcpPolicies.kpi.approval', 'Approval')}
            </span>
            <StatusBadge variant="info" dot>
              {counts.approval}
            </StatusBadge>
          </div>
        </div>
        <div className="rounded-md bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t('ai_assistant.mcpPolicies.kpi.deny', 'Deny')}
            </span>
            <StatusBadge variant="neutral" dot>
              {counts.deny}
            </StatusBadge>
          </div>
        </div>
        <div className="rounded-md bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t('ai_assistant.mcpPolicies.kpi.readOnly', 'Read-only')}
            </span>
            <Badge variant="outline">{counts.readOnly}</Badge>
          </div>
        </div>
      </div>

      <dl className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-md bg-muted/30 px-3 py-2 text-xs">
        <div className="flex items-center gap-2">
          <dt className="font-medium text-muted-foreground">
            {t('ai_assistant.mcp.exposure.mutationModeLabel', 'Mutation mode')}:
          </dt>
          <dd>{mutationModeLabel(t, view.mutationMode)}</dd>
        </div>
        {view.envCeiling ? (
          <div className="flex items-center gap-2">
            <dt className="font-medium text-muted-foreground">
              {t('ai_assistant.mcpPolicies.env.ceilingLabel', 'Server ceiling')}:
            </dt>
            <dd>
              <Badge variant="outline">{ceilingModeLabel(t, view.envCeiling)}</Badge>
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  )
}

export function McpExposureSection() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const exposureQuery = useQuery({
    queryKey: ['ai-assistant', 'tools', 'mcp-exposure', scopeVersion],
    queryFn: fetchMcpExposure,
    staleTime: 60000,
  })
  const view = exposureQuery.data

  return (
    <div className="rounded-lg border bg-card p-6" data-ai-assistant-mcp-exposure="">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold">
            {t('ai_assistant.mcp.exposure.title', 'MCP exposure')}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t(
              'ai_assistant.mcp.exposure.summaryDescription',
              'Overview of MCP tool write posture for the active scope. Configure per-tool Deny, Approval, or Direct modes on the MCP Tools page.',
            )}
          </p>
        </div>
        <Button asChild variant="outline" size="sm" className="shrink-0">
          <Link href="/backend/config/ai-assistant/mcp-tools" data-mcp-exposure-manage-link="">
            {t('ai_assistant.mcp.exposure.manageTools', 'Manage MCP tools')}
            <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      {exposureQuery.isLoading ? (
        <LoadingMessage label={t('ai_assistant.mcp.exposure.loading', 'Loading MCP exposure...')} />
      ) : exposureQuery.isError || !view ? (
        <ErrorMessage label={t('ai_assistant.mcp.exposure.error', 'Failed to load MCP exposure.')} />
      ) : (
        <McpExposureSectionContent view={view} />
      )}
    </div>
  )
}

export default McpExposureSection
