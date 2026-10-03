"use client"

import * as React from 'react'
import { MoreHorizontal, RefreshCw, Redo2, RotateCcw, Settings2, Share2, Undo2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { Tag } from '@open-mercato/ui/primitives/tag'
import type { DashboardGlobalDateRange } from '@open-mercato/shared/modules/dashboard/widgets'
import { DateRangePicker } from './DateRangePicker'
import { PresetSwitcher } from './PresetSwitcher'
import type { DashboardPreset, SharedDashboardView } from './DashboardScreenV2'

export type DashboardHeaderProps = {
  dateRange: DashboardGlobalDateRange
  canConfigure: boolean
  editing: boolean
  dirty: boolean
  canUndo: boolean
  canRedo: boolean
  editingName: string | null
  presets: DashboardPreset[]
  activePresetId: string | null
  maxPresets: number
  sharedViews: SharedDashboardView[]
  activeSharedKey: string | null
  canShare: boolean
  onSelectPreset: (id: string) => void
  onSelectShared: (view: SharedDashboardView) => void
  onOpenShare: () => void
  onSavePreset: (name: string) => void
  onDeletePreset: (id: string) => void
  onDateRangeChange: (next: DashboardGlobalDateRange) => void
  onRefreshAll: () => void
  onResetLayout: () => void
  onStartEditing: () => void
  onCancelEditing: () => void
  onSaveDraft: () => void
  onUndo: () => void
  onRedo: () => void
}

export function DashboardHeader({
  dateRange,
  canConfigure,
  editing,
  dirty,
  canUndo,
  canRedo,
  editingName,
  presets,
  activePresetId,
  maxPresets,
  sharedViews,
  activeSharedKey,
  canShare,
  onSelectPreset,
  onSelectShared,
  onOpenShare,
  onSavePreset,
  onDeletePreset,
  onDateRangeChange,
  onRefreshAll,
  onResetLayout,
  onStartEditing,
  onCancelEditing,
  onSaveDraft,
  onUndo,
  onRedo,
}: DashboardHeaderProps) {
  const t = useT()

  if (editing) {
    return (
      <header className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="truncate text-2xl font-bold tracking-tight">
            {editingName
              ? t('dashboard.v2.edit.editingView', { name: editingName })
              : t('dashboard.v2.edit.editingDashboard')}
          </h1>
          <Tag variant="neutral">{t('dashboard.v2.edit.draft')}</Tag>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <IconButton type="button" variant="outline" size="lg" disabled={!canUndo} onClick={onUndo} aria-label={t('dashboard.v2.edit.undo')} title={t('dashboard.v2.edit.undo')}>
            <Undo2 className="size-4" />
          </IconButton>
          <IconButton type="button" variant="outline" size="lg" disabled={!canRedo} onClick={onRedo} aria-label={t('dashboard.v2.edit.redo')} title={t('dashboard.v2.edit.redo')}>
            <Redo2 className="size-4" />
          </IconButton>
          <Button type="button" variant="outline" onClick={onCancelEditing}>
            {t('dashboard.v2.edit.cancel')}
          </Button>
          <Button type="button" onClick={onSaveDraft} disabled={!dirty}>
            {t('dashboard.v2.edit.save')}
          </Button>
          <OverflowMenu onResetLayout={onResetLayout} canConfigure={canConfigure} />
        </div>
      </header>
    )
  }

  return (
    <header className="flex flex-wrap items-center justify-end gap-2">
      <PresetSwitcher
        presets={presets}
        activePresetId={activePresetId}
        canConfigure={canConfigure}
        maxPresets={maxPresets}
        sharedViews={sharedViews}
        activeSharedKey={activeSharedKey}
        onSelect={onSelectPreset}
        onSave={onSavePreset}
        onDelete={onDeletePreset}
        onSelectShared={onSelectShared}
      />
      <DateRangePicker value={dateRange} onChange={onDateRangeChange} />
      <IconButton type="button" variant="outline" size="lg" onClick={onRefreshAll} aria-label={t('dashboard.v2.refreshAll')} title={t('dashboard.v2.refreshAll')}>
        <RefreshCw className="size-4" />
      </IconButton>
      {canShare && activePresetId ? (
        <Button type="button" variant="outline" onClick={onOpenShare}>
          <Share2 className="size-4" />
          {t('dashboard.v2.share.button')}
        </Button>
      ) : null}
      {canConfigure ? (
        <Button type="button" variant="outline" onClick={onStartEditing}>
          <Settings2 className="size-4" />
          {t('dashboard.v2.customize')}
        </Button>
      ) : null}
      <OverflowMenu onResetLayout={onResetLayout} canConfigure={canConfigure} />
    </header>
  )
}

function OverflowMenu({ onResetLayout, canConfigure }: { onResetLayout: () => void; canConfigure: boolean }) {
  const t = useT()
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton type="button" variant="outline" size="lg" aria-label={t('dashboard.v2.moreOptions')}>
          <MoreHorizontal className="size-4" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-1">
        <div className="space-y-1" role="menu">
          {canConfigure ? (
            <Button type="button" variant="ghost" size="sm" className="w-full justify-start" role="menuitem" onClick={onResetLayout}>
              <RotateCcw className="size-4" />
              {t('dashboard.v2.resetLayout')}
            </Button>
          ) : null}
          <Button asChild variant="ghost" size="sm" className="w-full justify-start" role="menuitem">
            <a href="/backend/dashboard/legacy">{t('dashboard.v2.legacyLink')}</a>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
