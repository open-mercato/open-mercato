/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import ProposalDetailPage from '../page'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => Promise<unknown>) => operation(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn(async () => true),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

jest.mock('../../../../../components/attachments/EmailAttachmentsList', () => ({
  EmailAttachmentsList: () => null,
}))

jest.mock('../../../../../components/emails/DeleteEmailDialog', () => ({
  DeleteEmailDialog: () => null,
  useCanDeleteInboxEmail: () => false,
}))

beforeEach(() => {
  apiCallMock.mockReset()
})

describe('ProposalDetailPage thread headers and payload visibility', () => {
  it('renders each thread message subject, recipients, preserved lines, and structured action payload', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        proposal: {
          id: 'proposal-14658',
          summary: 'Summary of forwarded thread',
          confidence: '0.92',
          status: 'pending',
          category: 'order_update',
          participants: [],
          possiblyIncomplete: false,
          workingLanguage: 'en',
          createdAt: '2026-06-01T10:00:00.000Z',
        },
        email: {
          id: 'email-14658',
          subject: 'Fwd: Order update',
          forwardedByAddress: 'employee@acme.test',
          forwardedByName: 'Acme Employee',
          status: 'processed',
          receivedAt: '2026-06-01T10:00:00.000Z',
          threadMessages: [
            {
              from: { name: 'Acme Employee', email: 'employee@acme.test' },
              to: [{ name: 'Inbox Bot', email: 'ops@acme.test' }],
              subject: 'Fwd: Order update',
              date: '2026-06-01T10:00:00.000Z',
              body: 'Please check the forwarded request.',
              contentType: 'text',
              isForwarded: false,
            },
            {
              from: { name: 'External Sender', email: 'sender@outside.example' },
              to: [{ name: 'Sales Desk', email: 'sales@acme.test' }],
              cc: [{ name: 'Audit Team', email: 'audit@acme.test' }],
              subject: 'INNER_FORWARDED_SUBJECT_14658',
              date: '2026-06-01T09:00:00.000Z',
              body: '---------- Forwarded message ----------\nPRE_HEADER_LINE_14658\nThank you for your help.',
              contentType: 'text',
              isForwarded: true,
            },
            {
              from: { email: '' },
              to: [],
              date: '2026-05-31T08:00:00.000Z',
              body: 'On May 31, 2026, SEPARATOR_TEXT_14658 wrote:\n> Previous message body.',
              contentType: 'text',
              isForwarded: true,
            },
          ],
        },
        discrepancies: [],
        actions: [
          {
            id: 'action-14658',
            proposalId: 'proposal-14658',
            sortOrder: 0,
            actionType: 'update_order',
            description: 'Add a thank-you note to order ORD-14658',
            payload: {
              orderNumber: 'ORD-14658',
              quantityChanges: [
                { lineItemName: 'Precision Valve', oldQuantity: '3', newQuantity: '500' },
              ],
              deliveryDateChange: { oldDate: '2026-06-02', newDate: '2026-09-15' },
              noteAdditions: ['Hidden payload note'],
            },
            status: 'pending',
            confidence: '0.88',
          },
        ],
      },
    })

    renderWithProviders(<ProposalDetailPage params={{ id: 'proposal-14658' }} />)

    await waitFor(() => {
      expect(screen.getByText('INNER_FORWARDED_SUBJECT_14658')).toBeInTheDocument()
    })

    expect(screen.getByText('Inbox Bot <ops@acme.test>')).toBeInTheDocument()
    expect(screen.getByText('Sales Desk <sales@acme.test>')).toBeInTheDocument()
    expect(screen.getByText('Audit Team <audit@acme.test>')).toBeInTheDocument()
    expect(screen.getByText(/PRE_HEADER_LINE_14658/)).toBeInTheDocument()
    expect(screen.getByText(/SEPARATOR_TEXT_14658/)).toBeInTheDocument()

    expect(screen.getByText('Model summary')).toBeInTheDocument()
    expect(screen.getByText('Changes to apply')).toBeInTheDocument()
    expect(screen.getByText('ORD-14658')).toBeInTheDocument()
    expect(screen.getByText('Precision Valve')).toBeInTheDocument()
    expect(screen.getByText('500')).toBeInTheDocument()
    expect(screen.getByText('2026-09-15')).toBeInTheDocument()
    expect(screen.getByText('Hidden payload note')).toBeInTheDocument()
    expect(screen.queryByText('2026-06-02')).not.toBeInTheDocument()
  })
})
