import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createShipment, sendWebhook } from '@open-mercato/core/modules/shipping_carriers/__integration__/helpers/fixtures'
import {
  deleteCarrierShipmentInDb,
  deleteCarrierWebhookClaimsInDb,
} from '@open-mercato/core/modules/shipping_carriers/__integration__/helpers/db'
import {
  cancelThenDeleteClaimIfPossible,
  cleanupReceivingClaimFixture,
  createClaimFixture,
  readClaim,
  readClaimEvents,
  submitAndExpect,
  transitionAndExpect,
  transitionClaim,
  uniqueLabel,
  type ClaimItem,
} from './helpers'

export const integrationMeta = {
  dependsOnModules: ['shipping_carriers'],
}

async function createApprovedReturnClaimWithTracking(
  request: APIRequestContext,
  token: string,
  stamp: string,
  trackingNumber: string,
  moveToAwaitingReturn: boolean,
): Promise<ClaimItem> {
  let claim = await createClaimFixture(request, token, {
    claimType: 'return',
    customerName: `QA WC Return Delivered ${stamp}`,
    reasonCode: 'damaged',
    currencyCode: 'USD',
  })
  claim = await submitAndExpect(request, token, claim)
  claim = await transitionAndExpect(request, token, claim, 'in_review')
  claim = await transitionAndExpect(request, token, claim, 'approved')

  const labelResponse = await apiRequest(request, 'POST', '/api/warranty_claims/return-label', {
    token,
    data: {
      claimId: claim.id,
      manual: true,
      labelUrl: `https://labels.test.invalid/${stamp}.pdf`,
      trackingNumber,
      carrier: 'mock_carrier',
      updatedAt: claim.updatedAt,
    },
  })
  const labelBody = await readJsonSafe<{ status?: string }>(labelResponse)
  expect(labelResponse.status(), `manual return label should return 200: ${JSON.stringify(labelBody)}`).toBe(200)

  claim = await readClaim(request, token, claim.id!)
  if (moveToAwaitingReturn && claim.status !== 'awaiting_return') {
    claim = await transitionAndExpect(request, token, claim, 'awaiting_return')
  }
  return claim
}

function withInnerSpaceAndLowercase(trackingNumber: string): string {
  const lower = trackingNumber.toLowerCase()
  const midpoint = Math.min(4, Math.floor(lower.length / 2))
  return `${lower.slice(0, midpoint)} ${lower.slice(midpoint)}`
}

async function deliverAndDrain(
  request: APIRequestContext,
  carrierShipmentId: string,
  eventId: string,
): Promise<void> {
  const webhook = await sendWebhook(request, 'mock_carrier', {
    id: eventId,
    type: 'shipment.delivered',
    shipmentId: carrierShipmentId,
    data: { status: 'delivered' },
  })
  expect(webhook.status(), 'delivered webhook should be accepted').toBe(202)
  await drainIntegrationQueue('shipping-carriers-webhook')
  await drainIntegrationQueue('events')
}

/**
 * TC-WC-035: delivered carrier webhooks reconcile return warranty claims.
 *
 * Covers exact match, lowercase + inner whitespace normalization, shared
 * tracking numbers across two awaiting_return claims (internal timeline note),
 * late awaiting_return transition after delivery, and organization isolation.
 *
 * The standalone lane runs without managed workers, so the spec drains the
 * `shipping-carriers-webhook` queue and then the `events` queue.
 */
test.describe('TC-WC-035: return shipment delivery receives the warranty claim', () => {
  test('moves an awaiting_return claim to received when the carrier reports the return delivered', async ({ request }) => {
    test.setTimeout(60_000)
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-035-exact')
    let claimId: string | null = null
    let shipmentId: string | null = null
    const eventIds: string[] = []

    try {
      const shipment = await createShipment(request, adminToken, { providerKey: 'mock_carrier' })
      shipmentId = shipment.shipmentId
      expect(shipment.status).toBe('label_created')

      const claim = await createApprovedReturnClaimWithTracking(
        request,
        adminToken,
        stamp,
        shipment.trackingNumber,
        true,
      )
      claimId = claim.id

      const eventId = `tc-wc-035-exact-${stamp}`
      eventIds.push(eventId)
      await deliverAndDrain(request, shipment.carrierShipmentId, eventId)

      await expect
        .poll(async () => (await readClaim(request, adminToken, claim.id!)).status, {
          message: 'the delivered return shipment should receive the claim',
          timeout: 30_000,
        })
        .toBe('received')
    } finally {
      await cleanupReceivingClaimFixture(request, adminToken, claimId).catch(() => undefined)
      await deleteCarrierWebhookClaimsInDb(eventIds).catch(() => undefined)
      await deleteCarrierShipmentInDb(shipmentId).catch(() => undefined)
    }
  })

  test('matches return tracking numbers ignoring letter case and inner whitespace', async ({ request }) => {
    test.setTimeout(60_000)
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-035-norm')
    let claimId: string | null = null
    let shipmentId: string | null = null
    const eventIds: string[] = []

    try {
      const shipment = await createShipment(request, adminToken, { providerKey: 'mock_carrier' })
      shipmentId = shipment.shipmentId
      const variantTracking = withInnerSpaceAndLowercase(shipment.trackingNumber)

      const claim = await createApprovedReturnClaimWithTracking(
        request,
        adminToken,
        stamp,
        variantTracking,
        true,
      )
      claimId = claim.id

      const eventId = `tc-wc-035-norm-${stamp}`
      eventIds.push(eventId)
      await deliverAndDrain(request, shipment.carrierShipmentId, eventId)

      await expect
        .poll(async () => (await readClaim(request, adminToken, claim.id!)).status, {
          message: 'lowercase and inner-spaced tracking number should receive the claim',
          timeout: 30_000,
        })
        .toBe('received')
    } finally {
      await cleanupReceivingClaimFixture(request, adminToken, claimId).catch(() => undefined)
      await deleteCarrierWebhookClaimsInDb(eventIds).catch(() => undefined)
      await deleteCarrierShipmentInDb(shipmentId).catch(() => undefined)
    }
  })

  test('skips auto-receive and records an internal timeline event when two awaiting_return claims share the tracking number', async ({ request }) => {
    test.setTimeout(60_000)
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-035-shared')
    let claimOneId: string | null = null
    let claimTwoId: string | null = null
    let shipmentId: string | null = null
    const eventIds: string[] = []

    try {
      const shipment = await createShipment(request, adminToken, { providerKey: 'mock_carrier' })
      shipmentId = shipment.shipmentId

      const claimOne = await createApprovedReturnClaimWithTracking(
        request,
        adminToken,
        `${stamp}-1`,
        shipment.trackingNumber,
        true,
      )
      claimOneId = claimOne.id

      const claimTwo = await createApprovedReturnClaimWithTracking(
        request,
        adminToken,
        `${stamp}-2`,
        withInnerSpaceAndLowercase(shipment.trackingNumber),
        true,
      )
      claimTwoId = claimTwo.id

      const eventId = `tc-wc-035-shared-${stamp}`
      eventIds.push(eventId)
      await deliverAndDrain(request, shipment.carrierShipmentId, eventId)

      const claimOneNumber = claimOne.claimNumber
      const claimTwoNumber = claimTwo.claimNumber
      expect(claimOneNumber, 'first claim should expose a claimNumber').toBeTruthy()
      expect(claimTwoNumber, 'second claim should expose a claimNumber').toBeTruthy()
      for (const id of [claimOneId!, claimTwoId!]) {
        await expect
          .poll(async () => {
            const events = await readClaimEvents(request, adminToken, id)
            return events.filter(
              (event) =>
                event.kind === 'system'
                && event.visibility === 'internal'
                && (event.payload as { action?: string } | null)?.action === 'return_delivery_ambiguous',
            ).length
          }, {
            message: 'each ambiguous claim should record one return_delivery_ambiguous internal timeline event',
            timeout: 30_000,
          })
          .toBe(1)
        const events = await readClaimEvents(request, adminToken, id)
        const ambiguousEvents = events.filter(
          (event) =>
            event.kind === 'system'
            && event.visibility === 'internal'
            && (event.payload as { action?: string } | null)?.action === 'return_delivery_ambiguous',
        )
        expect(ambiguousEvents).toHaveLength(1)
        expect(ambiguousEvents[0].actorUserId ?? null).toBeNull()
        const payload = ambiguousEvents[0].payload as { trackingNumber?: string; claimNumbers?: string[] }
        expect(payload.trackingNumber).toBe(shipment.trackingNumber)
        expect(payload.claimNumbers).toEqual(expect.arrayContaining([claimOneNumber, claimTwoNumber]))
        const readback = await readClaim(request, adminToken, id)
        expect(readback.status).toBe('awaiting_return')
      }
    } finally {
      await cancelThenDeleteClaimIfPossible(request, adminToken, claimOneId).catch(() => undefined)
      await cancelThenDeleteClaimIfPossible(request, adminToken, claimTwoId).catch(() => undefined)
      await deleteCarrierWebhookClaimsInDb(eventIds).catch(() => undefined)
      await deleteCarrierShipmentInDb(shipmentId).catch(() => undefined)
    }
  })

  test('records a pre-awaiting timeline note on delivery and auto-receives once the claim moves to awaiting_return', async ({ request }) => {
    test.setTimeout(60_000)
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-035-late')
    let claimId: string | null = null
    let shipmentId: string | null = null
    const eventIds: string[] = []

    try {
      const shipment = await createShipment(request, adminToken, { providerKey: 'mock_carrier' })
      shipmentId = shipment.shipmentId

      let claim = await createApprovedReturnClaimWithTracking(
        request,
        adminToken,
        stamp,
        withInnerSpaceAndLowercase(shipment.trackingNumber),
        false,
      )
      claimId = claim.id

      const eventId = `tc-wc-035-late-${stamp}`
      eventIds.push(eventId)
      await deliverAndDrain(request, shipment.carrierShipmentId, eventId)

      await expect
        .poll(async () => {
          const events = await readClaimEvents(request, adminToken, claim.id!)
          return events.some(
            (event) =>
              event.kind === 'system'
              && event.visibility === 'internal'
              && (event.payload as { action?: string; claimStatus?: string } | null)?.action === 'return_delivery_not_applied'
              && (event.payload as { claimStatus?: string } | null)?.claimStatus === 'approved',
          )
        }, {
          message: 'an approved claim should record why the delivered shipment was not applied yet',
          timeout: 30_000,
        })
        .toBe(true)
      expect((await readClaim(request, adminToken, claim.id!)).status).toBe('approved')

      const beforeEvents = await readClaimEvents(request, adminToken, claim.id!)
      claim = await readClaim(request, adminToken, claim.id!)
      const awaitingResponse = await transitionClaim(
        request,
        adminToken,
        { id: claim.id!, toStatus: 'awaiting_return' },
        claim.updatedAt,
      )
      expect(awaitingResponse.status(), 'transition to awaiting_return should return 200').toBe(200)
      await drainIntegrationQueue('events')

      await expect
        .poll(async () => (await readClaim(request, adminToken, claim.id!)).status, {
          message: 'moving the claim to awaiting_return after delivery should auto-receive it',
          timeout: 30_000,
        })
        .toBe('received')

      const afterEvents = await readClaimEvents(request, adminToken, claim.id!)
      expect(afterEvents.length, 'transition and auto-receive should append timeline events').toBeGreaterThan(beforeEvents.length)
      expect(
        afterEvents.some(
          (event) =>
            event.kind === 'status_changed'
            && (event.payload as { from?: string; to?: string } | null)?.from === 'approved'
            && (event.payload as { to?: string } | null)?.to === 'awaiting_return',
        ),
        'timeline should include status_changed event to awaiting_return',
      ).toBe(true)
      expect(
        afterEvents.some(
          (event) =>
            event.kind === 'status_changed'
            && (event.payload as { from?: string; to?: string; systemNote?: string } | null)?.from === 'awaiting_return'
            && (event.payload as { to?: string } | null)?.to === 'received'
            && (event.payload as { systemNote?: string } | null)?.systemNote === 'warranty_claims.timeline.autoReceivedFromTracking',
        ),
        'timeline should include auto-received status_changed event',
      ).toBe(true)
    } finally {
      await cleanupReceivingClaimFixture(request, adminToken, claimId).catch(() => undefined)
      await deleteCarrierWebhookClaimsInDb(eventIds).catch(() => undefined)
      await deleteCarrierShipmentInDb(shipmentId).catch(() => undefined)
    }
  })

  test('does not match or collide with another organization claim sharing the same tracking number', async ({ request }) => {
    test.setTimeout(90_000)
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(adminToken)
    const stamp = uniqueLabel('tc-wc-035-org')
    const orgBEmail = `${stamp}@test.invalid`
    const orgBPassword = 'QaValid1!Pass'

    let orgAClaimId: string | null = null
    let orgBClaimId: string | null = null
    let orgBId: string | null = null
    let orgBRoleId: string | null = null
    let orgBUserId: string | null = null
    let orgBToken: string | null = null
    let shipmentId: string | null = null
    const eventIds: string[] = []

    try {
      const shipment = await createShipment(request, adminToken, { providerKey: 'mock_carrier' })
      shipmentId = shipment.shipmentId

      orgBId = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA WC Return Org B ${stamp}`,
      })
      orgBRoleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `QA WC Return Org B Role ${stamp}`,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRoleId,
        features: [
          'warranty_claims.claim.view',
          'warranty_claims.claim.create',
          'warranty_claims.claim.manage',
          'warranty_claims.claim.delete',
        ],
        organizations: [orgBId],
      })
      orgBUserId = await createUserFixture(request, superadminToken, {
        email: orgBEmail,
        password: orgBPassword,
        organizationId: orgBId,
        roles: [orgBRoleId],
        name: `QA WC Return Org B User ${stamp}`,
      })
      orgBToken = await getAuthToken(request, orgBEmail, orgBPassword)

      const orgAClaim = await createApprovedReturnClaimWithTracking(
        request,
        adminToken,
        `${stamp}-a`,
        shipment.trackingNumber,
        true,
      )
      orgAClaimId = orgAClaim.id

      const orgBClaim = await createApprovedReturnClaimWithTracking(
        request,
        orgBToken,
        `${stamp}-b`,
        withInnerSpaceAndLowercase(shipment.trackingNumber),
        true,
      )
      orgBClaimId = orgBClaim.id

      const eventId = `tc-wc-035-org-${stamp}`
      eventIds.push(eventId)
      await deliverAndDrain(request, shipment.carrierShipmentId, eventId)

      await expect
        .poll(async () => (await readClaim(request, adminToken, orgAClaimId!)).status, {
          message: 'org-A claim should be auto-received without colliding with org-B claim',
          timeout: 30_000,
        })
        .toBe('received')

      expect((await readClaim(request, orgBToken, orgBClaimId!)).status).toBe('awaiting_return')
      const orgBEvents = await readClaimEvents(request, orgBToken, orgBClaimId!)
      expect(
        orgBEvents.some(
          (event) =>
            (event.payload as { action?: string } | null)?.action === 'return_delivery_ambiguous'
            || (event.payload as { action?: string } | null)?.action === 'return_delivery_not_applied',
        ),
      ).toBe(false)
    } finally {
      await cleanupReceivingClaimFixture(request, adminToken, orgAClaimId).catch(() => undefined)
      if (orgBToken) {
        await cancelThenDeleteClaimIfPossible(request, orgBToken, orgBClaimId).catch(() => undefined)
      }
      await deleteCarrierWebhookClaimsInDb(eventIds).catch(() => undefined)
      await deleteCarrierShipmentInDb(shipmentId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, orgBUserId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, orgBRoleId).catch(() => undefined)
      await deleteOrganizationIfExists(request, superadminToken, orgBId).catch(() => undefined)
    }
  })
})
