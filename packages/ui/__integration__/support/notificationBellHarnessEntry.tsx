import { createRoot } from 'react-dom/client'
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { PathnameContext, SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { I18nProvider, useT } from '@open-mercato/shared/lib/i18n/context'
import { subscribeNotificationCountChanged } from '@open-mercato/shared/lib/frontend/notificationEvents'
import { NotificationBell } from '../../src/backend/notifications/NotificationBell'

function noop() {}

const router = {
  back: noop,
  forward: noop,
  refresh: noop,
  hmrRefresh: noop,
  push: noop,
  replace: noop,
  prefetch: noop,
  bfcacheId: 'notification-bell-harness',
}

function Bell() {
  const t = useT()
  return <NotificationBell t={t} />
}

const container = document.getElementById('app')
if (container) {
  const counts: number[] = []
  subscribeNotificationCountChanged((count) => {
    counts.push(count)
    container.dataset.countHistory = counts.join(',')
  })

  createRoot(container).render(
    <AppRouterContext.Provider value={router}>
      <PathnameContext.Provider value="/">
        <SearchParamsContext.Provider value={new URLSearchParams()}>
          <I18nProvider locale="en" dict={{}}>
            <Bell />
          </I18nProvider>
        </SearchParamsContext.Provider>
      </PathnameContext.Provider>
    </AppRouterContext.Provider>,
  )
}
