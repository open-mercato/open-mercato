import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CalendarConnectionsSettings } from '../../../components/CalendarConnectionsSettings'

export default async function CalendarSyncProfilePage() {
  const { translate } = await resolveTranslations()
  return (
    <Page>
      <PageBody>
        <div className="space-y-6">
          <div>
            <h1 className="text-xl font-semibold text-foreground">
              {translate('calendar_sync.connections.pageTitle', 'Calendar sync')}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {translate(
                'calendar_sync.connections.pageDescription',
                'Manage your connected external calendars, privacy visibility, and sync defaults.',
              )}
            </p>
          </div>
          <CalendarConnectionsSettings />
        </div>
      </PageBody>
    </Page>
  )
}
