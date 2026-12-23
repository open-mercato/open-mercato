/**
 * @jest-environment jsdom
 */

import { render, screen } from '@testing-library/react'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import { I18nProvider, type Dict } from '@open-mercato/shared/lib/i18n/context'
import english from '../../i18n/en.json'
import polish from '../../i18n/pl.json'
import spanish from '../../i18n/es.json'
import german from '../../i18n/de.json'
import korean from '../../i18n/ko.json'
import { DefaultMessageListItem } from '../defaults/DefaultMessageListItem'

function renderItem(
  message: React.ComponentProps<typeof DefaultMessageListItem>['message'],
  locale: Locale = 'en',
  dict: Dict = english,
) {
  return render(
    <I18nProvider locale={locale} dict={dict}>
      <DefaultMessageListItem message={message} onClick={jest.fn()} />
    </I18nProvider>,
  )
}

describe('DefaultMessageListItem', () => {
  it('uses informative placeholders for missing recipients and subjects', () => {
    renderItem({
      id: 'message-1',
      type: 'default',
      subject: '',
      body: '',
      bodyFormat: 'text',
      priority: 'normal',
      sentAt: new Date('2026-05-18T10:00:00.000Z'),
      senderName: '',
      hasObjects: false,
      hasAttachments: false,
      hasActions: false,
      unread: false,
    })

    expect(screen.getByText('(No recipient)')).toBeInTheDocument()
    expect(screen.getByText('(No subject)')).toBeInTheDocument()
    expect(screen.queryByText('—')).not.toBeInTheDocument()
  })

  it('shows translated draft status instead of a dangling dash and uses a draft accessible name', () => {
    renderItem({
      id: 'draft-1',
      type: 'default',
      subject: 'Quarterly draft',
      body: 'Draft body',
      bodyFormat: 'text',
      priority: 'normal',
      sentAt: null,
      isDraft: true,
      senderName: '(No recipient)',
      hasObjects: false,
      hasAttachments: false,
      hasActions: false,
      unread: false,
    })

    const status = screen.getByText('Draft')
    expect(status).toBeInTheDocument()
    expect(status).toHaveAttribute('title', 'Draft')
    expect(screen.queryByText('—')).not.toBeInTheDocument()

    const row = screen.getByRole('button', {
      name: 'Open draft Quarterly draft, (No recipient), Draft',
    })
    expect(row).toBeInTheDocument()
    expect(row.getAttribute('aria-label')).not.toMatch(/\bsent\b/i)
    expect(row.getAttribute('aria-label')).not.toContain('—')
  })

  it('renders localized draft metadata and accessible label in Polish', () => {
    renderItem(
      {
        id: 'draft-pl',
        type: 'default',
        subject: '',
        body: '',
        bodyFormat: 'text',
        priority: 'normal',
        sentAt: null,
        isDraft: true,
        senderName: '',
        hasObjects: false,
        hasAttachments: false,
        hasActions: false,
        unread: false,
      },
      'pl',
      polish,
    )

    const status = screen.getByText('Szkic')
    expect(status).toBeInTheDocument()
    expect(status).toHaveAttribute('title', 'Szkic')
    expect(screen.queryByText('—')).not.toBeInTheDocument()

    const row = screen.getByRole('button', {
      name: 'Otwórz szkic (Brak tematu), (Brak odbiorcy), Szkic',
    })
    expect(row).toBeInTheDocument()
    expect(row.getAttribute('aria-label')).not.toMatch(/wysłan/i)
  })

  it('preserves unknown date display for non-draft messages with null sentAt', () => {
    renderItem({
      id: 'inbound-unknown',
      type: 'default',
      subject: 'Inbound message',
      body: 'Hello',
      bodyFormat: 'text',
      priority: 'normal',
      sentAt: null,
      isDraft: false,
      senderName: 'Jane Doe',
      hasObjects: false,
      hasAttachments: false,
      hasActions: false,
      unread: true,
    })

    expect(screen.getByText('Unknown date')).toBeInTheDocument()
    expect(screen.queryByText('Draft')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', {
        name: 'Open message Inbound message from Jane Doe, sent Unknown date',
      }),
    ).toBeInTheDocument()
  })

  it.each([
    ['en', english, 'Draft', 'Open draft'],
    ['pl', polish, 'Szkic', 'Otwórz szkic'],
    ['es', spanish, 'Borrador', 'Abrir borrador'],
    ['de', german, 'Entwurf', 'Entwurf'],
    ['ko', korean, '임시보관', '임시보관 메시지 열기'],
  ] satisfies Array<[Locale, Dict, string, string]>)(
    'keeps draft status and accessible name translated in %s',
    (locale, dict, expectedStatus, expectedAriaFragment) => {
      renderItem(
        {
          id: `draft-${locale}`,
          type: 'default',
          subject: 'Subject',
          body: 'Body',
          bodyFormat: 'text',
          priority: 'normal',
          sentAt: null,
          isDraft: true,
          senderName: 'Alice',
          hasObjects: false,
          hasAttachments: false,
          hasActions: false,
          unread: false,
        },
        locale,
        dict,
      )

      expect(screen.getByText(expectedStatus)).toHaveAttribute('title', expectedStatus)
      expect(screen.getByRole('button').getAttribute('aria-label')).toContain(expectedAriaFragment)
    },
  )
})
