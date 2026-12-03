import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  acceptPortalQuote,
  cleanupPortalFixtures,
  createCompany,
  createPerson,
  createPortalActor,
  createPortalFixtureRegistry,
  createPortalRole,
  getPortalQuote,
  listPortalQuoteIds,
  listPortalQuotes,
  objectToPortalQuote,
  PORTAL_QUOTES_ACCEPT,
  PORTAL_QUOTES_FULL_ACCESS,
  PORTAL_QUOTES_PATH,
  PORTAL_QUOTES_VIEW,
  portalQuotePath,
  readConvertActionLog,
  readPersonProfileId,
  readPortalVisitRow,
  readStoredViewerLabel,
  sendQuoteLinkTarget,
  setQuoteContact,
  setQuoteRecipientEmail,
  startPortalVisit,
  startPortalVisitOk,
} from './helpers/portalQuotes'
import {
  createQuoteWithLines,
  createTrackedQuote,
  createVisitorRequest,
  discardVisit,
  existingVisitIds,
  listQuoteViewsOk,
  markQuoteSent,
  objectToQuote,
  pulseVisit,
  readBody,
  readObjectionRows,
  readVisitRowById,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'customer_accounts', 'portal'] }

/**
 * TC-SALES-QV-010: portal quote API (`/api/sales/portal/quotes/**`).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Phase 3, Portal quote visibility,
 * Shared acceptance)
 *
 * Covers: a person-customer quote is visible to that person's portal user; a company quote whose
 * contact is the user's person profile is visible; a company quote addressed to a colleague, or with
 * no contact, is hidden (404 on detail, absent from the list); another customer's quote 404; an
 * unsent quote is hidden; a backoffice company quote without a contact sent to the user's e-mail is
 * visible to that user and hidden from a colleague; 401 without a session; 403 without
 * `portal.quotes.view`; accept requires `portal.quotes.accept`; a portal start records
 * `channel=portal` with the viewer label (stored encrypted); another portal user cannot pulse or
 * discard the visit without its secret; a portal objection stops portal starts for that user only;
 * a public-link objection makes portal start answer 204 and `objected: true` and deletes a portal
 * visit opened just before; a portal accept creates the order, the quote then answers 404 (list,
 * detail and a repeat accept) and the conversion's action log carries `acceptance.via = 'portal'`.
 */
test.describe('TC-SALES-QV-010: portal quote API', () => {
  test('visibility: addressed to me, never to colleagues or other customers', async ({ request }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const registry = createPortalFixtureRegistry()
    try {
      const roleId = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const company = await createCompany(request, adminToken, registry, 'Visibility A')
      const otherCompany = await createCompany(request, adminToken, registry, 'Visibility B')
      const person = await createPerson(request, adminToken, registry, { label: 'Buyer', companyEntityId: company })
      const colleaguePerson = await createPerson(request, adminToken, registry, { label: 'Colleague', companyEntityId: company })
      const buyer = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId,
        customerEntityId: company,
        personEntityId: person,
        label: 'Buyer',
      })
      const colleague = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId,
        customerEntityId: company,
        personEntityId: colleaguePerson,
        label: 'Colleague',
      })

      const newQuote = async (customerEntityId: string): Promise<string> => {
        const quoteId = await createQuoteWithLines(request, adminToken, { data: { customerEntityId } })
        registry.quoteIds.push(quoteId)
        return quoteId
      }
      const personQuote = await newQuote(person)
      await markQuoteSent(personQuote)
      const contactQuote = await newQuote(company)
      await setQuoteContact(contactQuote, await readPersonProfileId(person))
      await markQuoteSent(contactQuote)
      const colleagueQuote = await newQuote(company)
      await setQuoteContact(colleagueQuote, await readPersonProfileId(colleaguePerson))
      await markQuoteSent(colleagueQuote)
      const noContactQuote = await newQuote(company)
      await markQuoteSent(noContactQuote)
      const otherCustomerQuote = await newQuote(otherCompany)
      await markQuoteSent(otherCustomerQuote)
      const unsentQuote = await newQuote(person)
      await markQuoteSent(unsentQuote, { sent: false })
      const sentToBuyerQuote = await newQuote(company)
      await setQuoteRecipientEmail(request, adminToken, sentToBuyerQuote, buyer.email)
      await sendQuoteLinkTarget(request, adminToken, sentToBuyerQuote)

      const buyerList = await listPortalQuoteIds(request, buyer.session)
      for (const visible of [personQuote, contactQuote, sentToBuyerQuote]) {
        expect(buyerList, `quote ${visible} is addressed to the buyer`).toContain(visible)
        const detail = await getPortalQuote(request, buyer.session, visible)
        expect(detail.status, `detail of ${visible} for the buyer`).toBe(200)
        expect(detail.body.id).toBe(visible)
        expect(detail.body.canAccept, 'a sent, unexpired quote with portal.quotes.accept').toBe(true)
        expect(detail.body.viewTracking, 'the portal detail carries the tracking block').toBeTruthy()
      }
      for (const hidden of [colleagueQuote, noContactQuote, otherCustomerQuote, unsentQuote]) {
        expect(buyerList, `quote ${hidden} is not addressed to the buyer`).not.toContain(hidden)
        expect((await getPortalQuote(request, buyer.session, hidden)).status, `detail of ${hidden} for the buyer`).toBe(404)
      }

      const colleagueList = await listPortalQuoteIds(request, colleague.session)
      expect(colleagueList, 'the colleague sees the quote addressed to them').toContain(colleagueQuote)
      for (const hidden of [personQuote, contactQuote, sentToBuyerQuote, noContactQuote]) {
        expect(colleagueList, `the colleague does not see ${hidden}`).not.toContain(hidden)
        expect((await getPortalQuote(request, colleague.session, hidden)).status).toBe(404)
      }

      const listed = await listPortalQuotes(request, buyer.session)
      const item = listed.body.items.find((entry) => entry.id === personQuote)
      expect(item, 'the list item of the person quote').toBeTruthy()
      expect(item).toMatchObject({ status: 'sent', isExpired: false })
      expect(typeof item?.quoteNumber).toBe('string')
      expect(typeof item?.currencyCode).toBe('string')
      expect(item?.sentAt, 'sent quotes carry sentAt').toBeTruthy()
      const sentTimes = listed.body.items.map((entry) => Date.parse(entry.sentAt ?? ''))
      expect([...sentTimes].sort((left, right) => right - left), 'ordered by sent_at desc').toEqual(sentTimes)
    } finally {
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })

  test('authentication and portal features', async ({ request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const registry = createPortalFixtureRegistry()
    try {
      const viewOnlyRole = await createPortalRole(request, adminToken, registry, [PORTAL_QUOTES_VIEW])
      const noQuotesRole = await createPortalRole(request, adminToken, registry, ['portal.account.manage'])
      const fullAccessRole = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const person = await createPerson(request, adminToken, registry, { label: 'Features' })
      const viewer = await createPortalActor(request, adminToken, registry, { tenantId, roleId: viewOnlyRole, personEntityId: person })
      const outsider = await createPortalActor(request, adminToken, registry, { tenantId, roleId: noQuotesRole })
      const acceptor = await createPortalActor(request, adminToken, registry, { tenantId, roleId: fullAccessRole, personEntityId: person })
      const quoteId = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: person } })
      registry.quoteIds.push(quoteId)
      await markQuoteSent(quoteId)

      expect((await listPortalQuotes(request, null)).status, 'list without a session').toBe(401)
      expect((await getPortalQuote(request, null, quoteId)).status, 'detail without a session').toBe(401)
      expect((await acceptPortalQuote(request, null, quoteId)).status, 'accept without a session').toBe(401)
      expect((await startPortalVisit(request, null, quoteId)).status(), 'start without a session').toBe(401)
      expect((await objectToPortalQuote(request, null, quoteId)).status(), 'objection without a session').toBe(401)

      expect((await listPortalQuotes(request, outsider.session)).status, 'list without portal.quotes.view').toBe(403)
      expect((await getPortalQuote(request, outsider.session, quoteId)).status, 'detail without portal.quotes.view').toBe(403)

      const viewerDetail = await getPortalQuote(request, viewer.session, quoteId)
      expect(viewerDetail.status).toBe(200)
      expect(viewerDetail.body.canAccept, `canAccept needs ${PORTAL_QUOTES_ACCEPT}`).toBe(false)
      expect((await acceptPortalQuote(request, viewer.session, quoteId)).status, 'accept without portal.quotes.accept').toBe(403)
      expect((await getPortalQuote(request, viewer.session, quoteId)).status, 'the refused accept left the quote').toBe(200)

      const crossSite = await request.post(portalQuotePath(quoteId, 'accept'), {
        headers: { Cookie: acceptor.session.cookieHeader, 'Sec-Fetch-Site': 'cross-site' },
        data: {},
      })
      expect(crossSite.status(), 'a cross-site accept by a user who may accept is refused').toBe(403)
      const afterCrossSite = await getPortalQuote(request, acceptor.session, quoteId)
      expect(afterCrossSite.status, 'the refused cross-site accept left the quote').toBe(200)
      expect(afterCrossSite.body.canAccept, 'the quote can still be accepted').toBe(true)

      const oversized = await request.get(`${PORTAL_QUOTES_PATH}?pageSize=51`, { headers: { Cookie: viewer.session.cookieHeader } })
      expect(oversized.status(), 'pageSize is capped at 50').toBe(400)
    } finally {
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })

  test('portal visits, objections and the public-link objection', async ({ request, browser }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const registry = createPortalFixtureRegistry()
    const visitor = await createVisitorRequest(browser)
    try {
      const roleId = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const company = await createCompany(request, adminToken, registry, 'Tracking')
      const person = await createPerson(request, adminToken, registry, { label: 'Tracked', companyEntityId: company })
      const buyer = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId,
        customerEntityId: company,
        personEntityId: person,
        label: 'Tracked buyer',
      })
      const purchaser = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId,
        customerEntityId: company,
        label: 'Purchaser',
      })

      const sharedQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: company } })
      registry.quoteIds.push(sharedQuote)
      await setQuoteContact(sharedQuote, await readPersonProfileId(person))
      await setQuoteRecipientEmail(request, adminToken, sharedQuote, purchaser.email)
      await sendQuoteLinkTarget(request, adminToken, sharedQuote)
      const personTracked = await createTrackedQuote(request, adminToken, { data: { customerEntityId: person } })
      registry.quoteIds.push(personTracked.quoteId)

      expect((await startPortalVisit(visitor, buyer.session, sharedQuote)).status(), 'mode off records nothing').toBe(204)

      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        expect(await listPortalQuoteIds(request, buyer.session), 'the contact branch').toContain(sharedQuote)
        expect(await listPortalQuoteIds(request, purchaser.session), 'the sent_to_email_hash branch').toContain(sharedQuote)

        const visit = await startPortalVisitOk(visitor, buyer.session, sharedQuote, { activeSeconds: 5, tabSeconds: 8, maxScrollPercent: 20 })
        const row = await readPortalVisitRow(visit.viewId)
        expect(row).toMatchObject({
          channel: 'portal',
          customer_user_id: buyer.id,
          viewer_person_entity_id: person,
        })
        const storedLabel = await readStoredViewerLabel(visit.viewId)
        expect(storedLabel, 'the viewer label is stored').toBeTruthy()
        if (isTenantDataEncryptionEnabled()) {
          expect(storedLabel, 'viewer_label is not stored in plaintext').not.toBe(buyer.displayName)
          expect(isEncryptedPayloadShape(storedLabel), 'viewer_label is ciphertext at rest').toBe(true)
        }
        const views = await listQuoteViewsOk(request, adminToken, 'quote', sharedQuote)
        const listedVisit = views.items.find((entry) => entry.id === visit.viewId)
        expect(listedVisit, 'the seller lists the portal visit').toMatchObject({
          channel: 'portal',
          viewerLabel: buyer.displayName,
        })

        const wrongSecret = 'x'.repeat(visit.secret.length)
        const foreignPulse = await pulseVisit(visitor, visit.viewId, {
          secret: wrongSecret,
          activeSeconds: 600,
          tabSeconds: 600,
          maxScrollPercent: 100,
        })
        expect(foreignPulse.status()).toBe(200)
        expect((await readBody<{ accepted?: boolean }>(foreignPulse)).accepted, 'a pulse without the secret is refused').toBe(false)
        expect((await discardVisit(visitor, visit.viewId, wrongSecret)).status(), 'discard without the secret is a no-op').toBe(204)
        const untouched = await readVisitRowById(visit.viewId)
        expect(untouched, 'the visit survives the foreign discard').toBeTruthy()
        expect(untouched?.active_seconds, 'the foreign pulse added no time').toBe(5)
        expect(await readObjectionRows(sharedQuote), 'the foreign discard stored no objection').toHaveLength(0)

        expect((await objectToPortalQuote(visitor, buyer.session, sharedQuote)).status(), 'portal objection').toBe(204)
        expect(await existingVisitIds([visit.viewId]), 'the objection deletes the open portal visit').toHaveLength(0)
        expect(await readObjectionRows(sharedQuote)).toEqual([
          expect.objectContaining({ channel: 'portal', customer_user_id: buyer.id }),
        ])
        expect((await startPortalVisit(visitor, buyer.session, sharedQuote)).status(), 'the objecting user is not recorded').toBe(204)
        expect((await getPortalQuote(request, buyer.session, sharedQuote)).body.viewTracking?.objected).toBe(true)
        const purchaserVisit = await startPortalVisitOk(visitor, purchaser.session, sharedQuote)
        expect(purchaserVisit.viewId, 'another portal user is still recorded').toBeTruthy()
        expect((await getPortalQuote(request, purchaser.session, sharedQuote)).body.viewTracking?.objected).toBe(false)

        const openedBefore = await startPortalVisitOk(visitor, buyer.session, personTracked.quoteId)
        expect((await objectToQuote(visitor, personTracked.publicToken)).status(), 'public-link objection').toBe(204)
        expect(await existingVisitIds([openedBefore.viewId]), 'the public objection deletes the open portal visit').toHaveLength(0)
        expect((await startPortalVisit(visitor, buyer.session, personTracked.quoteId)).status(), 'portal start after a public objection').toBe(204)
        expect((await getPortalQuote(request, buyer.session, personTracked.quoteId)).body.viewTracking?.objected).toBe(true)
      })
    } finally {
      await visitor.dispose()
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })

  test('portal accept converts the quote once', async ({ request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const registry = createPortalFixtureRegistry()
    try {
      const roleId = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const person = await createPerson(request, adminToken, registry, { label: 'Acceptor' })
      const buyer = await createPortalActor(request, adminToken, registry, { tenantId, roleId, personEntityId: person })
      const quoteId = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: person } })
      registry.quoteIds.push(quoteId)
      await markQuoteSent(quoteId)

      const accepted = await acceptPortalQuote(request, buyer.session, quoteId)
      expect(accepted.status, `portal accept: ${JSON.stringify(accepted.body)}`).toBe(200)
      const orderId = accepted.body.orderId ?? null
      expect(orderId, 'the accept returns the order id').toBeTruthy()
      registry.orderIds.push(orderId!)
      expect(typeof accepted.body.orderNumber).toBe('string')

      const order = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId!)}`, { token: adminToken })
      expect(order.status()).toBe(200)
      const orderItems = (await readBody<{ items?: Array<{ id?: string; orderNumber?: string }> }>(order)).items ?? []
      expect(orderItems.map((entry) => entry.id), 'the order exists').toEqual([orderId])
      expect(orderItems[0]?.orderNumber).toBe(accepted.body.orderNumber)

      expect(await listPortalQuoteIds(request, buyer.session), 'an accepted quote leaves the portal list').not.toContain(quoteId)
      expect((await getPortalQuote(request, buyer.session, quoteId)).status, 'an accepted quote answers 404').toBe(404)
      expect((await acceptPortalQuote(request, buyer.session, quoteId)).status, 'a repeat accept answers 404').toBe(404)

      const log = await readConvertActionLog(orderId!)
      expect(log.state, 'the conversion writes an action log for the order').not.toBe('missing')
      if (log.state !== 'missing') {
        expect(log.actorUserId, 'the portal path runs the convert command without staff auth').toBeNull()
      }
      if (log.state === 'readable') {
        expect(log.acceptance, 'payload.acceptance in the unwrapped command payload').toEqual({
          via: 'portal',
          customerUserId: buyer.id,
        })
      } else {
        test.info().annotations.push({
          type: 'coverage-gap',
          description: 'action_logs.command_payload is encrypted at rest; acceptance.via is covered by the convert command unit test',
        })
      }
    } finally {
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })
})
