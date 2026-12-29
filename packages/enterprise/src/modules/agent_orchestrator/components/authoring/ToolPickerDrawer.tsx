"use client"

import * as React from 'react'
import { Search } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Input } from '@open-mercato/ui/primitives/input'
import { Kbd, KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@open-mercato/ui/primitives/sheet'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { CatalogToolItem } from './types'

const MAX_TOOLS = 50
const ALL_MODULES = '__all__'

type ToolPickerDrawerProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  catalogTools: readonly CatalogToolItem[]
  selectedTools: readonly string[]
  inheritedTools: ReadonlySet<string>
  onApply: (nextTools: string[]) => void
}

export function ToolPickerDrawer({
  open,
  onOpenChange,
  catalogTools,
  selectedTools,
  inheritedTools,
  onApply,
}: ToolPickerDrawerProps) {
  const t = useT()
  const [draft, setDraft] = React.useState<Set<string>>(() => new Set(selectedTools))
  const [search, setSearch] = React.useState('')
  const [moduleFilter, setModuleFilter] = React.useState(ALL_MODULES)

  React.useEffect(() => {
    if (open) {
      setDraft(new Set(selectedTools))
      setSearch('')
      setModuleFilter(ALL_MODULES)
    }
  }, [open, selectedTools])

  const modules = React.useMemo(
    () => Array.from(new Set(catalogTools.map((tool) => tool.moduleId))).sort((a, b) => a.localeCompare(b)),
    [catalogTools],
  )

  const filtered = React.useMemo(() => {
    const q = search.trim().toLowerCase()
    return catalogTools.filter((tool) => {
      if (moduleFilter !== ALL_MODULES && tool.moduleId !== moduleFilter) return false
      if (!q) return true
      return (
        tool.id.toLowerCase().includes(q) ||
        tool.label.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q)
      )
    })
  }, [catalogTools, moduleFilter, search])

  const toggleTool = (id: string) => {
    setDraft((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else if (next.size < MAX_TOOLS) {
        next.add(id)
      }
      return next
    })
  }

  const handleClose = React.useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])

  const handleApply = React.useCallback(() => {
    onApply(Array.from(draft).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    onOpenChange(false)
  }, [draft, onApply, onOpenChange])

  const handleKeyDown = useDialogKeyHandler({
    onConfirm: handleApply,
    onCancel: handleClose,
  })

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex h-full w-full flex-col sm:max-w-lg"
        onKeyDown={handleKeyDown}
        data-testid="tool-picker-drawer"
      >
        <SheetHeader>
          <SheetTitle>{t('agent_orchestrator.authoring.tools.drawerTitle', 'Select read-only tools')}</SheetTitle>
          <SheetDescription>
            {t(
              'agent_orchestrator.authoring.tools.drawerDescription',
              'Only read-only tools permitted by your permissions are listed ({count} / {max} selected).',
              { count: draft.size, max: MAX_TOOLS },
            )}
          </SheetDescription>
        </SheetHeader>

        <div className="grid gap-2 sm:grid-cols-[1fr_150px]">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8"
              placeholder={t('agent_orchestrator.authoring.tools.searchPlaceholder', 'Search tools…')}
              aria-label={t('agent_orchestrator.authoring.tools.searchPlaceholder', 'Search tools…')}
            />
          </div>
          <Select value={moduleFilter} onValueChange={setModuleFilter}>
            <SelectTrigger
              aria-label={t('agent_orchestrator.authoring.tools.moduleFilter', 'Filter by module')}
              data-testid="tool-picker-module-filter"
            >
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

        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          {filtered.length === 0 ? (
            <EmptyState
              title={t('agent_orchestrator.authoring.tools.emptyTitle', 'No read-only tools match')}
              description={t(
                'agent_orchestrator.authoring.tools.emptyDescription',
                'You can still save and run this agent using input data alone.',
              )}
            />
          ) : (
            <ul className="space-y-2">
              {filtered.map((tool) => {
                const checked = draft.has(tool.id)
                const inherited = inheritedTools.has(tool.id)
                return (
                  <li key={tool.id}>
                    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3 hover:bg-accent/30">
                      <Checkbox
                        checked={checked}
                        disabled={!checked && draft.size >= MAX_TOOLS}
                        onCheckedChange={() => toggleTool(tool.id)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-medium text-foreground">{tool.id}</span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                            {tool.moduleId}
                          </span>
                          {inherited ? (
                            <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                              {t('agent_orchestrator.authoring.tools.inheritedFromSkill', 'Via skill')}
                            </span>
                          ) : null}
                        </div>
                        {tool.description ? (
                          <p className="mt-1 text-xs text-muted-foreground">{tool.description}</p>
                        ) : null}
                      </div>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <SheetFooter className="flex-row items-center justify-between gap-2 border-t border-border pt-3">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            <span>{t('agent_orchestrator.authoring.actions.cancel', 'Cancel')}</span>
            <Kbd className="ml-2">Esc</Kbd>
          </Button>
          <Button type="button" onClick={handleApply} data-testid="tool-picker-apply">
            <span>{t('agent_orchestrator.authoring.tools.apply', 'Apply selection')}</span>
            <KbdShortcut keys={['⌘', '↵']} className="ml-2" />
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
