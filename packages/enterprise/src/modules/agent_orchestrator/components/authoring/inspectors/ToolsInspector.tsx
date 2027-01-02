"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { combinesPrivateDataWithWeb } from '../../../lib/runtime/toolDataFlow'
import { MAX_AUTHORING_TOOLS } from '../slotCounts'
import type { AgentDefinitionFormState, CatalogToolItem } from '../types'

const ALL_MODULES = '__all__'

type ToolsInspectorProps = {
  form: AgentDefinitionFormState
  catalogTools: CatalogToolItem[]
  inheritedTools: ReadonlySet<string>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
}

export function ToolsInspector({
  form,
  catalogTools,
  inheritedTools,
  disabled,
  onChange,
}: ToolsInspectorProps) {
  const t = useT()
  const [query, setQuery] = React.useState('')
  const [moduleFilter, setModuleFilter] = React.useState<string>(ALL_MODULES)

  const modules = React.useMemo(
    () => Array.from(new Set(catalogTools.map((tool) => tool.moduleId))).sort((a, b) => a.localeCompare(b)),
    [catalogTools],
  )

  const viaList = React.useMemo(
    () => Array.from(inheritedTools).filter((id) => !form.tools.includes(id)),
    [inheritedTools, form.tools],
  )

  const readsPrivateDataAndWeb = combinesPrivateDataWithWeb([...form.tools, ...inheritedTools])

  const filteredTools = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return catalogTools.filter((tool) => {
      if (moduleFilter !== ALL_MODULES && tool.moduleId !== moduleFilter) return false
      if (!q) return true
      return (
        tool.id.toLowerCase().includes(q) ||
        tool.label.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q)
      )
    })
  }, [catalogTools, query, moduleFilter])

  const toggleTool = (toolId: string) => {
    const exists = form.tools.includes(toolId)
    if (exists) {
      onChange('tools', form.tools.filter((id) => id !== toolId))
      return
    }
    if (inheritedTools.has(toolId)) return
    if (form.tools.length + viaList.length >= MAX_AUTHORING_TOOLS) return
    onChange('tools', [...form.tools, toolId])
  }

  return (
    <div className="space-y-3.5" data-testid="inspector-tools">
      <div className="space-y-2 rounded-lg border border-border bg-muted/50 p-3">
        <div className="text-xs text-muted-foreground">
          {t('agent_orchestrator.authoring.tools.selectedSummary', '{manual} selected + {viaSkill} from skills, {max} at most', {
            manual: form.tools.length,
            viaSkill: viaList.length,
            max: MAX_AUTHORING_TOOLS,
          })}
        </div>

        {form.tools.length > 0 || viaList.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" data-testid="selected-tools-list">
            {form.tools.map((toolId) => (
              <Tag key={toolId} variant="neutral" className="gap-1 font-mono text-xs">
                <span>{toolId}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-5"
                  type="button"
                  disabled={disabled}
                  onClick={() => toggleTool(toolId)}
                  aria-label={t('agent_orchestrator.authoring.tools.remove', 'Remove tool {tool}', { tool: toolId })}
                >
                  <X className="size-3" />
                </Button>
              </Tag>
            ))}
            {viaList.map((toolId) => (
              <Tag key={`skill:${toolId}`} variant="info" className="font-mono text-xs">
                {toolId} ({t('agent_orchestrator.authoring.tools.viaSkill', 'skill')})
              </Tag>
            ))}
          </div>
        ) : null}
      </div>

      {readsPrivateDataAndWeb ? (
        <Alert status="warning" style="lighter" size="sm" data-testid="tools-private-data-web-warning">
          <AlertTitle>
            {t(
              'agent_orchestrator.authoring.tools.webWithPrivateDataTitle',
              'This agent can read workspace data and reach the web',
            )}
          </AlertTitle>
          <AlertDescription>
            {t(
              'agent_orchestrator.authoring.tools.webWithPrivateDataHint',
              'Once a run has read workspace data, web search is refused and only links from its earlier searches or hosts on the allowed domains list can be opened. Tell the agent to research the web first, or split the work into two agents.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="agent-tool-search" className="text-xs">
            {t('agent_orchestrator.authoring.tools.findLabel', 'Find a tool')}
          </Label>
          <Input
            id="agent-tool-search"
            type="search"
            value={query}
            disabled={disabled}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('agent_orchestrator.authoring.tools.searchPlaceholder', 'e.g. deal, price')}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">{t('agent_orchestrator.authoring.tools.moduleLabel', 'Module')}</Label>
          <Select value={moduleFilter} disabled={disabled} onValueChange={setModuleFilter}>
            <SelectTrigger data-testid="tools-module-filter">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_MODULES}>
                {t('agent_orchestrator.authoring.tools.allModules', 'All modules')}
              </SelectItem>
              {modules.map((mod) => (
                <SelectItem key={mod} value={mod}>
                  {mod}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="max-h-96 divide-y divide-border overflow-y-auto pr-1" data-testid="tools-catalog-list">
        {filteredTools.length === 0 ? (
          <p className="py-4 text-xs text-muted-foreground">
            {t(
              'agent_orchestrator.authoring.tools.noMatches',
              'No read-only tool matches. If the capability is missing here, a developer has to add it to the catalog.',
            )}
          </p>
        ) : (
          filteredTools.map((tool) => {
            const isVia = inheritedTools.has(tool.id)
            const checked = form.tools.includes(tool.id) || isVia
            return (
              <label
                key={tool.id}
                className="flex cursor-pointer items-start gap-2.5 py-2.5 text-left"
              >
                <Checkbox
                  checked={checked}
                  disabled={disabled || isVia || (!checked && form.tools.length + viaList.length >= MAX_AUTHORING_TOOLS)}
                  onCheckedChange={() => toggleTool(tool.id)}
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="block break-all font-mono text-xs font-medium text-foreground">
                    {tool.id}
                  </span>
                  {tool.description ? (
                    <span className="block text-xs text-muted-foreground">{tool.description}</span>
                  ) : null}
                  {tool.requiredFeatures.length > 0 ? (
                    <span className="block text-xs text-muted-foreground">
                      {t('agent_orchestrator.authoring.tools.needsFeatures', 'Needs {features}', {
                        features: tool.requiredFeatures.join(', '),
                      })}
                    </span>
                  ) : null}
                </span>
                {typeof tool.estimatedTokens === 'number' ? (
                  <span className="shrink-0 whitespace-nowrap font-mono text-xs text-muted-foreground">
                    {t('agent_orchestrator.authoring.tokensShort', '{count} tok', { count: tool.estimatedTokens })}
                  </span>
                ) : null}
              </label>
            )
          })
        )}
      </div>
    </div>
  )
}
