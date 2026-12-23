/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import EnterpriseVersionWidget from '../widget.client'

it('renders the localized edition badge with semantic info colors', () => {
  render(
    <I18nProvider locale="en" dict={{
      'system_status_overlays.enterpriseInfo.editionBadge': 'Enterprise edition',
    }}>
      <EnterpriseVersionWidget context={{}} />
    </I18nProvider>,
  )

  expect(screen.getByText('Enterprise edition')).toHaveClass(
    'border-status-info-border',
    'bg-status-info-bg',
    'text-status-info-text',
  )
})
