/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider, type Dict } from '@open-mercato/shared/lib/i18n/context'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import enDict from '../../../../i18n/en.json'
import plDict from '../../../../i18n/pl.json'
import deDict from '../../../../i18n/de.json'
import esDict from '../../../../i18n/es.json'
import koDict from '../../../../i18n/ko.json'
import { MessageDetailMetaSection } from '../meta-panel'
import type { MessageDetail, MessageDetailExternalParticipant } from '../../types'

const confirmMock = jest.fn()

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation()),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, status: 201, result: { id: 'resent-1' } })),
}))

const DICTIONARIES: Record<Locale, Dict> = {
  en: enDict as Dict,
  pl: plDict as Dict,
  de: deDict as Dict,
  es: esDict as Dict,
  ko: koDict as Dict,
}

function makeFailedParticipants(count: number): MessageDetailExternalParticipant[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `failed-${index + 1}`,
    role: 'to',
    email: `failed-${index + 1}@example.com`,
    name: null,
    deliveryStatus: 'failed',
    deliveryError: null,
  }))
}

function makeDetail(failedCount: number): MessageDetail {
  return {
    id: 'message-1',
    type: 'default',
    isDraft: false,
    canEditDraft: false,
    canArchive: false,
    canResendFailed: true,
    isArchived: false,
    typeDefinition: {
      labelKey: 'messages.types.default',
      icon: 'mail',
      allowReply: true,
      allowForward: true,
    },
    senderUserId: 'user-1',
    senderName: 'Sender',
    senderEmail: 'sender@example.com',
    subject: 'Subject',
    body: 'Body',
    bodyFormat: 'text',
    priority: 'normal',
    sentAt: '2026-06-25T10:00:00.000Z',
    actionData: null,
    actionTaken: null,
    actionTakenAt: null,
    actionTakenByUserId: null,
    recipients: [],
    objects: [],
    thread: [],
    isRead: true,
    externalParticipants: makeFailedParticipants(failedCount),
  }
}

function renderMetaSection(locale: Locale, failedCount: number, dictOverride?: Dict) {
  return render(
    <I18nProvider locale={locale} dict={dictOverride ?? DICTIONARIES[locale]}>
      <MessageDetailMetaSection detail={makeDetail(failedCount)} />
    </I18nProvider>,
  )
}

describe('MessageDetailMetaSection failed delivery pluralization', () => {
  beforeEach(() => {
    confirmMock.mockReset()
    confirmMock.mockResolvedValue(false)
  })

  it.each([
    [1, 'Nie dostarczono na 1 adres', 'Wysłać ponownie na 1 adres?'],
    [2, 'Nie dostarczono na 2 adresy', 'Wysłać ponownie na 2 adresy?'],
    [4, 'Nie dostarczono na 4 adresy', 'Wysłać ponownie na 4 adresy?'],
    [5, 'Nie dostarczono na 5 adresów', 'Wysłać ponownie na 5 adresów?'],
    [12, 'Nie dostarczono na 12 adresów', 'Wysłać ponownie na 12 adresów?'],
    [21, 'Nie dostarczono na 21 adresów', 'Wysłać ponownie na 21 adresów?'],
    [22, 'Nie dostarczono na 22 adresy', 'Wysłać ponownie na 22 adresy?'],
    [24, 'Nie dostarczono na 24 adresy', 'Wysłać ponownie na 24 adresy?'],
  ])('uses Polish plural forms for %d failed recipient(s)', async (count, expectedAlert, expectedConfirmTitle) => {
    renderMetaSection('pl', count)

    expect(screen.getByText(expectedAlert)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Wyślij ponownie do nieudanych' }))

    await waitFor(() => {
      expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
        title: expectedConfirmTitle,
      }))
    })
  })

  it.each<[Locale, number, string, string, string]>([
    ['en', 1, 'Not delivered to 1 address', 'Resend to 1 address?', 'Resend to failed'],
    ['en', 2, 'Not delivered to 2 addresses', 'Resend to 2 addresses?', 'Resend to failed'],
    ['de', 1, 'An 1 Adresse nicht zugestellt', 'Erneut an 1 Adresse senden?', 'An fehlgeschlagene erneut senden'],
    ['de', 2, 'An 2 Adressen nicht zugestellt', 'Erneut an 2 Adressen senden?', 'An fehlgeschlagene erneut senden'],
    ['es', 1, 'No entregado a 1 dirección', '¿Reenviar a 1 dirección?', 'Reenviar a los fallidos'],
    ['es', 2, 'No entregado a 2 direcciones', '¿Reenviar a 2 direcciones?', 'Reenviar a los fallidos'],
    ['ko', 1, '1개 주소로 전달되지 않음', '1개 주소로 다시 보낼까요?', '실패한 주소로 다시 보내기'],
    ['ko', 2, '2개 주소로 전달되지 않음', '2개 주소로 다시 보낼까요?', '실패한 주소로 다시 보내기'],
  ])(
    'uses %s singular/plural forms for %d failed recipient(s)',
    async (locale, count, expectedAlert, expectedConfirmTitle, buttonLabel) => {
      renderMetaSection(locale, count)

      expect(screen.getByText(expectedAlert)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: buttonLabel }))

      await waitFor(() => {
        expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
          title: expectedConfirmTitle,
        }))
      })
    },
  )

  it.each([
    [1, 'Not delivered to 1 address', 'Resend to 1 address?'],
    [2, 'Not delivered to 2 addresses', 'Resend to 2 addresses?'],
  ])('falls back to English singular/plural when dictionary keys are absent (%d)', async (count, expectedAlert, expectedConfirmTitle) => {
    renderMetaSection('en', count, {})

    expect(screen.getByText(expectedAlert)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Resend to failed' }))

    await waitFor(() => {
      expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
        title: expectedConfirmTitle,
      }))
    })
  })

  it('falls back to .other when a locale dictionary omits .few', async () => {
    renderMetaSection('pl', 2, {
      'messages.actions.resendFailed': 'Wyślij ponownie do nieudanych',
      'messages.detail.failedAddresses.other': 'Nie dostarczono na {count} adresów (fallback)',
      'messages.detail.resendFailed.confirmTitle.other': 'Wysłać ponownie na {count} adresów? (fallback)',
    })

    expect(screen.getByText('Nie dostarczono na 2 adresów (fallback)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Wyślij ponownie do nieudanych' }))

    await waitFor(() => {
      expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Wysłać ponownie na 2 adresów? (fallback)',
      }))
    })
  })
})
