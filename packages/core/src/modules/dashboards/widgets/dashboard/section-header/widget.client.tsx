"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Input } from '@open-mercato/ui/primitives/input'
import { DEFAULT_SETTINGS, hydrateSettings, type SectionHeaderSettings } from './config'

const SectionHeaderWidgetClient: React.FC<DashboardWidgetComponentProps<SectionHeaderSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  context,
  onSettingsChange,
}) => {
  const t = useT()
  const hydrated = React.useMemo(() => hydrateSettings(settings), [settings])

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-sm">
        <div className="space-y-1.5">
          <label htmlFor="section-header-title" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.widgets.sectionHeader.settings.title', 'Section title')}
          </label>
          <Input
            id="section-header-title"
            value={hydrated.title}
            placeholder={t('dashboards.widgets.sectionHeader.settings.titlePlaceholder', 'e.g. Sales')}
            onChange={(event) => onSettingsChange({ ...hydrated, title: event.target.value })}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="section-header-description" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.widgets.sectionHeader.settings.description', 'Description (optional)')}
          </label>
          <Input
            id="section-header-description"
            value={hydrated.description}
            placeholder={t('dashboards.widgets.sectionHeader.settings.descriptionPlaceholder', 'Short context under the title')}
            onChange={(event) => onSettingsChange({ ...hydrated, description: event.target.value })}
          />
        </div>
      </div>
    )
  }

  const title = hydrated.title.trim()
  const description = hydrated.description.trim()

  if (!title && !context.editing) {
    return null
  }

  return (
    <div className="flex min-w-0 flex-col justify-end gap-0.5 pt-2">
      {title ? (
        <h2 className="truncate text-lg font-semibold tracking-tight text-foreground" title={title}>{title}</h2>
      ) : (
        <p className="text-lg font-semibold tracking-tight text-muted-foreground">
          {t('dashboards.widgets.sectionHeader.placeholder', 'Untitled section')}
        </p>
      )}
      {description ? <p className="truncate text-sm text-muted-foreground" title={description}>{description}</p> : null}
    </div>
  )
}

export default SectionHeaderWidgetClient
