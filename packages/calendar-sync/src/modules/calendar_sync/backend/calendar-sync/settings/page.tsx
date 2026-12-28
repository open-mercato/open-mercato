import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CalendarSyncOrgSettings } from '../../../components/CalendarSyncOrgSettings'

export default async function CalendarSyncOrgSettingsPage() {
  const { translate } = await resolveTranslations()
  return (
    <Page>
      <PageBody>
        <div className="space-y-6">
          <div>
            <h1 className="text-xl font-semibold text-foreground">
              {translate('calendar_sync.settings.pageTitle', 'Calendar sync settings')}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {translate(
                'calendar_sync.settings.pageDescription',
                'Configure organization-wide attendee auto-creation and domain exclusions for synced calendar meetings.',
              )}
            </p>
          </div>
          <CalendarSyncOrgSettings />
        </div>
      </PageBody>
    </Page>
  )
}
