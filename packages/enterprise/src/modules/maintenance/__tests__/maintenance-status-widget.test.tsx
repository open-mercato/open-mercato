/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/types'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import MaintenanceStatusWidget from '../widgets/injection/maintenance-status/widget.client'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const apiCallMock = apiCall as jest.Mock

const CUSTOM_SETTINGS: ResolvedDateLocaleSettings = {
  locale: 'en-GB',
  dateFormat: 'dd.MM.yyyy',
  dateTimeFormat: "yyyy-MM-dd HH:mm 'MNT'",
  timeFormat: 'HH:mm',
  timeZone: 'Pacific/Kiritimati',
  firstDayOfWeek: 1,
}

describe('MaintenanceStatusWidget date formatting', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('formats the maintenance expected-end timestamp using tenant DateLocaleSettings', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        active: true,
        canBypass: true,
        message: 'Upgrade in progress',
        until: '2026-07-12T22:30:00.000Z',
      },
    })

    render(
      <I18nProvider locale="en" dict={{}}>
        <DateLocaleSettingsProvider value={CUSTOM_SETTINGS}>
          <MaintenanceStatusWidget context={{}} data={{}} />
        </DateLocaleSettingsProvider>
      </I18nProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('maintenance-bypass-banner')).toHaveTextContent('2026-07-13 12:30 MNT')
    })
  })
})
