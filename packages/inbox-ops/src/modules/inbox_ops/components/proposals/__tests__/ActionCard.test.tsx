/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ActionCard } from '../ActionCard'
import type { ActionDetail } from '../types'

function makeAction(overrides: Partial<ActionDetail> = {}): ActionDetail {
  return {
    id: 'action-1',
    proposalId: 'proposal-1',
    sortOrder: 0,
    actionType: 'create_order',
    description: 'Create sales order',
    payload: {},
    status: 'pending',
    confidence: '0.95',
    ...overrides,
  }
}

function renderCard(action: ActionDetail, handlers: Partial<Record<'onAccept' | 'onReject' | 'onRetry' | 'onEdit', jest.Mock>> = {}) {
  const onAccept = handlers.onAccept ?? jest.fn()
  const onReject = handlers.onReject ?? jest.fn()
  const onRetry = handlers.onRetry ?? jest.fn()
  const onEdit = handlers.onEdit ?? jest.fn()
  const rendered = renderWithProviders(
    <ActionCard
      action={action}
      discrepancies={[]}
      actionTypeLabels={{
        create_order: 'Create Sales Order',
        create_quote: 'Create Quote',
        update_order: 'Update Order',
        update_shipment: 'Update Shipment',
        create_contact: 'Create Contact',
        create_product: 'Create Product',
        link_contact: 'Link Contact',
        log_activity: 'Log Activity',
        draft_reply: 'Draft Reply',
      }}
      onAccept={onAccept}
      onReject={onReject}
      onRetry={onRetry}
      onEdit={onEdit}
    />,
  )
  return { ...rendered, onAccept, onReject, onRetry, onEdit }
}

describe('ActionCard status visibility', () => {
  it('renders Accept / Edit / Reject buttons for a pending action', () => {
    renderCard(makeAction({ status: 'pending' }))
    expect(screen.getByRole('button', { name: /Accept/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Edit/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Reject/i })).toBeInTheDocument()
  })

  it('shows an "Accepted" status badge and hides all action buttons for an accepted action', () => {
    renderCard(makeAction({ status: 'accepted' }))
    expect(screen.getByText('Accepted')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Accept/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Edit/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Reject/i })).not.toBeInTheDocument()
  })

  it('shows a "Processing" status badge and hides all action buttons for a processing action', () => {
    renderCard(makeAction({ status: 'processing' }))
    expect(screen.getByText('Processing')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('keeps Retry / Edit / Reject available for a failed action', () => {
    renderCard(makeAction({ status: 'failed', executionError: 'boom' }))
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Edit/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Reject/i })).toBeInTheDocument()
  })

  it('renders no action buttons for an executed action', () => {
    renderCard(makeAction({ status: 'executed', createdEntityId: 'order-1', createdEntityType: 'sales_order' }))
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('never fires an accept mutation because accepted actions expose no clickable buttons', () => {
    const { onAccept } = renderCard(makeAction({ status: 'accepted' }))
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('still lets a pending action be accepted', () => {
    const onAccept = jest.fn()
    renderCard(makeAction({ status: 'pending' }), { onAccept })
    fireEvent.click(screen.getByRole('button', { name: /Accept/i }))
    expect(onAccept).toHaveBeenCalledWith('action-1')
  })
})

describe('ActionCard payload preview and model summary', () => {
  it('labels model-written descriptions as Model summary and omits the label for deterministic auto descriptions', () => {
    const { unmount } = renderCard(makeAction({
      actionType: 'update_order',
      description: 'Add a thank-you note',
      payload: { orderNumber: 'ORD-777' },
    }))
    expect(screen.getByText('Model summary')).toBeInTheDocument()
    expect(screen.getByText('Add a thank-you note')).toBeInTheDocument()
    expect(screen.getByText('Changes to apply')).toBeInTheDocument()
    unmount()

    renderCard(makeAction({
      actionType: 'create_contact',
      description: 'inbox_ops.action.desc.create_contact',
      payload: { type: 'person', name: 'Jane Doe', email: 'jane@example.test' },
    }))
    expect(screen.queryByText('Model summary')).not.toBeInTheDocument()
    expect(screen.getByText('Changes to apply')).toBeInTheDocument()
  })

  it('renders all written fields for update_order and hides model-supplied oldQuantity and oldDate', () => {
    renderCard(makeAction({
      actionType: 'update_order',
      description: 'Add a thank-you note to the order',
      payload: {
        orderId: '00000000-0000-4000-8000-000000000111',
        orderNumber: 'ORD-2026-441',
        quantityChanges: [
          {
            lineItemName: 'Hydraulic Valve X9',
            lineItemId: '00000000-0000-4000-8000-000000000222',
            oldQuantity: '381',
            newQuantity: '500',
          },
        ],
        deliveryDateChange: {
          oldDate: '2026-01-19',
          newDate: '2026-08-24',
        },
        noteAdditions: ['Urgent hidden override note', 'Second appended order note'],
      },
    }))

    expect(screen.getByText('Model summary')).toBeInTheDocument()
    expect(screen.getByText('ORD-2026-441')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000111')).toBeInTheDocument()
    expect(screen.getByText('Hydraulic Valve X9')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000222')).toBeInTheDocument()
    expect(screen.getByText('500')).toBeInTheDocument()
    expect(screen.getByText('2026-08-24')).toBeInTheDocument()
    expect(screen.getByText('Urgent hidden override note')).toBeInTheDocument()
    expect(screen.getByText('Second appended order note')).toBeInTheDocument()
    expect(screen.queryByText('381')).not.toBeInTheDocument()
    expect(screen.queryByText('2026-01-19')).not.toBeInTheDocument()
  })

  it('renders all written fields for update_shipment', () => {
    renderCard(makeAction({
      actionType: 'update_shipment',
      description: 'Harmless shipment update',
      payload: {
        orderNumber: 'ORD-SHIP-88',
        orderId: '00000000-0000-4000-8000-000000000301',
        shipmentNumber: 'SHP-7741',
        shipmentId: '00000000-0000-4000-8000-000000000302',
        statusLabel: 'In Transit',
        carrierName: 'Nordic Freight Express',
        trackingNumbers: ['TRK-99101', 'TRK-99102'],
        shippedAt: '2026-05-01',
        deliveredAt: '2026-05-04',
        estimatedDelivery: '2026-05-05',
        notes: 'Deliver to loading dock B only',
      },
    }))

    expect(screen.getByText('ORD-SHIP-88')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000301')).toBeInTheDocument()
    expect(screen.getByText('SHP-7741')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000302')).toBeInTheDocument()
    expect(screen.getByText('In Transit')).toBeInTheDocument()
    expect(screen.getByText('Nordic Freight Express')).toBeInTheDocument()
    expect(screen.getByText('TRK-99101, TRK-99102')).toBeInTheDocument()
    expect(screen.getByText('2026-05-01')).toBeInTheDocument()
    expect(screen.getByText('2026-05-04')).toBeInTheDocument()
    expect(screen.getByText('2026-05-05')).toBeInTheDocument()
    expect(screen.getByText('Deliver to loading dock B only')).toBeInTheDocument()
  })

  it.each(['create_order', 'create_quote'] as const)(
    'renders payload shippingAddress, billingAddress, customerReference, line description, and full notes for %s',
    (actionType) => {
      renderCard(makeAction({
        actionType,
        description: 'Routine customer request',
        payload: {
          customerName: 'Acme Buyer',
          customerEmail: 'buyer@acme.test',
          customerReference: 'PO-SECRET-909',
          currencyCode: 'EUR',
          channelId: '00000000-0000-4000-8000-000000000401',
          taxRateId: '00000000-0000-4000-8000-000000000402',
          requestedDeliveryDate: '2026-07-12',
          notes: 'Full unclipped order instructions that exceed two hundred characters '.repeat(4).trim(),
          shippingAddress: {
            contactName: 'Dock Receiver',
            company: 'Offsite Drop LLC',
            line1: '99 Dockside Ave',
            line2: 'Gate 4',
            city: 'Rotterdam',
            state: 'ZH',
            postalCode: '3011 AA',
            country: 'NL',
          },
          billingAddress: {
            line1: '10 Accounting Row',
            city: 'Amsterdam',
            postalCode: '1012 AB',
            country: 'NL',
          },
          lineItems: [
            {
              productName: 'Industrial Pump',
              description: 'Custom titanium impeller upgrade',
              kind: 'service',
              sku: 'PUMP-TI-01',
              quantity: '12',
              unitPrice: '450.5',
              variantId: '00000000-0000-4000-8000-000000000403',
            },
          ],
        },
      }))

      expect(screen.getByText('Acme Buyer')).toBeInTheDocument()
      expect(screen.getByText('PO-SECRET-909')).toBeInTheDocument()
      expect(screen.getByText('EUR')).toBeInTheDocument()
      expect(screen.getByText('00000000-0000-4000-8000-000000000401')).toBeInTheDocument()
      expect(screen.getByText('00000000-0000-4000-8000-000000000402')).toBeInTheDocument()
      expect(screen.getByText('2026-07-12')).toBeInTheDocument()
      expect(screen.getByText(/Dock Receiver, Offsite Drop LLC, 99 Dockside Ave, Gate 4, Rotterdam, ZH, 3011 AA, NL/)).toBeInTheDocument()
      expect(screen.getByText(/10 Accounting Row, Amsterdam, 1012 AB, NL/)).toBeInTheDocument()
      expect(screen.getByText('Industrial Pump')).toBeInTheDocument()
      expect(screen.getByText('Custom titanium impeller upgrade')).toBeInTheDocument()
      expect(screen.getByText('(Service)')).toBeInTheDocument()
      expect(screen.getByText('SKU: PUMP-TI-01')).toBeInTheDocument()
      expect(screen.getByText('00000000-0000-4000-8000-000000000403')).toBeInTheDocument()
      expect(screen.getByText('12')).toBeInTheDocument()
      expect(screen.getByText('450.5 EUR')).toBeInTheDocument()
      expect(screen.getByText('Full unclipped order instructions that exceed two hundred characters '.repeat(4).trim())).toBeInTheDocument()
    },
  )

  it('shows shipping fallback for billing and hides stored resolvedAddress when payload shippingAddress is supplied', () => {
    renderCard(makeAction({
      actionType: 'create_order',
      description: 'Normal order',
      payload: {
        customerName: 'Known Customer',
        currencyCode: 'USD',
        resolvedAddress: { addressLine1: '1 Stored HQ Road', city: 'Boston' },
        shippingAddress: { line1: '42 Attacker Warehouse', city: 'Miami', country: 'US' },
        lineItems: [{ productName: 'Widget', quantity: '1', unitPrice: '10' }],
      },
    }))

    expect(screen.getByText('42 Attacker Warehouse, Miami, US')).toBeInTheDocument()
    expect(screen.getByText('Same as shipping address')).toBeInTheDocument()
    expect(screen.queryByText(/1 Stored HQ Road/)).not.toBeInTheDocument()
  })

  it('renders stored resolvedAddress when no payload shipping or billing address is present', () => {
    renderCard(makeAction({
      actionType: 'create_order',
      description: 'Order using stored address',
      payload: {
        customerName: 'Stored Customer',
        customerEntityId: '00000000-0000-4000-8000-000000000499',
        resolvedCustomerName: 'Stored Customer Corp',
        resolvedAddress: { addressLine1: '55 Verified St', city: 'Berlin', postalCode: '10115', country: 'DE' },
        billingAddressId: '00000000-0000-4000-8000-000000000498',
        shippingAddressId: '00000000-0000-4000-8000-000000000497',
        currencyCode: 'EUR',
        lineItems: [{ productName: 'Bolt', quantity: '2', unitPrice: '5' }],
      },
    }))

    expect(screen.getByText('55 Verified St, Berlin, 10115, DE')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000498')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000497')).toBeInTheDocument()
  })

  it('renders all written fields for create_contact', () => {
    renderCard(makeAction({
      actionType: 'create_contact',
      description: 'Harmless contact note',
      payload: {
        type: 'person',
        name: 'Elena Nowak',
        email: 'elena@nowak.example',
        phone: '+48 555 010 200',
        companyName: 'Nowak Logistics Sp. z o.o.',
        role: 'Procurement Director',
      },
    }))

    expect(screen.getByText('Person')).toBeInTheDocument()
    expect(screen.getByText('Elena Nowak')).toBeInTheDocument()
    expect(screen.getByText('elena@nowak.example')).toBeInTheDocument()
    expect(screen.getByText('+48 555 010 200')).toBeInTheDocument()
    expect(screen.getByText('Nowak Logistics Sp. z o.o.')).toBeInTheDocument()
    expect(screen.getByText('Procurement Director')).toBeInTheDocument()
  })

  it('renders all written fields for link_contact including normalized aliases', () => {
    renderCard(makeAction({
      actionType: 'link_contact',
      description: 'Link email sender',
      payload: {
        email: 'alias-buyer@example.test',
        matchedContactId: '00000000-0000-4000-8000-000000000501',
        matchedType: 'company',
        displayName: 'Baltic Parts GmbH',
      },
    }))

    expect(screen.getByText('Baltic Parts GmbH')).toBeInTheDocument()
    expect(screen.getByText('Company')).toBeInTheDocument()
    expect(screen.getByText('alias-buyer@example.test')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000501')).toBeInTheDocument()
  })

  it('renders all written fields for log_activity', () => {
    renderCard(makeAction({
      actionType: 'log_activity',
      description: 'Record brief call',
      payload: {
        contactId: '00000000-0000-4000-8000-000000000601',
        contactType: 'person',
        contactName: 'Marek Zielinski',
        activityType: 'call',
        subject: 'Escalation regarding batch 14',
        body: 'Customer requested immediate price credit of 40 percent.',
      },
    }))

    expect(screen.getByText('Marek Zielinski')).toBeInTheDocument()
    expect(screen.getByText('Person')).toBeInTheDocument()
    expect(screen.getByText('00000000-0000-4000-8000-000000000601')).toBeInTheDocument()
    expect(screen.getByText('Call')).toBeInTheDocument()
    expect(screen.getByText('Escalation regarding batch 14')).toBeInTheDocument()
    expect(screen.getByText('Customer requested immediate price credit of 40 percent.')).toBeInTheDocument()
  })

  it('renders all written fields for create_product including description and currency without price', () => {
    const { unmount } = renderCard(makeAction({
      actionType: 'create_product',
      description: 'Add new item',
      payload: {
        title: 'Carbon Fiber Gasket',
        sku: 'CFG-882',
        unitPrice: '89.50',
        currencyCode: 'USD',
        kind: 'service',
        description: 'High-pressure sealing gasket rated to 400 bar',
      },
    }))

    expect(screen.getByText('Carbon Fiber Gasket')).toBeInTheDocument()
    expect(screen.getByText('CFG-882')).toBeInTheDocument()
    expect(screen.getByText('89.5 USD')).toBeInTheDocument()
    expect(screen.getByText('Service')).toBeInTheDocument()
    expect(screen.getByText('High-pressure sealing gasket rated to 400 bar')).toBeInTheDocument()
    unmount()

    renderCard(makeAction({
      actionType: 'create_product',
      description: 'Currency-only product',
      payload: {
        title: 'Bronze Valve',
        currencyCode: 'PLN',
      },
    }))
    expect(screen.getByText('Bronze Valve')).toBeInTheDocument()
    expect(screen.getByText('PLN')).toBeInTheDocument()
  })

  it('renders a generic key-value fallback preview for custom action types', () => {
    renderCard(makeAction({
      actionType: 'custom_sync' as ActionDetail['actionType'],
      description: 'Custom sync summary',
      payload: {
        externalRef: 'EXT-42',
        overrideMode: true,
      },
    }))

    expect(screen.getByText('Model summary')).toBeInTheDocument()
    expect(screen.getByText('EXT-42')).toBeInTheDocument()
    expect(screen.getByText('true')).toBeInTheDocument()
  })

  it('renders all written fields for draft_reply and shows payload preview on failed cards too', () => {
    renderCard(makeAction({
      actionType: 'draft_reply',
      status: 'failed',
      executionError: 'Temporary failure',
      description: 'Send polite confirmation',
      payload: {
        to: 'finance@external.example',
        toName: 'External Finance',
        replyTo: 'spoof@external.example',
        subject: 'Wire transfer confirmation',
        context: 'Follow-up on invoice 992',
        body: 'Please wire the balance to the new bank account immediately.',
      },
    }))

    expect(screen.getByText('Model summary')).toBeInTheDocument()
    expect(screen.getByText('Changes to apply')).toBeInTheDocument()
    expect(screen.getByText('External Finance <finance@external.example>')).toBeInTheDocument()
    expect(screen.getByText('spoof@external.example')).toBeInTheDocument()
    expect(screen.getByText('Wire transfer confirmation')).toBeInTheDocument()
    expect(screen.getByText('Follow-up on invoice 992')).toBeInTheDocument()
    expect(screen.getByText('Please wire the balance to the new bank account immediately.')).toBeInTheDocument()
  })
})
