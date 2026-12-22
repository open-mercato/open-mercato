"use client"

import * as React from 'react'
import { Pencil, Plus, Redo2, RotateCcw, Share2, Sparkles, Star, Trash2, Undo2, X } from 'lucide-react'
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
  /** Stops the open view from opening by default; the brief takes over. */
  onUnsetDefault?: () => void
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
  /** A draft save is in flight; the save button waits for it. */
  saving?: boolean
}

const TOOL_CLASS = 'h-10 shrink-0 gap-2 rounded-xl px-3 text-sm font-normal'
/** On a phone the dock keeps every tool in one row by dropping the labels; the name stays on the button for assistive tech. */
const TOOL_LABEL_CLASS = 'hidden sm:inline'
// A disabled tool stays a quiet icon; the default filled disabled look read as a broken button.
const ICON_TOOL_CLASS = 'size-10 shrink-0 rounded-xl text-muted-foreground hover:text-foreground disabled:bg-transparent disabled:opacity-40'

function Divider() {
  return <span className="mx-1 h-6 w-px shrink-0 bg-border" aria-hidden="true" />
}

function IconTool({ label, onClick, disabled, active, destructive, className, children }: { label: string; onClick?: () => void; disabled?: boolean; active?: boolean; destructive?: boolean; className?: string; children: React.ReactNode }) {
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
        className={cn(ICON_TOOL_CLASS, active && 'text-foreground', destructive && 'hover:bg-status-error-bg hover:text-status-error-icon', className)}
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

  const defaultAction = isDefault ? props.onUnsetDefault : props.onSetDefault
  const defaultTool = defaultAction ? (
    <IconTool
      label={isDefault ? t('dashboard.v2.views.unsetDefault') : t('dashboard.v2.views.setDefault')}
      onClick={defaultAction}
      active={isDefault}
    >
      <Star className={cn('size-4', isDefault && 'fill-current')} />
    </IconTool>
  ) : null

  const addTool = props.onAddWidget ? (
    <Button type="button" variant="ghost" className={TOOL_CLASS} onClick={props.onAddWidget} aria-label={t('dashboard.v2.addWidget')} title={t('dashboard.v2.addWidget')}>
      <Plus className="size-4" aria-hidden="true" />
      <span className={TOOL_LABEL_CLASS}>{t('dashboard.v2.addWidget')}</span>
    </Button>
  ) : null

  const composeTool = props.onComposeView ? (
    <FancyButton intent="ai" size="sm" className="h-10 shrink-0 px-3 sm:px-4" onClick={props.onComposeView} aria-label={t('dashboard.v2.compose.cta')} title={t('dashboard.v2.compose.cta')}>
      <Sparkles className="size-4" aria-hidden="true" />
      <span className={TOOL_LABEL_CLASS}>{t('dashboard.v2.compose.cta')}</span>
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
        {props.onResetLayout ? <IconTool label={t('dashboard.v2.resetLayout')} onClick={props.onResetLayout} className="hidden sm:inline-flex"><RotateCcw className="size-4" /></IconTool> : null}
        <Divider />
        <Button type="button" variant="ghost" className={TOOL_CLASS} onClick={props.onCancelEditing} disabled={props.saving} aria-label={t('dashboard.v2.edit.cancel')} title={t('dashboard.v2.edit.cancel')}>
          <X className="size-4 sm:hidden" aria-hidden="true" />
          <span className={TOOL_LABEL_CLASS}>{t('dashboard.v2.edit.cancel')}</span>
        </Button>
        <Button type="button" className="h-10 shrink-0 rounded-xl px-4" onClick={props.onSaveDraft} disabled={!props.dirty || props.saving}>{t('dashboard.v2.edit.save')}</Button>
      </>
    )
  } else if (mode === 'view') {
    const viewTools = defaultTool || props.onShare || props.onResetLayout || props.onDeleteView
    content = (
      <>
        {addTool}
        {composeTool}
        {props.onStartEditing ? (
          <Button type="button" variant="ghost" className={TOOL_CLASS} onClick={props.onStartEditing} aria-label={t('dashboard.v2.toolbar.editLayout')} title={t('dashboard.v2.toolbar.editLayout')}>
            <Pencil className="size-4" aria-hidden="true" />
            <span className={TOOL_LABEL_CLASS}>{t('dashboard.v2.toolbar.editLayout')}</span>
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
    <div
      className={cn(
        'pointer-events-none z-30 flex justify-center',
        // Keep the single Brief action below the cards on phones so it cannot cover their charts.
        mode === 'brief' ? 'sm:sticky sm:bottom-6' : 'sticky bottom-6',
      )}
      data-slot="dashboard-toolbar"
    >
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
