import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { resolvePrivacyRetentionAccess } from '../lib/access'
import { PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY } from '../lib/constants'
import type {
  PrivacyRetentionSettingsService,
  PrivacyRetentionSettingsSnapshot,
} from '../lib/retentionSettingsService'
import { PrivacyRetentionSettingsClient } from './components/PrivacyRetentionSettingsClient'

export default async function PrivacyRetentionSettingsPage() {
  const auth = await getAuthFromCookies()
  const resolved = await resolvePrivacyRetentionAccess(auth)

  let initialSettings: PrivacyRetentionSettingsSnapshot | null = null
  let initialAuthorized = false
  let initialErrorCode: 'unauthorized' | 'forbidden' | 'scope_forbidden' | 'not_found' | null = null
  let tenantId: string | null = null

  if (resolved.ok) {
    const { ctx } = resolved
    initialAuthorized = true
    tenantId = ctx.tenantId
    const service = ctx.container.resolve(PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY) as PrivacyRetentionSettingsService
    initialSettings = await service.getSettings({
      actor: ctx.actor,
      tenantId: ctx.tenantId,
    })
  } else {
    initialErrorCode =
      resolved.code === 'unauthorized'
      || resolved.code === 'forbidden'
      || resolved.code === 'scope_forbidden'
      || resolved.code === 'not_found'
        ? resolved.code
        : 'forbidden'
  }

  return (
    <Page>
      <PageBody>
        <PrivacyRetentionSettingsClient
          initialSettings={initialSettings}
          initialAuthorized={initialAuthorized}
          initialErrorCode={initialErrorCode}
          tenantId={tenantId}
        />
      </PageBody>
    </Page>
  )
}
