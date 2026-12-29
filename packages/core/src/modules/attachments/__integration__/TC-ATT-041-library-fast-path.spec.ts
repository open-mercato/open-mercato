import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  ownerPolicyRequest,
  withAttachmentOwnerFixture,
  type OwnerAccessList,
} from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['documents', 'catalog', 'sales'] }

test('TC-ATT-041: library fast path and protected scan preserve exact totals, facets, org scope, and conservative cache headers', async ({ request }) => {
  const superadmin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
  const suffix = randomUUID().slice(0, 8)
  const cleanups: Array<() => Promise<unknown>> = []
  let failed = false

  try {
    // 1. Fresh isolated organizations with zero protected owner rows (exercises conditional SQL fast path end-to-end)
    const orgA = await createOrganizationFixture(request, superadmin, { tenantId, name: `QA library fast A ${suffix}` })
    cleanups.push(() => deleteOrganizationIfExists(request, superadmin, orgA))
    const orgB = await createOrganizationFixture(request, superadmin, { tenantId, name: `QA library fast B ${suffix}` })
    cleanups.push(() => deleteOrganizationIfExists(request, superadmin, orgB))

    const roleId = await createRoleFixture(request, superadmin, { tenantId, name: `QA library reader ${suffix}` })
    cleanups.push(() => deleteRoleIfExists(request, superadmin, roleId))
    await setRoleAclFeatures(request, superadmin, {
      roleId,
      features: ['attachments.view', 'attachments.manage', 'catalog.products.view'],
      organizations: [orgA, orgB],
    })

    const email = `qa-library-fast-${suffix}@example.test`
    const password = `Fast1!${randomUUID()}`
    const userId = await createUserFixture(request, superadmin, {
      email,
      password,
      organizationId: orgA,
      roles: [roleId],
      name: 'QA Library Reader',
    })
    cleanups.push(() => deleteUserIfExists(request, superadmin, userId))
    const userToken = await getAuthToken(request, email, password)

    const tagA1 = `fast-a1-${suffix}`
    const tagA2 = `fast-a2-${suffix}`
    const tagB = `fast-b-${suffix}`
    const tagInvoiceHidden = `invoice-hidden-${suffix}`

    const uploadInOrg = async (organizationId: string, token: string, input: {
      entityId: string
      fileName: string
      tags: string[]
      mimeType?: string
      buffer?: Buffer
    }) => {
      const uploaded = await withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.post('/api/attachments', {
          headers: {
            Authorization: `Bearer ${token}`,
            Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}`,
          },
          multipart: {
            entityId: input.entityId,
            recordId: randomUUID(),
            tags: JSON.stringify(input.tags),
            file: {
              name: input.fileName,
              mimeType: input.mimeType ?? 'text/plain',
              buffer: input.buffer ?? Buffer.from(`fixture-${input.fileName}`),
            },
          },
        })
        expect(res.status(), `upload ${input.fileName}`).toBe(200)
        return readJsonSafe<{ item?: { id?: string } }>(res)
      })
      const id = uploaded?.item?.id
      expect(id).toBeTruthy()
      cleanups.push(() =>
        withCredentialIsolatedRequest(async (isolated) => {
          const del = await isolated.delete(`/api/attachments?id=${encodeURIComponent(id!)}`, {
            headers: {
              Authorization: `Bearer ${superadmin}`,
              Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}`,
            },
          })
          expect([200, 404], `cleanup delete attachment ${id}`).toContain(del.status())
        }),
      )
      return id!
    }

    const fileA1 = await uploadInOrg(orgA, userToken, {
      entityId: 'attachments:library',
      fileName: `${suffix}-01-alpha.txt`,
      tags: [tagA1],
    })
    const fileA2 = await uploadInOrg(orgA, userToken, {
      entityId: 'attachments:library',
      fileName: `${suffix}-02-beta.txt`,
      tags: [tagA2],
    })
    // Parent-entity ACL denied row in orgA: user lacks sales.invoices.manage
    await uploadInOrg(orgA, superadmin, {
      entityId: 'sales:sales_invoice',
      fileName: `${suffix}-03-invoice.txt`,
      tags: [tagInvoiceHidden],
    })
    // Row in orgB: must stay isolated from orgA and appear when orgB is selected
    const fileB = await uploadInOrg(orgB, userToken, {
      entityId: 'attachments:library',
      fileName: `${suffix}-04-orgb.txt`,
      tags: [tagB],
    })

    const listInOrg = async (organizationId: string, query: string) =>
      ownerPolicyRequest<OwnerAccessList>('GET', `/api/attachments/library${query}`, userToken, undefined, 'Bearer', {
        Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}`,
      })

    // Unfiltered orgA: exact total=2, invoice hidden, orgB isolated, conservative Cache-Control preserved
    const orgAPage1 = await listInOrg(orgA, '?page=1&pageSize=1&sortField=fileName&sortDir=asc')
    expect(orgAPage1.status).toBe(200)
    expect(orgAPage1.headers['cache-control']).toBe('private, no-store')
    expect(orgAPage1.body?.total).toBe(2)
    expect(orgAPage1.body?.items.map((item) => item.id)).toEqual([fileA1])
    expect(orgAPage1.body?.availableTags).toEqual([tagA1, tagA2].sort())
    expect(orgAPage1.body?.availableTags).not.toContain(tagInvoiceHidden)
    expect(orgAPage1.body?.availableTags).not.toContain(tagB)

    const orgAPage2 = await listInOrg(orgA, '?page=2&pageSize=1&sortField=fileName&sortDir=asc')
    expect(orgAPage2.status).toBe(200)
    expect(orgAPage2.headers['cache-control']).toBe('private, no-store')
    expect(orgAPage2.body?.total).toBe(2)
    expect(orgAPage2.body?.items.map((item) => item.id)).toEqual([fileA2])

    // Filtered by tag in orgA: total narrows to 1 while availableTags keeps full authorized scope facets
    const orgAFiltered = await listInOrg(orgA, `?tags=${encodeURIComponent(tagA1)}`)
    expect(orgAFiltered.status).toBe(200)
    expect(orgAFiltered.headers['cache-control']).toBe('private, no-store')
    expect(orgAFiltered.body?.total).toBe(1)
    expect(orgAFiltered.body?.items.map((item) => item.id)).toEqual([fileA1])
    expect(orgAFiltered.body?.availableTags).toEqual([tagA1, tagA2].sort())

    // Non-superadmin switched to selected orgB (different from home orgA): sees only orgB's file
    const orgBList = await listInOrg(orgB, '?page=1&pageSize=25')
    expect(orgBList.status).toBe(200)
    expect(orgBList.headers['cache-control']).toBe('private, no-store')
    expect(orgBList.body?.total).toBe(1)
    expect(orgBList.body?.items.map((item) => item.id)).toEqual([fileB])
    expect(orgBList.body?.availableTags).toEqual([tagB])

    // Fractional page query rejects cleanly with 400 instead of 500
    const badPage = await listInOrg(orgA, '?page=1.5&pageSize=25')
    expect(badPage.status).toBe(400)

    // Superadmin single-org fast path sees all 3 files in orgA including invoice
    const superOrgA = await ownerPolicyRequest<OwnerAccessList>(
      'GET',
      '/api/attachments/library?page=1&pageSize=25',
      superadmin,
      undefined,
      'Bearer',
      { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${orgA}` },
    )
    expect(superOrgA.status).toBe(200)
    expect(superOrgA.headers['cache-control']).toBe('private, no-store')
    expect(superOrgA.body?.total).toBe(3)
    expect(superOrgA.body?.availableTags).toEqual([tagA1, tagA2, tagInvoiceHidden].sort())

    // Superadmin all-organizations view (no selected org) uses live scan and spans orgA + orgB
    const superAllOrgs = await ownerPolicyRequest<OwnerAccessList>(
      'GET',
      `/api/attachments/library?search=${encodeURIComponent(suffix)}&page=1&pageSize=25`,
      superadmin,
      undefined,
      'Bearer',
      { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=` },
    )
    expect(superAllOrgs.status).toBe(200)
    expect(superAllOrgs.headers['cache-control']).toBe('private, no-store')
    expect(superAllOrgs.body?.total).toBe(4)
    expect(superAllOrgs.body?.availableTags).toEqual(expect.arrayContaining([tagA1, tagA2, tagInvoiceHidden, tagB]))
  } catch (error) {
    failed = true
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    if (cleanupErrors.length > 0 && !failed) {
      throw new AggregateError(cleanupErrors, 'TC-ATT-041 fixture cleanup failed')
    }
  }

  // 2. Mixed owners + assignment-protected public image + foreign tenant/org isolation on protected scan path
  await withAttachmentOwnerFixture(request, async (fixture) => {
    const publicTag = `${fixture.prefix}-public`
    const libTag = `${fixture.prefix}-library`
    const deniedTag = `${fixture.prefix}-denied-doc`

    const libId = await fixture.upload(randomUUID(), 'library-plain', {
      entityId: 'attachments:library',
      tags: [libTag],
    })
    const deniedDocId = await fixture.upload(fixture.hidden, 'hidden-doc', {
      tags: [deniedTag],
    })
    const assignedDeniedId = await fixture.uploadPublicImage(fixture.hidden)
    const foreignOrg = await fixture.foreignCopy(libId, 'organization')
    const foreignTenant = await fixture.foreignCopy(libId, 'tenant')
    expect(foreignOrg.id).not.toBe(libId)
    expect(foreignTenant.id).not.toBe(libId)

    const prodFile = await uploadAttachmentFixture(request, fixture.admin, {
      entityId: 'catalog:catalog_product',
      recordId: randomUUID(),
      fileName: `${fixture.prefix}-product.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMwSpn2H4QZYAwASOwIrfM45AsAAAAASUVORK5CYII=',
        'base64',
      ),
      tags: [publicTag],
    })
    try {
      await setRoleAclFeatures(request, fixture.admin, {
        roleId: fixture.roleId,
        features: ['documents.view', 'attachments.view', 'catalog.products.view'],
      })
      const unsharedToken = await fixture.unshared.refreshToken()
      const mixed = await ownerPolicyRequest<OwnerAccessList>(
        'GET',
        `/api/attachments/library?search=${encodeURIComponent(fixture.prefix)}&pageSize=25`,
        unsharedToken,
      )
      expect(mixed.status).toBe(200)
      expect(mixed.headers['cache-control']).toBe('private, no-store')
      expect(mixed.body?.total).toBe(2)
      expect(mixed.body?.items.map((item) => item.id).sort()).toEqual([libId, prodFile.id].sort())
      expect(mixed.body?.items.map((item) => item.id)).not.toContain(deniedDocId)
      expect(mixed.body?.items.map((item) => item.id)).not.toContain(assignedDeniedId)
      expect(mixed.body?.availableTags).toContain(libTag)
      expect(mixed.body?.availableTags).toContain(publicTag)
      expect(mixed.body?.availableTags).not.toContain(deniedTag)
    } finally {
      await deleteAttachmentIfExists(request, fixture.admin, prodFile.id)
    }
  })
})
