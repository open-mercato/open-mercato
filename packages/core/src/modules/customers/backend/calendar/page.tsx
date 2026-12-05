import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { CalendarScreen } from '../../components/calendar/CalendarScreen'

export default function CustomersCalendarPage() {
  return (
    <Page>
      <PageBody>
        <CalendarScreen
          resourcesEnabled={isModuleEnabled('resources')}
          staffEnabled={isModuleEnabled('staff')}
        />
      </PageBody>
    </Page>
  )
}
