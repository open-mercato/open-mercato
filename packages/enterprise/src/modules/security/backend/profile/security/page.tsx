'use client'

import * as React from 'react'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { extensionPoints } from '@open-mercato/enterprise/modules/security/extension-points'
import PasswordChangeDialog from '../../../components/PasswordChangeDialog'
import MfaSettingsRedirect from '../../../components/MfaSettingsRedirect'
import SecurityPasswordSection from '../../../components/SecurityPasswordSection'

const sidebarContext = { section: 'sidebar' }

export default function SecurityProfilePage() {
  const t = useT()
  const { payload } = useBackendChrome()
  const canChangePassword = hasFeature(payload?.grantedFeatures, 'security.profile.password')
  const [passwordDialogOpen, setPasswordDialogOpen] = React.useState(false)

  const passwordDialogOpenerRef = React.useRef<HTMLElement | null>(null)

  const openPasswordChange = React.useCallback(() => {
    passwordDialogOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPasswordDialogOpen(true)
  }, [])
  const sectionsContext = React.useMemo(
    () => ({
      section: 'profile-sections',
      openPasswordChange: canChangePassword ? openPasswordChange : undefined,
    }),
    [canChangePassword, openPasswordChange],
  )

  return (
    <Page>
      <PageHeader title={t('security.profile.pageTitle', 'Security & MFA')} />
      <PageBody>
        <div className="flex max-w-2xl flex-col gap-4">
          {canChangePassword ? <SecurityPasswordSection onChangePassword={openPasswordChange} /> : null}
          <MfaSettingsRedirect />
          <InjectionSpot spotId={extensionPoints.hosts.profileSidebar.spotId} context={sidebarContext} />
          <InjectionSpot spotId={extensionPoints.hosts.profileSections.spotId} context={sectionsContext} />
        </div>
        {canChangePassword ? (
          <PasswordChangeDialog
            open={passwordDialogOpen}
            onOpenChange={setPasswordDialogOpen}
            restoreFocusRef={passwordDialogOpenerRef}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}
