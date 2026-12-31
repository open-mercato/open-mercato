import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { parseInboundEmail } from '../lib/emailParser'

test('TC-INBOX-022: proposal page shows structured action payloads, addresses, model summary label, and forwarded thread headers/text', async ({ page, request }) => {
  const token = await getAuthToken(request, 'admin')
  const { organizationId, tenantId } = getTokenContext(token)
  const emailId = randomUUID()
  const proposalId = randomUUID()
  const actionIds = Array.from({ length: 7 }, () => randomUUID())
  const scope = [organizationId, tenantId]

  const parsed = parseInboundEmail({
    from: 'Forwarder User <forwarder@acme.test>',
    to: 'Inbox Ops <ops@acme.test>',
    subject: 'Fwd: Customer order inquiry 022',
    text: [
      'Please review this forwarded email.',
      '',
      '---------- Forwarded message ----------',
      'PRE_HEADER_MARKER_022',
      'From: External Buyer <buyer@outside.test>',
      'To: Sales Team <sales@acme.test>',
      'CC: Compliance Team <audit@acme.test>',
      'Date: Mon, 15 Jun 2026 10:00:00 +0000',
      'Subject: INNER_SUBJECT_MARKER_022',
      '',
      'Kindly see the details below.',
      '',
      'On Jun 14, 2026, SEPARATOR_MARKER_022 wrote:',
      '> Earlier quoted thread message 022.',
    ].join('\n'),
  })

  const actions = [
    {
      id: actionIds[0],
      sortOrder: 0,
      actionType: 'update_order',
      description: 'Add a thank-you note to the order',
      payload: {
        orderNumber: 'ORD-022',
        quantityChanges: [
          { lineItemName: 'Precision Valve 022', oldQuantity: '317', newQuantity: '500' },
        ],
        deliveryDateChange: { oldDate: '2026-02-02', newDate: '2026-09-20' },
        noteAdditions: ['Hidden order note 022'],
      },
    },
    {
      id: actionIds[1],
      sortOrder: 1,
      actionType: 'create_order',
      description: 'Standard customer order 022',
      payload: {
        customerName: 'Acme Buyer 022',
        customerEmail: 'buyer@outside.test',
        customerReference: 'PO-REF-022',
        currencyCode: 'USD',
        requestedDeliveryDate: '2026-10-01',
        notes: 'Special shipping instructions 022',
        shippingAddress: {
          line1: '742 Harbor Way',
          city: 'Gdansk',
          postalCode: '80-001',
          country: 'PL',
        },
        billingAddress: {
          line1: '10 Finance Plaza',
          city: 'Warsaw',
          postalCode: '00-001',
          country: 'PL',
        },
        lineItems: [
          {
            productName: 'Industrial Pump 022',
            description: 'Custom pump line description 022',
            sku: 'PUMP-022',
            quantity: '4',
            unitPrice: '250',
          },
        ],
      },
    },
    {
      id: actionIds[2],
      sortOrder: 2,
      actionType: 'update_shipment',
      description: 'Routine shipment notice',
      payload: {
        orderNumber: 'ORD-SHP-022',
        shipmentNumber: 'SHP-022',
        statusLabel: 'In Transit',
        carrierName: 'Baltic Express 022',
        trackingNumbers: ['TRK-022-AAA'],
        shippedAt: '2026-06-15',
        deliveredAt: '2026-06-18',
        notes: 'Dock delivery note 022',
      },
    },
    {
      id: actionIds[3],
      sortOrder: 3,
      actionType: 'log_activity',
      description: 'Brief touchpoint note',
      payload: {
        contactType: 'person',
        contactName: 'Marek Activity 022',
        activityType: 'call',
        subject: 'Activity Subject 022',
        body: 'Activity body text 022',
      },
    },
    {
      id: actionIds[4],
      sortOrder: 4,
      actionType: 'link_contact',
      description: 'Match sender profile',
      payload: {
        emailAddress: 'linked022@outside.test',
        contactId: '00000000-0000-4000-8000-000000000022',
        contactType: 'company',
        contactName: 'Linked Corp 022',
      },
    },
    {
      id: actionIds[5],
      sortOrder: 5,
      actionType: 'create_contact',
      description: 'New contact suggestion',
      payload: {
        type: 'person',
        name: 'Anna Contact 022',
        email: 'anna022@outside.test',
        phone: '+48 500 022 022',
        companyName: 'Nordic Trading 022',
        role: 'Operations Lead 022',
      },
    },
    {
      id: actionIds[6],
      sortOrder: 6,
      actionType: 'create_product',
      description: 'Create catalog item',
      payload: {
        title: 'Titanium Seal 022',
        sku: 'SEAL-022',
        unitPrice: '95',
        currencyCode: 'EUR',
        kind: 'product',
        description: 'Product catalog description 022',
      },
    },
  ]

  await withClient(async (client) => {
    try {
      await client.query(
        `insert into inbox_emails
           (organization_id, tenant_id, id, forwarded_by_address, forwarded_by_name, to_address, subject, raw_text, cleaned_text, thread_messages, received_at, status, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::json, now(), 'processed', now(), now())`,
        [
          ...scope,
          emailId,
          parsed.from.email,
          parsed.from.name ?? null,
          parsed.to[0]?.email ?? 'ops@acme.test',
          parsed.subject,
          parsed.rawText,
          parsed.cleanedText,
          JSON.stringify(parsed.threadMessages),
        ],
      )
      await client.query(
        `insert into inbox_proposals
           (organization_id, tenant_id, id, inbox_email_id, summary, participants, confidence, status, working_language, created_at, updated_at)
         values ($1, $2, $3, $4, 'Proposal summary 022', '[]', 0.95, 'pending', 'en', now(), now())`,
        [...scope, proposalId, emailId],
      )
      for (const action of actions) {
        await client.query(
          `insert into inbox_proposal_actions
             (organization_id, tenant_id, id, proposal_id, sort_order, action_type, description, payload, status, confidence, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8::json, 'pending', 0.95, now(), now())`,
          [...scope, action.id, proposalId, action.sortOrder, action.actionType, action.description, JSON.stringify(action.payload)],
        )
      }

      await login(page, 'admin')
      await page.goto(`/backend/inbox-ops/proposals/${proposalId}`)

      // Part 2: Forwarded thread subject, recipients, pre-header line, and separator line
      await expect(page.getByText('INNER_SUBJECT_MARKER_022', { exact: true })).toBeVisible()
      await expect(page.getByText('Sales Team <sales@acme.test>', { exact: true })).toBeVisible()
      await expect(page.getByText('Compliance Team <audit@acme.test>', { exact: true })).toBeVisible()
      await expect(page.getByText(/PRE_HEADER_MARKER_022/)).toBeVisible()
      await expect(page.getByText(/SEPARATOR_MARKER_022/)).toBeVisible()

      // Part 1: Model summary label and Changes to apply heading
      await expect(page.getByText('Model summary', { exact: true }).first()).toBeVisible()
      await expect(page.getByText('Changes to apply', { exact: true }).first()).toBeVisible()

      // update_order payload values visible; model oldQuantity & oldDate hidden
      await expect(page.getByText('ORD-022', { exact: true })).toBeVisible()
      await expect(page.getByText('Precision Valve 022', { exact: true })).toBeVisible()
      await expect(page.getByText('500', { exact: true })).toBeVisible()
      await expect(page.getByText('2026-09-20', { exact: true })).toBeVisible()
      await expect(page.getByText('Hidden order note 022', { exact: true })).toBeVisible()
      await expect(page.getByText('317', { exact: true })).toHaveCount(0)
      await expect(page.getByText('2026-02-02', { exact: true })).toHaveCount(0)

      // create_order addresses, customer reference, line description, notes
      await expect(page.getByText('PO-REF-022', { exact: true })).toBeVisible()
      await expect(page.getByText('742 Harbor Way, Gdansk, 80-001, PL', { exact: true })).toBeVisible()
      await expect(page.getByText('10 Finance Plaza, Warsaw, 00-001, PL', { exact: true })).toBeVisible()
      await expect(page.getByText('Custom pump line description 022', { exact: true })).toBeVisible()
      await expect(page.getByText('Special shipping instructions 022', { exact: true })).toBeVisible()

      // update_shipment, log_activity, link_contact, create_contact, create_product
      await expect(page.getByText('ORD-SHP-022', { exact: true })).toBeVisible()
      await expect(page.getByText('SHP-022', { exact: true })).toBeVisible()
      await expect(page.getByText('Baltic Express 022', { exact: true })).toBeVisible()
      await expect(page.getByText('TRK-022-AAA', { exact: true })).toBeVisible()
      await expect(page.getByText('Dock delivery note 022', { exact: true })).toBeVisible()
      await expect(page.getByText('Activity Subject 022', { exact: true })).toBeVisible()
      await expect(page.getByText('Activity body text 022', { exact: true })).toBeVisible()
      await expect(page.getByText('Linked Corp 022', { exact: true })).toBeVisible()
      await expect(page.getByText('00000000-0000-4000-8000-000000000022', { exact: true })).toBeVisible()
      await expect(page.getByText('Anna Contact 022', { exact: true })).toBeVisible()
      await expect(page.getByText('Operations Lead 022', { exact: true })).toBeVisible()
      await expect(page.getByText('Product catalog description 022', { exact: true })).toBeVisible()
    } finally {
      await client.query('delete from inbox_proposal_actions where organization_id = $1 and tenant_id = $2 and proposal_id = $3', [...scope, proposalId])
      await client.query('delete from inbox_proposals where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, proposalId])
      await client.query('delete from inbox_emails where organization_id = $1 and tenant_id = $2 and id = $3', [...scope, emailId])
    }
  })
})
