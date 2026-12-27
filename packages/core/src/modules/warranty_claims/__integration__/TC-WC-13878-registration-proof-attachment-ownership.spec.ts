import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { readAttachmentRowInDb } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteWarrantyRegistrationIfExists,
  readWarrantyRegistration,
  uniqueLabel,
  updateWarrantyRegistration,
} from './helpers'

export const integrationMeta = { dependsOnModules: ['warranty_claims', 'attachments'] }

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * TC-WC-13878:
 * Verifies proofAttachmentId authorization on POST and PUT /api/warranty_claims/registrations:
 * - Refuses attachments from another organization (403).
 * - Refuses attachments belonging to another entity type (e.g. attachments:library) (403).
 * - Refuses another user's registration upload (403).
 * - Allows caller's own warranty_claims:warranty_claim_registration upload on POST and
 *   registration-owned proof attachment on PUT.
 */
test('TC-WC-13878: warranty registrations validate proofAttachmentId ownership and scope', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId: orgAId } = getTokenContext(superadminToken)
  const stamp = uniqueLabel('tc-wc-13878')
  const suffix = randomUUID().slice(0, 8)
  const staffEmail = `qa-wc-13878-${suffix}@acme.test`
  const staffPassword = `SecretWc13878!${suffix}`

  let orgBId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  let foreignOrgAttId: string | null = null
  let wrongEntityAttId: string | null = null
  let otherUserRegAttId: string | null = null
  let ownDraftAttId: string | null = null
  let regOwnedAttId: string | null = null
  let registrationId: string | null = null

  try {
    orgBId = await createOrganizationFixture(request, superadminToken, {
      name: `QA Org B WC 13878 ${suffix}`,
    })
    roleId = await createRoleFixture(request, superadminToken, {
      name: `qa-wc-13878-${suffix}`,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: [
        'warranty_claims.registration.view',
        'warranty_claims.registration.manage',
        'attachments.view',
        'attachments.manage',
      ],
      organizations: [orgAId],
    })
    userId = await createUserFixture(request, superadminToken, {
      email: staffEmail,
      password: staffPassword,
      organizationId: orgAId,
      roles: [roleId],
      name: `QA WC Staff 13878 ${suffix}`,
    })
    const staffToken = await getAuthToken(request, staffEmail, staffPassword)

    // 1. Foreign-org attachment in Org B
    foreignOrgAttId = (await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'warranty_claims:warranty_claim_registration',
      recordId: randomUUID(),
      fileName: `foreign-org-proof-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
      selectedOrgId: orgBId,
    })).id

    // 2. Wrong-entity attachment in Org A
    wrongEntityAttId = (await uploadAttachmentFixture(request, staffToken, {
      entityId: 'attachments:library',
      recordId: randomUUID(),
      fileName: `wrong-entity-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
    })).id

    // 3. Another user's (superadmin's) draft registration upload in Org A
    otherUserRegAttId = (await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'warranty_claims:warranty_claim_registration',
      recordId: randomUUID(),
      fileName: `other-user-proof-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
      selectedOrgId: orgAId,
    })).id

    // POST refusals
    for (const [label, badAttId] of [
      ['foreign-org attachment', foreignOrgAttId],
      ['wrong-entity attachment', wrongEntityAttId],
      ['other-user draft attachment', otherUserRegAttId],
    ] as const) {
      const res = await apiRequest(request, 'POST', '/api/warranty_claims/registrations', {
        token: staffToken,
        data: {
          serialNumber: `SER-BAD-${stamp}-${label.slice(0, 4)}`,
          productName: 'QA Product',
          proofAttachmentId: badAttId,
        },
      })
      expect(res.status(), `POST registration with ${label} must be refused`).toBe(403)
    }

    // Control POST: staff's own draft registration upload succeeds
    ownDraftAttId = (await uploadAttachmentFixture(request, staffToken, {
      entityId: 'warranty_claims:warranty_claim_registration',
      recordId: randomUUID(),
      fileName: `own-proof-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
    })).id

    const createdRes = await apiRequest(request, 'POST', '/api/warranty_claims/registrations', {
      token: staffToken,
      data: {
        serialNumber: `SER-OK-${stamp}`,
        productName: 'QA Registered Product',
        proofAttachmentId: ownDraftAttId,
      },
    })
    expect(createdRes.status(), 'POST registration with own proof attachment should succeed').toBe(201)
    const createdBody = await readJsonSafe<{ id?: string }>(createdRes)
    registrationId = expectId(createdBody?.id, 'registration create should return id')

    const reg = await readWarrantyRegistration(request, staffToken, registrationId)
    expect(reg.proofAttachmentId).toBe(ownDraftAttId)
    // Draft upload must be rebound to the created registration's id so GDPR export/erasure tracks it
    const reboundRow = await readAttachmentRowInDb(ownDraftAttId)
    expect(reboundRow?.record_id).toBe(registrationId)

    // A second registration cannot reuse an attachment already bound to the first registration
    const reuseRes = await apiRequest(request, 'POST', '/api/warranty_claims/registrations', {
      token: staffToken,
      data: {
        serialNumber: `SER-REUSE-${stamp}`,
        productName: 'QA Duplicate Proof Attempt',
        proofAttachmentId: ownDraftAttId,
      },
    })
    expect(reuseRes.status(), 'POST second registration reusing bound proof attachment must be refused').toBe(403)

    // PUT refusals: cannot swap proofAttachmentId to foreign-org or wrong-entity attachment
    for (const [label, badAttId] of [
      ['foreign-org attachment', foreignOrgAttId],
      ['wrong-entity attachment', wrongEntityAttId],
    ] as const) {
      const putBad = await updateWarrantyRegistration(
        request,
        staffToken,
        { id: registrationId, proofAttachmentId: badAttId },
        reg.updatedAt,
      )
      expect(putBad.status(), `PUT registration with ${label} must be refused`).toBe(403)
    }

    // Control PUT: attachment uploaded directly to this registration (even by another authorized user) succeeds
    regOwnedAttId = (await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'warranty_claims:warranty_claim_registration',
      recordId: registrationId,
      fileName: `reg-owned-proof-${suffix}.png`,
      mimeType: 'image/png',
      buffer: TINY_PNG,
      selectedOrgId: orgAId,
    })).id

    const putGood = await updateWarrantyRegistration(
      request,
      staffToken,
      { id: registrationId, proofAttachmentId: regOwnedAttId },
      reg.updatedAt,
    )
    expect(putGood.status(), 'PUT registration with registration-owned proof attachment should succeed').toBe(200)
    const updated = await readWarrantyRegistration(request, staffToken, registrationId)
    expect(updated.proofAttachmentId).toBe(regOwnedAttId)
  } finally {
    await deleteWarrantyRegistrationIfExists(request, superadminToken, registrationId)
    await deleteAttachmentIfExists(request, superadminToken, regOwnedAttId)
    await deleteAttachmentIfExists(request, superadminToken, ownDraftAttId)
    await deleteAttachmentIfExists(request, superadminToken, otherUserRegAttId)
    await deleteAttachmentIfExists(request, superadminToken, wrongEntityAttId)
    await deleteAttachmentIfExists(request, superadminToken, foreignOrgAttId, orgBId)
    await deleteUserIfExists(request, superadminToken, userId)
    await deleteRoleIfExists(request, superadminToken, roleId)
    await deleteOrganizationIfExists(request, superadminToken, orgBId)
  }
})
