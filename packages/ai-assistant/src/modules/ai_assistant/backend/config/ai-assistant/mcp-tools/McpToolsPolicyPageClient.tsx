'use client'

import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Eye,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Wrench,
} from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { cn } from '@open-mercato/shared/lib/utils'
import { PageHeader } from '@open-mercato/ui/backend/Page'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildUpsertOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { CheckboxField } from '@open-mercato/ui/primitives/checkbox-field'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@open-mercato/ui/primitives/segmented-control'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@open-mercato/ui/primitives/sheet'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'

export type McpMutationMode = 'deny' | 'approval' | 'direct'
export type McpToolMutationModeSource = 'tool_override' | 'tenant_override' | 'env' | 'default'
export type McpHiddenReason =
  | 'expose_false'
  | 'denylist'
  | 'not_allowlisted'
  | 'mutation_mode'
  | 'agent_tools_off'
  | 'agent_unavailable'

export type McpPolicyToolItem = {
  name: string
  displayName: string
  description: string
  module: string
  isMutation: boolean
  isDestructive: boolean
  approvalRefused: boolean
  explicitDirectOnly: boolean
  externalWriteEligible: boolean
  requiredFeatures: string[]
  agentRef: { agentId: string; engine: string } | null
  exposed: boolean
  hiddenReason: McpHiddenReason | null
  effectiveMutationMode: McpMutationMode | null
  storedOverride: McpMutationMode | null
  inheritedTenantOverride?: McpMutationMode | null
  mutationModeSource: McpToolMutationModeSource | null
  cappedByCeiling: boolean
  allowedMutationModes: McpMutationMode[]
}

export type McpPoliciesResponse = {
  scope: {
    kind: 'tenant' | 'organization'
    organizationId: string | null
    organizationName: string | null
  }
  envDefault: McpMutationMode
  envDefaultSource: 'env' | 'default'
  envCeiling: McpMutationMode | null
  envCeilingSource: 'env' | 'env_deny_implicit' | null
  envCeilingInvalid: boolean
  allowlist: string[] | null
  denylist: string[]
  agentToolsEnabled: boolean
  canManage: boolean
  updatedAt: string | null
  counts: {
    direct: number
    directDestructive: number
    approval: number
    deny: number
    hiddenByExposure: number
    readOnly: number
  }
  tools: McpPolicyToolItem[]
}

type SegmentValue = 'write' | 'read-only' | 'all'
type PostureFilter = 'direct' | 'approval' | 'deny' | 'read-only' | null

type TranslateFn = ReturnType<typeof useT>

const MODE_RANK: Record<McpMutationMode, number> = {
  deny: 0,
  approval: 1,
  direct: 2,
}

async function fetchMcpPolicies(): Promise<McpPoliciesResponse> {
  const res = await apiCall<McpPoliciesResponse>('/api/ai_assistant/mcp-policies')
  if (!res.ok || !res.result) {
    const errBody = res.result as { error?: string } | null
    throw new Error(errBody?.error || 'Failed to load MCP tool policies')
  }
  return res.result
}

function modeLabel(t: TranslateFn, mode: McpMutationMode): string {
  switch (mode) {
    case 'deny':
      return t('ai_assistant.mcpPolicies.modes.deny', 'Deny')
    case 'approval':
      return t('ai_assistant.mcpPolicies.modes.approval', 'Approval')
    case 'direct':
      return t('ai_assistant.mcpPolicies.modes.direct', 'Direct')
  }
}

function hiddenReasonLabel(t: TranslateFn, reason: McpHiddenReason | null): string {
  switch (reason) {
    case 'expose_false':
      return t('ai_assistant.mcp.exposure.hiddenReason.exposeFalse', 'Opted out of MCP by the tool')
    case 'denylist':
      return t('ai_assistant.mcp.exposure.hiddenReason.denylist', 'Matched by the denylist')
    case 'not_allowlisted':
      return t('ai_assistant.mcp.exposure.hiddenReason.notAllowlisted', 'Not on the allowlist')
    case 'mutation_mode':
      return t('ai_assistant.mcp.exposure.hiddenReason.mutationMode', 'Hidden by the mutation mode')
    case 'agent_tools_off':
      return t('ai_assistant.mcp.exposure.hiddenReason.agentToolsOff', 'Agent tools are disabled')
    case 'agent_unavailable':
      return t('ai_assistant.mcp.exposure.hiddenReason.agentUnavailable', 'The agent is unavailable')
    default:
      return t('ai_assistant.mcp.exposure.hidden', 'Hidden')
  }
}

function computeDraftEffectiveMode(
  tool: McpPolicyToolItem,
  draftValue: McpMutationMode | null | undefined,
  scopeKind: 'tenant' | 'organization',
  envDefault: McpMutationMode,
  envCeiling: McpMutationMode | null,
  envCeilingInvalid: boolean,
): McpMutationMode | null {
  if (!tool.isMutation) return null
  if (draftValue === undefined) return tool.effectiveMutationMode
  if (envCeilingInvalid) return 'deny'
  let candidate: McpMutationMode
  if (draftValue !== null) {
    candidate = draftValue
  } else if (scopeKind === 'organization' && tool.inheritedTenantOverride) {
    // Resetting an organization override reverts to the inherited tenant-wide override
    candidate = tool.inheritedTenantOverride
  } else {
    candidate = envDefault
  }
  if (envCeiling !== null && MODE_RANK[candidate] > MODE_RANK[envCeiling]) {
    candidate = envCeiling
  }
  if (candidate === 'approval' && tool.approvalRefused) {
    return 'deny'
  }
  if (tool.explicitDirectOnly && candidate !== 'direct') {
    return 'deny'
  }
  return candidate
}

function getDraftStoredOverride(
  tool: McpPolicyToolItem,
  draftOverrides: Record<string, McpMutationMode | null>,
): McpMutationMode | null {
  if (Object.prototype.hasOwnProperty.call(draftOverrides, tool.name)) {
    return draftOverrides[tool.name] ?? null
  }
  return tool.storedOverride
}

export function McpToolsPolicyPageClient() {
  const t = useT()
  const searchParams = useSearchParams()
  const queryClient = useQueryClient()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm: confirmDialog, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation } = useGuardedMutation({
    contextId: 'ai_assistant.mcp_policies',
  })

  const initialQuery = searchParams?.get('q') ?? ''
  const [search, setSearch] = React.useState(initialQuery)
  const [segment, setSegment] = React.useState<SegmentValue>('write')
  const [postureFilter, setPostureFilter] = React.useState<PostureFilter>(null)
  const [customOnly, setCustomOnly] = React.useState(false)
  const [destructiveOnly, setDestructiveOnly] = React.useState(false)
  const [externalOnly, setExternalOnly] = React.useState(false)
  const [draftOverrides, setDraftOverrides] = React.useState<Record<string, McpMutationMode | null>>({})
  const [confirmedDestructiveTools, setConfirmedDestructiveTools] = React.useState<Record<string, boolean>>({})
  const [pendingRiskTool, setPendingRiskTool] = React.useState<McpPolicyToolItem | null>(null)
  const [riskAckChecked, setRiskAckChecked] = React.useState(false)
  const [selectedToolName, setSelectedToolName] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [resetting, setResetting] = React.useState(false)
  const isMutating = saving || resetting

  // Reset local draft when active organization scope changes
  React.useEffect(() => {
    setDraftOverrides({})
    setConfirmedDestructiveTools({})
    setPendingRiskTool(null)
    setRiskAckChecked(false)
    setSelectedToolName(null)
  }, [scopeVersion])

  // Sync ?q= deep-link parameter on navigation
  React.useEffect(() => {
    const q = searchParams?.get('q') ?? ''
    if (q) {
      setSearch(q)
      setSegment('all')
    }
  }, [searchParams])

  const queryKey = React.useMemo(
    () => ['ai-assistant', 'mcp-policies', scopeVersion] as const,
    [scopeVersion],
  )

  const policyQuery = useQuery({
    queryKey,
    queryFn: fetchMcpPolicies,
    staleTime: 30_000,
  })

  const data = policyQuery.data

  const scopeLabel = React.useMemo(() => {
    if (!data) return ''
    if (data.scope.kind === 'tenant') {
      return t('ai_assistant.mcpPolicies.scope.tenantWide', 'Tenant-wide default')
    }
    return t('ai_assistant.mcpPolicies.scope.organization', 'Organization: {name}', {
      name: data.scope.organizationName || data.scope.organizationId || '',
    })
  }, [data, t])

  const toolByName = React.useMemo(() => {
    const map = new Map<string, McpPolicyToolItem>()
    for (const tool of data?.tools ?? []) {
      map.set(tool.name, tool)
    }
    return map
  }, [data])

  const selectedTool = React.useMemo(
    () => (selectedToolName ? (toolByName.get(selectedToolName) ?? null) : null),
    [selectedToolName, toolByName],
  )

  const dirtyChanges = React.useMemo(() => {
    if (!data) return []
    const changes: Array<{
      tool: McpPolicyToolItem
      fromMode: McpMutationMode | null
      toMode: McpMutationMode | null
      nextOverride: McpMutationMode | null
    }> = []
    for (const [toolName, nextOverride] of Object.entries(draftOverrides)) {
      const tool = toolByName.get(toolName)
      if (!tool) continue
      if (nextOverride === tool.storedOverride) continue
      const toMode = computeDraftEffectiveMode(
        tool,
        nextOverride,
        data.scope.kind,
        data.envDefault,
        data.envCeiling,
        data.envCeilingInvalid,
      )
      changes.push({
        tool,
        fromMode: tool.effectiveMutationMode,
        toMode,
        nextOverride,
      })
    }
    return changes.sort((a, b) => a.tool.name.localeCompare(b.tool.name))
  }, [data, draftOverrides, toolByName])

  const storedOverrideCount = React.useMemo(() => {
    if (!data) return 0
    return data.tools.filter((tool) => tool.storedOverride !== null).length
  }, [data])

  const cappedTools = React.useMemo(() => {
    if (!data) return []
    return data.tools.filter((tool) => tool.cappedByCeiling)
  }, [data])

  const applyDraftChange = React.useCallback(
    (tool: McpPolicyToolItem, nextOverride: McpMutationMode | null) => {
      if (isMutating) return
      setDraftOverrides((prev) => {
        const next = { ...prev }
        if (nextOverride === tool.storedOverride) {
          delete next[tool.name]
        } else {
          next[tool.name] = nextOverride
        }
        return next
      })
      if (nextOverride !== 'direct') {
        setConfirmedDestructiveTools((prev) => {
          if (!prev[tool.name]) return prev
          const copy = { ...prev }
          delete copy[tool.name]
          return copy
        })
      }
    },
    [isMutating],
  )

  const handleModeSelection = React.useCallback(
    (tool: McpPolicyToolItem, nextMode: McpMutationMode) => {
      if (!data?.canManage || isMutating) return
      if (!tool.allowedMutationModes.includes(nextMode)) return

      const needsRiskConfirmation =
        nextMode === 'direct' &&
        (tool.isDestructive || tool.explicitDirectOnly) &&
        tool.storedOverride !== 'direct' &&
        !confirmedDestructiveTools[tool.name]

      if (needsRiskConfirmation) {
        setPendingRiskTool(tool)
        setRiskAckChecked(false)
        return
      }

      applyDraftChange(tool, nextMode)
    },
    [applyDraftChange, confirmedDestructiveTools, data?.canManage, isMutating],
  )

  const confirmRiskModal = React.useCallback(() => {
    if (!pendingRiskTool || !riskAckChecked || isMutating) return
    const target = pendingRiskTool
    setConfirmedDestructiveTools((prev) => ({ ...prev, [target.name]: true }))
    applyDraftChange(target, 'direct')
    setPendingRiskTool(null)
    setRiskAckChecked(false)
  }, [applyDraftChange, isMutating, pendingRiskTool, riskAckChecked])

  // Cmd/Ctrl+Enter submits destructive risk confirmation modal once acknowledged
  React.useEffect(() => {
    if (!pendingRiskTool) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && riskAckChecked) {
        event.preventDefault()
        confirmRiskModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmRiskModal, pendingRiskTool, riskAckChecked])

  const handleBulkModuleAction = React.useCallback(
    (moduleTools: McpPolicyToolItem[], action: string) => {
      if (!data?.canManage || isMutating) return
      const mutationTools = moduleTools.filter((tool) => tool.isMutation)
      for (const tool of mutationTools) {
        if (action === 'deny' && tool.allowedMutationModes.includes('deny')) {
          applyDraftChange(tool, 'deny')
        } else if (action === 'approval' && tool.allowedMutationModes.includes('approval')) {
          applyDraftChange(tool, 'approval')
        } else if (
          action === 'safe-direct' &&
          !tool.isDestructive &&
          !tool.explicitDirectOnly &&
          tool.allowedMutationModes.includes('direct')
        ) {
          applyDraftChange(tool, 'direct')
        } else if (action === 'reset') {
          applyDraftChange(tool, null)
        }
      }
    },
    [applyDraftChange, data?.canManage, isMutating],
  )

  const handleSave = React.useCallback(async () => {
    if (!data || dirtyChanges.length === 0 || isMutating) return
    setSaving(true)
    try {
      const overridesPayload: Record<string, McpMutationMode | null> = {}
      const confirmDestructiveDirect: string[] = []
      for (const change of dirtyChanges) {
        overridesPayload[change.tool.name] = change.nextOverride
        if (
          change.nextOverride === 'direct' &&
          (change.tool.isDestructive || change.tool.explicitDirectOnly) &&
          change.tool.storedOverride !== 'direct'
        ) {
          confirmDestructiveDirect.push(change.tool.name)
        }
      }

      const call = await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(buildUpsertOptimisticLockHeader(data.updatedAt), () =>
            apiCall<McpPoliciesResponse & { ok?: boolean; error?: string }>(
              '/api/ai_assistant/mcp-policies',
              {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  overrides: overridesPayload,
                  ...(confirmDestructiveDirect.length > 0 ? { confirmDestructiveDirect } : {}),
                }),
              },
            ),
          ),
        context: {},
        mutationPayload: { overrides: overridesPayload },
      })

      if (!call.ok) {
        const conflictHandled = surfaceRecordConflict(
          { status: call.status, body: call.result },
          t,
          {
            onRefresh: () => {
              setDraftOverrides({})
              setConfirmedDestructiveTools({})
              void queryClient.invalidateQueries({ queryKey })
            },
          },
        )
        if (!conflictHandled) {
          const message =
            (call.result as { error?: string } | null)?.error ||
            t('ai_assistant.mcpPolicies.saveError', 'Failed to save MCP tool policies.')
          flash(message, 'error')
        }
        return
      }

      setDraftOverrides((prev) => {
        const next = { ...prev }
        for (const [toolName, submittedValue] of Object.entries(overridesPayload)) {
          if (Object.prototype.hasOwnProperty.call(next, toolName) && next[toolName] === submittedValue) {
            delete next[toolName]
          }
        }
        return next
      })
      setConfirmedDestructiveTools((prev) => {
        const next = { ...prev }
        for (const [toolName, submittedValue] of Object.entries(overridesPayload)) {
          if (submittedValue === 'direct') {
            delete next[toolName]
          }
        }
        return next
      })
      if (call.result) {
        queryClient.setQueryData(queryKey, call.result)
      } else {
        await queryClient.invalidateQueries({ queryKey })
      }
      await queryClient.invalidateQueries({ queryKey: ['ai-assistant', 'tools', 'mcp-exposure'] })
      flash(
        t('ai_assistant.mcpPolicies.saveSuccess', 'MCP tool policies saved.'),
        'success',
      )
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : t('ai_assistant.mcpPolicies.saveError', 'Failed to save MCP tool policies.')
      flash(message, 'error')
    } finally {
      setSaving(false)
    }
  }, [data, dirtyChanges, isMutating, queryClient, queryKey, runMutation, t])

  const handleResetAll = React.useCallback(async () => {
    if (!data || !data.canManage || isMutating) return
    const confirmed = await confirmDialog({
      title: t('ai_assistant.mcpPolicies.resetAll.title', 'Reset all overrides?'),
      text: t(
        'ai_assistant.mcpPolicies.resetAll.description',
        'All custom MCP tool write-mode overrides in "{scope}" will be removed and revert to inherited defaults.',
        { scope: scopeLabel },
      ),
      confirmText: t('ai_assistant.mcpPolicies.resetAll.confirm', 'Reset overrides'),
      variant: 'destructive',
    })
    if (!confirmed) return

    setResetting(true)
    try {
      const call = await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(buildUpsertOptimisticLockHeader(data.updatedAt), () =>
            apiCall<{ ok?: boolean; cleared?: number; error?: string }>(
              '/api/ai_assistant/mcp-policies',
              { method: 'DELETE' },
            ),
          ),
        context: {},
        mutationPayload: { resetAll: true },
      })

      if (!call.ok) {
        const conflictHandled = surfaceRecordConflict(
          { status: call.status, body: call.result },
          t,
          {
            onRefresh: () => {
              setDraftOverrides({})
              setConfirmedDestructiveTools({})
              void queryClient.invalidateQueries({ queryKey })
            },
          },
        )
        if (!conflictHandled) {
          const message =
            (call.result as { error?: string } | null)?.error ||
            t('ai_assistant.mcpPolicies.resetAll.error', 'Failed to reset MCP tool overrides.')
          flash(message, 'error')
        }
        return
      }

      setDraftOverrides({})
      setConfirmedDestructiveTools({})
      await queryClient.invalidateQueries({ queryKey })
      await queryClient.invalidateQueries({ queryKey: ['ai-assistant', 'tools', 'mcp-exposure'] })
      flash(
        t('ai_assistant.mcpPolicies.resetAll.success', 'All MCP tool overrides were reset.'),
        'success',
      )
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : t('ai_assistant.mcpPolicies.resetAll.error', 'Failed to reset MCP tool overrides.')
      flash(message, 'error')
    } finally {
      setResetting(false)
    }
  }, [confirmDialog, data, isMutating, queryClient, queryKey, runMutation, scopeLabel, t])

  // Filtering pipeline (segment counts reflect search + chip filters)
  const filteredBeforeSegment = React.useMemo(() => {
    if (!data) return []
    const needle = search.trim().toLowerCase()
    return data.tools.filter((tool) => {
      if (needle) {
        const hay = `${tool.name} ${tool.displayName} ${tool.description} ${tool.module}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      if (customOnly) {
        const currentOverride = getDraftStoredOverride(tool, draftOverrides)
        const hasInheritedTenant =
          data.scope.kind === 'organization' && tool.inheritedTenantOverride !== null
        if (currentOverride === null && !hasInheritedTenant) {
          return false
        }
      }
      if (destructiveOnly && !tool.isDestructive) return false
      if (externalOnly && !tool.externalWriteEligible) return false
      if (postureFilter) {
        if (postureFilter === 'read-only') {
          if (tool.isMutation) return false
        } else {
          if (!tool.isMutation) return false
          const draftEff = computeDraftEffectiveMode(
            tool,
            draftOverrides[tool.name],
            data.scope.kind,
            data.envDefault,
            data.envCeiling,
            data.envCeilingInvalid,
          )
          if (draftEff !== postureFilter) return false
        }
      }
      return true
    })
  }, [customOnly, data, destructiveOnly, draftOverrides, externalOnly, postureFilter, search])

  const writeMatches = React.useMemo(
    () => filteredBeforeSegment.filter((tool) => tool.isMutation),
    [filteredBeforeSegment],
  )
  const readOnlyMatches = React.useMemo(
    () => filteredBeforeSegment.filter((tool) => !tool.isMutation),
    [filteredBeforeSegment],
  )

  const visibleTools = React.useMemo(() => {
    if (segment === 'write') return writeMatches
    if (segment === 'read-only') return readOnlyMatches
    return filteredBeforeSegment
  }, [filteredBeforeSegment, readOnlyMatches, segment, writeMatches])

  const groupedTools = React.useMemo(() => {
    const groups = new Map<string, McpPolicyToolItem[]>()
    for (const tool of visibleTools) {
      const list = groups.get(tool.module) ?? []
      list.push(tool)
      groups.set(tool.module, list)
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b))
  }, [visibleTools])

  const hasActiveFilters = Boolean(
    search.trim() || postureFilter || customOnly || destructiveOnly || externalOnly,
  )

  const clearAllFilters = React.useCallback(() => {
    setSearch('')
    setPostureFilter(null)
    setCustomOnly(false)
    setDestructiveOnly(false)
    setExternalOnly(false)
  }, [])

  const togglePostureFilter = React.useCallback((next: Exclude<PostureFilter, null>) => {
    setPostureFilter((prev) => {
      const resolved = prev === next ? null : next
      if (resolved === 'read-only') {
        setSegment('read-only')
      } else if (resolved !== null) {
        setSegment('write')
      }
      return resolved
    })
  }, [])

  if (policyQuery.isLoading) {
    return (
      <LoadingMessage
        label={t('ai_assistant.mcpPolicies.loading', 'Loading MCP tool policies...')}
      />
    )
  }

  if (policyQuery.isError || !data) {
    return (
      <ErrorMessage
        label={t('ai_assistant.mcpPolicies.error', 'Failed to load MCP tool policies.')}
        action={
          <Button variant="outline" size="sm" onClick={() => void policyQuery.refetch()}>
            {t('ai_assistant.mcpPolicies.retry', 'Try again')}
          </Button>
        }
      />
    )
  }

  const alternateSegmentForEmpty: { target: SegmentValue; count: number; label: string } | null =
    visibleTools.length === 0 && filteredBeforeSegment.length > 0
      ? segment === 'write' && readOnlyMatches.length > 0
        ? {
            target: 'read-only',
            count: readOnlyMatches.length,
            label: t(
              'ai_assistant.mcpPolicies.empty.switchToReadOnly',
              'Show {count} read-only matches',
              { count: readOnlyMatches.length },
            ),
          }
        : segment === 'read-only' && writeMatches.length > 0
          ? {
              target: 'write',
              count: writeMatches.length,
              label: t(
                'ai_assistant.mcpPolicies.empty.switchToWrite',
                'Show {count} write matches',
                { count: writeMatches.length },
              ),
            }
          : null
      : null

  return (
    <div className="space-y-6 pb-24" data-mcp-policies-page="">
      <PageHeader
        title={t('ai_assistant.mcpPolicies.title', 'MCP Tools')}
        description={t(
          'ai_assistant.mcpPolicies.description',
          'Inspect MCP exposure and configure per-tool write modes (Deny, Approval, or Direct) for the active scope.',
        )}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" data-mcp-policy-scope-badge="">
              {scopeLabel}
            </Badge>
            {data.canManage && storedOverrideCount > 0 ? (
              <Button
                variant="outline"
                size="sm"
                disabled={resetting || saving}
                onClick={() => void handleResetAll()}
                data-mcp-policy-reset-all=""
              >
                <RotateCcw className="size-4" aria-hidden="true" />
                {t('ai_assistant.mcpPolicies.resetAll.button', 'Reset overrides')}
              </Button>
            ) : null}
          </div>
        }
      />

      {/* KPI Posture Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-mcp-policy-kpi-strip="">
        <Button
          variant="outline"
          onClick={() => togglePostureFilter('direct')}
          aria-pressed={postureFilter === 'direct'}
          data-mcp-kpi-card="direct"
          className={cn(
            'h-auto flex-col items-start gap-2 rounded-lg p-4 text-left',
            postureFilter === 'direct' && 'ring-2 ring-ring',
            data.counts.directDestructive > 0
              ? 'border-status-error-border bg-status-error-bg/30'
              : data.counts.direct > 0
                ? 'border-status-warning-border bg-status-warning-bg/30'
                : '',
          )}
        >
          <div className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{t('ai_assistant.mcpPolicies.kpi.direct', 'Direct')}</span>
            {data.counts.directDestructive > 0 ? (
              <ShieldAlert className="size-4 text-status-error-icon" aria-hidden="true" />
            ) : (
              <AlertTriangle className="size-4 text-status-warning-icon" aria-hidden="true" />
            )}
          </div>
          <span className="text-2xl font-semibold text-foreground">{data.counts.direct}</span>
          <span className="text-xs text-muted-foreground">
            {data.counts.directDestructive > 0
              ? t(
                  'ai_assistant.mcpPolicies.kpi.directDestructiveNote',
                  '{count} destructive',
                  { count: data.counts.directDestructive },
                )
              : t('ai_assistant.mcpPolicies.kpi.directNote', 'Runs without approval')}
          </span>
        </Button>

        <Button
          variant="outline"
          onClick={() => togglePostureFilter('approval')}
          aria-pressed={postureFilter === 'approval'}
          data-mcp-kpi-card="approval"
          className={cn(
            'h-auto flex-col items-start gap-2 rounded-lg p-4 text-left',
            postureFilter === 'approval' && 'ring-2 ring-ring',
          )}
        >
          <div className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{t('ai_assistant.mcpPolicies.kpi.approval', 'Approval')}</span>
            <ShieldCheck className="size-4 text-status-info-icon" aria-hidden="true" />
          </div>
          <span className="text-2xl font-semibold text-foreground">{data.counts.approval}</span>
          <span className="text-xs text-muted-foreground">
            {t('ai_assistant.mcpPolicies.kpi.approvalNote', 'Requires human review')}
          </span>
        </Button>

        <Button
          variant="outline"
          onClick={() => togglePostureFilter('deny')}
          aria-pressed={postureFilter === 'deny'}
          data-mcp-kpi-card="deny"
          className={cn(
            'h-auto flex-col items-start gap-2 rounded-lg p-4 text-left',
            postureFilter === 'deny' && 'ring-2 ring-ring',
          )}
        >
          <div className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{t('ai_assistant.mcpPolicies.kpi.deny', 'Deny')}</span>
            <ShieldOff className="size-4 text-status-neutral-icon" aria-hidden="true" />
          </div>
          <span className="text-2xl font-semibold text-foreground">{data.counts.deny}</span>
          <span className="text-xs text-muted-foreground">
            {data.counts.hiddenByExposure > 0
              ? t('ai_assistant.mcpPolicies.kpi.denyWithHiddenNote', '+ {count} hidden by env', {
                  count: data.counts.hiddenByExposure,
                })
              : t('ai_assistant.mcpPolicies.kpi.denyNote', 'Hidden & refused')}
          </span>
        </Button>

        <Button
          variant="outline"
          onClick={() => togglePostureFilter('read-only')}
          aria-pressed={postureFilter === 'read-only'}
          data-mcp-kpi-card="read-only"
          className={cn(
            'h-auto flex-col items-start gap-2 rounded-lg p-4 text-left',
            postureFilter === 'read-only' && 'ring-2 ring-ring',
          )}
        >
          <div className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground">
            <span>{t('ai_assistant.mcpPolicies.kpi.readOnly', 'Read-only')}</span>
            <Eye className="size-4 text-muted-foreground" aria-hidden="true" />
          </div>
          <span className="text-2xl font-semibold text-foreground">{data.counts.readOnly}</span>
          <span className="text-xs text-muted-foreground">
            {t('ai_assistant.mcpPolicies.kpi.readOnlyNote', 'Query & agent tools')}
          </span>
        </Button>
      </div>

      {/* ENV Baseline & Ceiling Banners */}
      <div className="space-y-3">
        <div className="rounded-lg border bg-card p-4" data-mcp-policy-env-summary="">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="font-medium text-muted-foreground">
                {t('ai_assistant.mcpPolicies.env.defaultLabel', 'ENV default (OM_MCP_MUTATION_MODE):')}
              </span>
              <Badge variant="outline">{modeLabel(t, data.envDefault)}</Badge>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-medium text-muted-foreground">
                {t('ai_assistant.mcp.exposure.allowlistLabel', 'Allowlist')}:
              </span>
              <span>
                {data.allowlist === null
                  ? t('ai_assistant.mcp.exposure.allowlistAll', 'All tools')
                  : data.allowlist.length > 0
                    ? <code className="text-xs">{data.allowlist.join(', ')}</code>
                    : t('ai_assistant.mcp.exposure.listNone', 'None')}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-medium text-muted-foreground">
                {t('ai_assistant.mcp.exposure.denylistLabel', 'Denylist')}:
              </span>
              <span>
                {data.denylist.length > 0
                  ? <code className="text-xs">{data.denylist.join(', ')}</code>
                  : t('ai_assistant.mcp.exposure.listNone', 'None')}
              </span>
            </div>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {t(
              'ai_assistant.mcpPolicies.env.processNote',
              'Reflects this app process environment variables (process-local CLI flags on separate MCP sidecars can differ). Widening HTTP MCP overrides apply to tenant-scoped API keys or x-om-session-token requests.',
            )}
          </p>
        </div>

        {data.envCeilingInvalid ? (
          <Alert status="error" style="lighter" size="default" data-mcp-policy-invalid-ceiling="">
            <AlertTitle>
              {t('ai_assistant.mcpPolicies.ceiling.invalidTitle', 'Invalid MCP mutation mode or ceiling configuration')}
            </AlertTitle>
            <AlertDescription>
              {t(
                'ai_assistant.mcpPolicies.ceiling.invalidBody',
                'The server has an unrecognized OM_MCP_MUTATION_MODE or OM_MCP_MAX_MUTATION_MODE value. All mutation tools fail closed to Deny until the server environment variable is fixed.',
              )}
            </AlertDescription>
          </Alert>
        ) : data.envCeiling !== null ? (
          <Alert status="information" style="lighter" size="default" data-mcp-policy-ceiling-banner="">
            <AlertTitle>
              {data.envCeilingSource === 'env_deny_implicit'
                ? t(
                    'ai_assistant.mcpPolicies.ceiling.implicitDenyTitle',
                    'Hard read-only ceiling active (OM_MCP_MUTATION_MODE=deny)',
                  )
                : t(
                    'ai_assistant.mcpPolicies.ceiling.explicitTitle',
                    'Server ceiling active: maximum mode is {mode}',
                    { mode: modeLabel(t, data.envCeiling) },
                  )}
            </AlertTitle>
            <AlertDescription>
              {data.envCeilingSource === 'env_deny_implicit'
                ? t(
                    'ai_assistant.mcpPolicies.ceiling.implicitDenyBody',
                    'For upgrade safety, OM_MCP_MUTATION_MODE=deny locks all mutation tools to Deny. Set OM_MCP_MAX_MUTATION_MODE=approval or OM_MCP_MAX_MUTATION_MODE=direct (or change OM_MCP_MUTATION_MODE) on the server to permit per-tool overrides.',
                  )
                : t(
                    'ai_assistant.mcpPolicies.ceiling.explicitBody',
                    'Per-tool overrides cannot exceed {mode} while OM_MCP_MAX_MUTATION_MODE is set.',
                    { mode: modeLabel(t, data.envCeiling) },
                  )}
              {cappedTools.length > 0 ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t(
                    'ai_assistant.mcpPolicies.ceiling.cappedList',
                    'Stored overrides currently capped by ceiling: {tools}',
                    { tools: cappedTools.map((item) => item.name).join(', ') },
                  )}
                </p>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {!data.canManage ? (
          <Alert status="information" style="lighter" size="sm" data-mcp-policy-readonly-banner="">
            <AlertDescription>
              {data.scope.kind === 'tenant'
                ? t(
                    'ai_assistant.mcpPolicies.readOnly.tenantWideNotice',
                    'View-only mode. Editing tenant-wide defaults requires unrestricted ai_assistant.mcp_policies.manage permission.',
                  )
                : t(
                    'ai_assistant.mcpPolicies.readOnly.notice',
                    'View-only mode. Changing per-tool write modes requires the ai_assistant.mcp_policies.manage permission.',
                  )}
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      {/* Unified Toolbar */}
      <div className="space-y-3 rounded-lg border bg-card p-4" data-mcp-policy-toolbar="">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={t('ai_assistant.mcpPolicies.searchPlaceholder', 'Search tools by name, module, or description...')}
            className="w-full sm:max-w-sm"
            data-mcp-policy-search=""
          />
          <SegmentedControl
            value={segment}
            onValueChange={(value) => setSegment(value as SegmentValue)}
            aria-label={t('ai_assistant.mcpPolicies.segmentLabel', 'Tool type filter')}
            data-mcp-policy-segment=""
          >
            <SegmentedControlItem value="write">
              {t('ai_assistant.mcpPolicies.segments.write', 'Write ({count})', {
                count: writeMatches.length,
              })}
            </SegmentedControlItem>
            <SegmentedControlItem value="read-only">
              {t('ai_assistant.mcpPolicies.segments.readOnly', 'Read-only ({count})', {
                count: readOnlyMatches.length,
              })}
            </SegmentedControlItem>
            <SegmentedControlItem value="all">
              {t('ai_assistant.mcpPolicies.segments.all', 'All ({count})', {
                count: filteredBeforeSegment.length,
              })}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant={customOnly ? 'default' : 'outline'}
              onClick={() => setCustomOnly((prev) => !prev)}
              aria-pressed={customOnly}
              data-mcp-filter-chip="custom"
            >
              {t('ai_assistant.mcpPolicies.filters.customOnly', 'Custom only')}
            </Button>
            <Button
              size="sm"
              variant={destructiveOnly ? 'default' : 'outline'}
              onClick={() => setDestructiveOnly((prev) => !prev)}
              aria-pressed={destructiveOnly}
              data-mcp-filter-chip="destructive"
            >
              {t('ai_assistant.mcpPolicies.filters.destructive', 'Destructive')}
            </Button>
            <Button
              size="sm"
              variant={externalOnly ? 'default' : 'outline'}
              onClick={() => setExternalOnly((prev) => !prev)}
              aria-pressed={externalOnly}
              data-mcp-filter-chip="external"
            >
              {t('ai_assistant.mcpPolicies.filters.externalRuntime', 'External runtime')}
            </Button>
            {hasActiveFilters ? (
              <Button size="sm" variant="ghost" onClick={clearAllFilters}>
                {t('ai_assistant.mcpPolicies.filters.clear', 'Clear filters')}
              </Button>
            ) : null}
          </div>
          <span className="text-xs text-muted-foreground">
            {t('ai_assistant.mcpPolicies.filters.overrideCount', '{count} custom overrides in scope', {
              count: storedOverrideCount,
            })}
          </span>
        </div>
      </div>

      {/* Module-Grouped Tool List */}
      {groupedTools.length === 0 ? (
        <EmptyState
          title={t('ai_assistant.mcpPolicies.empty.title', 'No matching MCP tools')}
          description={t(
            'ai_assistant.mcpPolicies.empty.description',
            'Try broadening your search or clearing active filters.',
          )}
          action={
            alternateSegmentForEmpty
              ? {
                  label: alternateSegmentForEmpty.label,
                  onClick: () => setSegment(alternateSegmentForEmpty.target),
                }
              : hasActiveFilters
                ? {
                    label: t('ai_assistant.mcpPolicies.filters.clear', 'Clear filters'),
                    onClick: clearAllFilters,
                  }
                : undefined
          }
        />
      ) : (
        <div className="space-y-4">
          {groupedTools.map(([moduleName, moduleTools]) => {
            const hasWritableTools = moduleTools.some((item) => item.isMutation)
            return (
              <section
                key={moduleName}
                className="rounded-lg border bg-card"
                data-mcp-policy-module={moduleName}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
                  <div className="flex items-center gap-2">
                    <Wrench className="size-4 text-muted-foreground" aria-hidden="true" />
                    <h2 className="text-sm font-semibold text-foreground">{moduleName}</h2>
                    <Badge variant="outline">{moduleTools.length}</Badge>
                  </div>
                  {data.canManage && hasWritableTools ? (
                    <Select
                      value=""
                      disabled={isMutating}
                      onValueChange={(action) => handleBulkModuleAction(moduleTools, action)}
                    >
                      <SelectTrigger
                        disabled={isMutating}
                        className="h-8 w-52 text-xs"
                        aria-label={t(
                          'ai_assistant.mcpPolicies.bulk.ariaLabel',
                          'Bulk action for {module}',
                          { module: moduleName },
                        )}
                        data-mcp-policy-bulk={moduleName}
                      >
                        <SelectValue
                          placeholder={t('ai_assistant.mcpPolicies.bulk.placeholder', 'Module bulk action...')}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="deny">
                          {t('ai_assistant.mcpPolicies.bulk.allDeny', 'All → Deny')}
                        </SelectItem>
                        <SelectItem value="approval">
                          {t('ai_assistant.mcpPolicies.bulk.allApproval', 'All → Approval')}
                        </SelectItem>
                        <SelectItem value="safe-direct">
                          {t(
                            'ai_assistant.mcpPolicies.bulk.safeDirect',
                            'Safe (non-destructive) → Direct',
                          )}
                        </SelectItem>
                        <SelectItem value="reset">
                          {t('ai_assistant.mcpPolicies.bulk.reset', 'Reset to default')}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  ) : null}
                </div>

                <ul className="divide-y">
                  {moduleTools.map((tool) => {
                    const draftStored = getDraftStoredOverride(tool, draftOverrides)
                    const isDirty = Object.prototype.hasOwnProperty.call(draftOverrides, tool.name)
                    const effectiveDraftMode = computeDraftEffectiveMode(
                      tool,
                      isDirty ? draftOverrides[tool.name] : undefined,
                      data.scope.kind,
                      data.envDefault,
                      data.envCeiling,
                      data.envCeilingInvalid,
                    )

                    const sourceBadge = (() => {
                      if (!tool.isMutation) return null
                      if (draftStored !== null) {
                        return (
                          <Badge variant="secondary" data-mcp-policy-source="custom">
                            {t('ai_assistant.mcpPolicies.source.custom', 'Custom')}
                          </Badge>
                        )
                      }
                      if (data.scope.kind === 'organization' && tool.inheritedTenantOverride) {
                        return (
                          <Badge variant="outline" data-mcp-policy-source="tenant">
                            {t('ai_assistant.mcpPolicies.source.tenantOverride', 'Tenant override')}
                          </Badge>
                        )
                      }
                      return (
                        <Badge variant="outline" data-mcp-policy-source="default">
                          {t('ai_assistant.mcpPolicies.source.default', 'Default')}
                        </Badge>
                      )
                    })()

                    return (
                      <li
                        key={tool.name}
                        className="flex flex-col gap-3 px-4 py-3 lg:flex-row lg:items-center lg:justify-between"
                        data-mcp-policy-tool={tool.name}
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              variant="link"
                              size="sm"
                              onClick={() => setSelectedToolName(tool.name)}
                              className="h-auto p-0 font-mono text-sm font-medium text-foreground"
                              data-mcp-policy-tool-detail-trigger={tool.name}
                            >
                              {tool.name}
                            </Button>
                            {tool.isDestructive ? (
                              <StatusBadge variant="error" dot>
                                {t('ai_assistant.mcpPolicies.badges.destructive', 'Destructive')}
                              </StatusBadge>
                            ) : null}
                            {tool.externalWriteEligible ? (
                              <Badge variant="outline">
                                {t('ai_assistant.mcpPolicies.badges.externalRuntime', 'External runtime')}
                              </Badge>
                            ) : null}
                            {tool.approvalRefused ? (
                              <StatusBadge variant="warning">
                                {t(
                                  'ai_assistant.mcpPolicies.badges.approvalUnavailable',
                                  'Approval unavailable',
                                )}
                              </StatusBadge>
                            ) : null}
                            {tool.cappedByCeiling ? (
                              <StatusBadge variant="info">
                                {t('ai_assistant.mcpPolicies.badges.capped', 'Capped by ceiling')}
                              </StatusBadge>
                            ) : null}
                            {!tool.exposed && tool.hiddenReason && tool.hiddenReason !== 'mutation_mode' ? (
                              <StatusBadge variant="neutral" dot>
                                {hiddenReasonLabel(t, tool.hiddenReason)}
                              </StatusBadge>
                            ) : null}
                          </div>
                          {tool.description ? (
                            <p className="text-xs text-muted-foreground line-clamp-2">{tool.description}</p>
                          ) : null}
                        </div>

                        {tool.isMutation ? (
                          <div className="flex flex-wrap items-center gap-2">
                            {sourceBadge}
                            {data.canManage && draftStored !== null ? (
                              <IconButton
                                variant="ghost"
                                size="sm"
                                disabled={isMutating}
                                aria-label={t(
                                  'ai_assistant.mcpPolicies.resetToolAria',
                                  'Reset {tool} to default',
                                  { tool: tool.name },
                                )}
                                onClick={() => applyDraftChange(tool, null)}
                                data-mcp-policy-reset-tool={tool.name}
                              >
                                <RotateCcw className="size-4" aria-hidden="true" />
                              </IconButton>
                            ) : null}
                            <SegmentedControl
                              size="sm"
                              value={effectiveDraftMode ?? 'deny'}
                              disabled={!data.canManage || isMutating}
                              onValueChange={(value) =>
                                handleModeSelection(tool, value as McpMutationMode)
                              }
                              aria-label={t(
                                'ai_assistant.mcpPolicies.toolModeAria',
                                'Write mode for {tool}',
                                { tool: tool.name },
                              )}
                              data-mcp-policy-mode-control={tool.name}
                            >
                              <SegmentedControlItem
                                value="deny"
                                disabled={!data.canManage || isMutating || !tool.allowedMutationModes.includes('deny')}
                              >
                                {modeLabel(t, 'deny')}
                              </SegmentedControlItem>
                              <SegmentedControlItem
                                value="approval"
                                disabled={
                                  !data.canManage ||
                                  isMutating ||
                                  tool.approvalRefused ||
                                  !tool.allowedMutationModes.includes('approval')
                                }
                              >
                                {modeLabel(t, 'approval')}
                              </SegmentedControlItem>
                              <SegmentedControlItem
                                value="direct"
                                disabled={!data.canManage || isMutating || !tool.allowedMutationModes.includes('direct')}
                              >
                                {modeLabel(t, 'direct')}
                              </SegmentedControlItem>
                            </SegmentedControl>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="outline">
                              {tool.agentRef
                                ? t('ai_assistant.mcp.exposure.agentTool', 'Agent')
                                : t('ai_assistant.mcpPolicies.badges.readOnly', 'Read-only')}
                            </Badge>
                            {tool.exposed ? (
                              <StatusBadge variant="success" dot>
                                {t('ai_assistant.mcp.exposure.exposed', 'Exposed')}
                              </StatusBadge>
                            ) : (
                              <StatusBadge variant="neutral" dot>
                                {hiddenReasonLabel(t, tool.hiddenReason)}
                              </StatusBadge>
                            )}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </section>
            )
          })}
        </div>
      )}

      {/* Sticky Save Bar */}
      {data.canManage && dirtyChanges.length > 0 ? (
        <div
          className="sticky bottom-4 z-sticky flex flex-col gap-3 rounded-lg border bg-card p-4 shadow-lg sm:flex-row sm:items-center sm:justify-between"
          data-mcp-policy-save-bar=""
        >
          <div className="min-w-0 space-y-2">
            <p className="text-sm font-medium text-foreground">
              {t('ai_assistant.mcpPolicies.saveBar.count', '{count} unsaved change(s)', {
                count: dirtyChanges.length,
              })}
            </p>
            <div className="flex flex-wrap gap-2">
              {dirtyChanges.slice(0, 5).map((change) => (
                <Badge key={change.tool.name} variant="outline" className="font-mono text-xs">
                  {change.tool.name}:{' '}
                  {change.fromMode ? modeLabel(t, change.fromMode) : '—'} →{' '}
                  {change.toMode ? modeLabel(t, change.toMode) : '—'}
                </Badge>
              ))}
              {dirtyChanges.length > 5 ? (
                <Badge variant="secondary">
                  {t('ai_assistant.mcpPolicies.saveBar.more', '+{count} more', {
                    count: dirtyChanges.length - 5,
                  })}
                </Badge>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={isMutating}
              onClick={() => {
                setDraftOverrides({})
                setConfirmedDestructiveTools({})
              }}
              data-mcp-policy-discard=""
            >
              {t('ai_assistant.mcpPolicies.saveBar.discard', 'Discard')}
            </Button>
            <Button
              size="sm"
              disabled={isMutating}
              onClick={() => void handleSave()}
              data-mcp-policy-save=""
            >
              {saving
                ? t('ai_assistant.mcpPolicies.saveBar.saving', 'Saving...')
                : t('ai_assistant.mcpPolicies.saveBar.save', 'Save changes')}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Proportional Risk Confirmation Dialog */}
      <Dialog
        open={pendingRiskTool !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingRiskTool(null)
            setRiskAckChecked(false)
          }
        }}
      >
        <DialogContent data-mcp-policy-risk-dialog="">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="size-5 text-status-error-icon" aria-hidden="true" />
              {t(
                'ai_assistant.mcpPolicies.riskDialog.title',
                'Allow direct execution for a high-risk tool?',
              )}
            </DialogTitle>
            <DialogDescription>
              {pendingRiskTool
                ? t(
                    'ai_assistant.mcpPolicies.riskDialog.description',
                    'Switching {tool} to Direct in "{scope}" lets authorized MCP clients execute it immediately without human approval.',
                    { tool: pendingRiskTool.name, scope: scopeLabel },
                  )
                : null}
            </DialogDescription>
          </DialogHeader>

          <CheckboxField
            checked={riskAckChecked}
            onCheckedChange={(checked) => setRiskAckChecked(checked === true)}
            label={t(
              'ai_assistant.mcpPolicies.riskDialog.ackLabel',
              'I understand this tool can perform destructive or irreversible actions without human approval.',
            )}
            data-mcp-policy-risk-checkbox=""
          />

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setPendingRiskTool(null)
                setRiskAckChecked(false)
              }}
            >
              {t('ai_assistant.mcpPolicies.riskDialog.cancel', 'Cancel')}
            </Button>
            <Button
              variant="destructive-solid"
              disabled={!riskAckChecked || isMutating}
              onClick={confirmRiskModal}
              data-mcp-policy-risk-confirm=""
            >
              {t('ai_assistant.mcpPolicies.riskDialog.confirm', 'Allow Direct')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Tool Detail Drawer */}
      <Sheet
        open={selectedTool !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedToolName(null)
        }}
      >
        <SheetContent side="right" data-mcp-policy-detail-sheet="">
          {selectedTool ? (
            <>
              <SheetHeader>
                <SheetTitle className="font-mono text-sm">{selectedTool.name}</SheetTitle>
                <SheetDescription className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
                  {selectedTool.description}
                </SheetDescription>
              </SheetHeader>
              <div className="space-y-4 overflow-y-auto px-4 pb-6 text-sm">
                <dl className="space-y-2 rounded-md bg-muted/30 p-3 text-xs">
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('ai_assistant.mcpPolicies.detail.module', 'Module')}
                    </dt>
                    <dd className="font-medium">{selectedTool.module}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('ai_assistant.mcpPolicies.detail.kind', 'Type')}
                    </dt>
                    <dd className="font-medium">
                      {selectedTool.isMutation
                        ? t('ai_assistant.mcp.exposure.mutationTool', 'Mutation')
                        : selectedTool.agentRef
                          ? t('ai_assistant.mcp.exposure.agentTool', 'Agent')
                          : t('ai_assistant.mcpPolicies.badges.readOnly', 'Read-only')}
                    </dd>
                  </div>
                  {selectedTool.isMutation && selectedTool.effectiveMutationMode ? (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">
                        {t('ai_assistant.mcpPolicies.detail.effectiveMode', 'Effective mode')}
                      </dt>
                      <dd className="font-medium">
                        {modeLabel(t, selectedTool.effectiveMutationMode)}
                      </dd>
                    </div>
                  ) : null}
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('ai_assistant.mcpPolicies.detail.destructive', 'Destructive')}
                    </dt>
                    <dd className="font-medium">
                      {selectedTool.isDestructive
                        ? t('ai_assistant.mcpPolicies.detail.yes', 'Yes (high risk)')
                        : t('ai_assistant.mcpPolicies.detail.no', 'No (non-destructive)')}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('ai_assistant.mcpPolicies.detail.externalRuntime', 'External runtime writes')}
                    </dt>
                    <dd className="font-medium">
                      {selectedTool.externalWriteEligible
                        ? t('ai_assistant.mcpPolicies.detail.externalEligible', 'Eligible when Direct')
                        : t('ai_assistant.mcpPolicies.detail.externalNotEligible', 'Not eligible')}
                    </dd>
                  </div>
                </dl>

                <div className="space-y-2">
                  <h3 className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <Shield className="size-4 text-muted-foreground" aria-hidden="true" />
                    {t('ai_assistant.mcpPolicies.detail.requiredFeatures', 'Required ACL features')}
                  </h3>
                  {selectedTool.requiredFeatures.length > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      {selectedTool.requiredFeatures.map((feature) => (
                        <Badge key={feature} variant="outline" className="font-mono text-xs">
                          {feature}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {t('ai_assistant.mcpPolicies.detail.noFeatures', 'No additional ACL features required.')}
                    </p>
                  )}
                </div>
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>

      {ConfirmDialogElement}
    </div>
  )
}

export default McpToolsPolicyPageClient
