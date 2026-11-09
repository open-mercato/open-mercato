"use client"

import * as React from 'react'
import { Pencil, Plus, Redo2, RotateCcw, Share2, Sparkles, Star, Trash2, Undo2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { Button } from '@open-mercato/ui/primitives/button'
import { FancyButton } from '@open-mercato/ui/primitives/fancy-button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'

export type DashboardToolbarMode = 'view' | 'edit' | 'brief'

export type DashboardToolbarProps = {
  mode: DashboardToolbarMode
  /** Whether the open view (or the brief) is the one that opens by default. */
  isDefault: boolean
  onSetDefault?: () => void
  onAddWidget?: () => void
  onComposeView?: () => void
  onStartEditing?: () => void
  onShare?: () => void
  onResetLayout?: () => void
  onDeleteView?: () => void
  dirty?: boolean
  canUndo?: boolean
  canRedo?: boolean
  onUndo?: () => void
  onRedo?: () => void
  onCancelEditing?: () => void
  onSaveDraft?: () => void
}

const TOOL_CLASS = 'h-10 gap-2 rounded-xl px-3 text-sm font-normal'
const ICON_TOOL_CLASS = 'size-10 rounded-xl text-muted-foreground hover:text-foreground'

function Divider() {
  return <span className="mx-1 h-6 w-px shrink-0 bg-border" aria-hidden="true" />
}

function IconTool({ label, onClick, disabled, active, destructive, children }: { label: string; onClick?: () => void; disabled?: boolean; active?: boolean; destructive?: boolean; children: React.ReactNode }) {
  return (
    <SimpleTooltip content={label}>
      <IconButton
        type="button"
        variant="ghost"
        size="lg"
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={onClick}
        className={cn(ICON_TOOL_CLASS, active && 'text-foreground', destructive && 'hover:bg-status-error-bg hover:text-status-error-icon')}
      >
        {children}
      </IconButton>
    </SimpleTooltip>
  )
}

/**
 * Floating, context-aware tool dock for the dashboard: what you can do with the open view in view mode,
 * the editing tools while a draft is open, and only the default-view toggle on the brief. Primary tools
 * carry a label; secondary ones are icons with a tooltip.
 */
export function DashboardToolbar(props: DashboardToolbarProps) {
  const t = useT()
  const { mode, isDefault } = props

  const defaultTool = props.onSetDefault || isDefault ? (
    <IconTool
      label={isDefault ? t('dashboard.v2.views.isDefault') : t('dashboard.v2.views.setDefault')}
      onClick={isDefault ? undefined : props.onSetDefault}
      disabled={isDefault}
      active={isDefault}
    >
      <Star className={cn('size-4', isDefault && 'fill-current')} />
    </IconTool>
  ) : null

  const addTool = props.onAddWidget ? (
    <Button type="button" variant="ghost" className={TOOL_CLASS} onClick={props.onAddWidget}>
      <Plus className="size-4" aria-hidden="true" />
      {t('dashboard.v2.addWidget')}
    </Button>
  ) : null

  const composeTool = props.onComposeView ? (
    <FancyButton intent="ai" size="sm" className="h-10 px-4" onClick={props.onComposeView}>
      <Sparkles className="size-4" aria-hidden="true" />
      {t('dashboard.v2.compose.cta')}
    </FancyButton>
  ) : null

  let content: React.ReactNode = null
  if (mode === 'edit') {
    content = (
      <>
        <IconTool label={t('dashboard.v2.edit.undo')} onClick={props.onUndo} disabled={!props.canUndo}><Undo2 className="size-4" /></IconTool>
        <IconTool label={t('dashboard.v2.edit.redo')} onClick={props.onRedo} disabled={!props.canRedo}><Redo2 className="size-4" /></IconTool>
        <Divider />
        {addTool}
        {composeTool}
        {props.onResetLayout ? <IconTool label={t('dashboard.v2.resetLayout')} onClick={props.onResetLayout}><RotateCcw className="size-4" /></IconTool> : null}
        <Divider />
        <Button type="button" variant="ghost" className={TOOL_CLASS} onClick={props.onCancelEditing}>{t('dashboard.v2.edit.cancel')}</Button>
        <Button type="button" className="h-10 rounded-xl px-4" onClick={props.onSaveDraft} disabled={!props.dirty}>{t('dashboard.v2.edit.save')}</Button>
      </>
    )
  } else if (mode === 'view') {
    const viewTools = defaultTool || props.onShare || props.onResetLayout || props.onDeleteView
    content = (
      <>
        {addTool}
        {composeTool}
        {props.onStartEditing ? (
          <Button type="button" variant="ghost" className={TOOL_CLASS} onClick={props.onStartEditing}>
            <Pencil className="size-4" aria-hidden="true" />
            {t('dashboard.v2.toolbar.editLayout')}
          </Button>
        ) : null}
        {viewTools && (addTool || composeTool || props.onStartEditing) ? <Divider /> : null}
        {defaultTool}
        {props.onShare ? <IconTool label={t('dashboard.v2.share.button')} onClick={props.onShare}><Share2 className="size-4" /></IconTool> : null}
        {props.onResetLayout ? <IconTool label={t('dashboard.v2.resetLayout')} onClick={props.onResetLayout}><RotateCcw className="size-4" /></IconTool> : null}
        {props.onDeleteView ? <IconTool label={t('dashboard.v2.presets.delete')} onClick={props.onDeleteView} destructive><Trash2 className="size-4" /></IconTool> : null}
      </>
    )
  } else if (mode === 'brief' && props.onSetDefault && !isDefault) {
    content = (
      <Button type="button" variant="ghost" className={TOOL_CLASS} onClick={props.onSetDefault}>
        <Star className="size-4" aria-hidden="true" />
        {t('dashboard.v2.views.setDefault')}
      </Button>
    )
  }

  if (!content) return null
  return (
    <div className="pointer-events-none sticky bottom-6 z-30 flex justify-center" data-slot="dashboard-toolbar">
      <div
        role="toolbar"
        aria-label={t('dashboard.v2.toolbar.label')}
        className="pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto rounded-2xl border border-border bg-card/95 p-1.5 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-card/85"
      >
        {content}
      </div>
    </div>
  )
}

export default DashboardToolbar
