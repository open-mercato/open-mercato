"use client"

import * as React from 'react'
import { Wrench, X } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AgentDefinitionFormState, CatalogToolItem } from '../types'

const MAX_TOOLS = 50
const ALL_MODULES = '__all__'

type ToolsInspectorProps = {
  form: AgentDefinitionFormState
  catalogTools: CatalogToolItem[]
  inheritedTools: ReadonlySet<string>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
  onOpenToolDrawer: () => void
}

export function ToolsInspector({
  form,
  catalogTools,
  inheritedTools,
  disabled,
  onChange,
  onOpenToolDrawer,
}: ToolsInspectorProps) {
  const t = useT()
  const [query, setQuery] = React.useState('')
  const [moduleFilter, setModuleFilter] = React.useState<string>(ALL_MODULES)

  const modules = React.useMemo(
    () => Array.from(new Set(catalogTools.map((tool) => tool.moduleId))).sort(),
    [catalogTools],
  )

  const viaList = React.useMemo(
    () => Array.from(inheritedTools).filter((id) => !form.tools.includes(id)),
    [inheritedTools, form.tools],
  )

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
    if (inheritedTools.has(toolId)) return
    const exists = form.tools.includes(toolId)
    if (exists) {
      onChange('tools', form.tools.filter((id) => id !== toolId))
      return
    }
    if (form.tools.length + viaList.length >= MAX_TOOLS) return
    onChange('tools', [...form.tools, toolId])
  }

  return (
    <div className="space-y-3.5" data-testid="inspector-tools">
      <div className="space-y-2 rounded-lg border border-border bg-muted/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {t('agent_orchestrator.authoring.tools.selectedSummary', '{manual} selected + {viaSkill} from skills, {max} at most', {
              manual: form.tools.length,
              viaSkill: viaList.length,
              max: MAX_TOOLS,
            })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={onOpenToolDrawer}
            data-testid="browse-tools-button"
          >
            <Wrench className="mr-1.5 size-3.5" />
            {t('agent_orchestrator.authoring.tools.browse', 'Browse & select tools')}
          </Button>
        </div>

        {form.tools.length > 0 || viaList.length > 0 ? (
          <div className="flex flex-wrap gap-1.5" data-testid="selected-tools-list">
            {form.tools.map((toolId) => (
              <Tag key={toolId} variant="neutral" className="gap-1 font-mono text-xs">
                <span>{toolId}</span>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => toggleTool(toolId)}
                  aria-label={t('agent_orchestrator.authoring.tools.remove', 'Remove tool {tool}', { tool: toolId })}
                >
                  <X className="size-3" />
                </button>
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
            <SelectTrigger>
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

      <div className="max-h-80 divide-y divide-border overflow-y-auto pr-1">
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
                  disabled={disabled || isVia || (!checked && form.tools.length + viaList.length >= MAX_TOOLS)}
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
