"use client"

import * as React from 'react'
import { Map } from 'lucide-react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { openGuidedToursDialog } from '../../../lib/dialog-event'
import { loadGuidedToursConfig } from '../guided-tours-bootstrap/widget.client'

export default function GuidedToursProfileMenu() {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const [availability, setAvailability] = React.useState({ scopeVersion, enabled: false })

  React.useEffect(() => {
    let disposed = false
    void loadGuidedToursConfig().then((config) => {
      if (!disposed && getCurrentOrganizationScopeVersion() === scopeVersion) {
        setAvailability({ scopeVersion, enabled: config?.enabled === true && config.standalone.enabled })
      }
    }).catch((error: unknown) => {
      if (disposed || getCurrentOrganizationScopeVersion() !== scopeVersion) return
      reportTelemetryError(error, { module: 'guided_tours', code: 'guided_tours.profile_menu_config_failed' })
    })
    return () => { disposed = true }
  }, [scopeVersion])

  if (availability.scopeVersion !== scopeVersion || !availability.enabled) return null

  return (
    <Button
      type="button"
      variant="ghost"
      role="menuitem"
      data-menu-item-id="guided-tours-profile-link"
      className="group flex h-9 w-full justify-start gap-3 rounded-md px-2.5 text-start font-normal text-foreground hover:bg-muted/60 focus-visible:bg-muted/60"
      onClick={openGuidedToursDialog}
    >
      <span className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground">
        <Map className="size-4" aria-hidden="true" />
      </span>
      <span className="flex-1 truncate">{t('guided_tours.menu.label')}</span>
    </Button>
  )
}
