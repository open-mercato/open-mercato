import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteAttachmentIfExists, uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['attachments', 'auth'] }

const owners = [
  { collection: 'people', entityId: 'customers:customer_entity', otherCollection: 'companies' },
  { collection: 'companies', entityId: 'customers:customer_entity', otherCollection: 'people' },
  { collection: 'deals', entityId: 'customers:customer_deal', otherCollection: 'companies' },
] as const

test.describe('TC-CRM-12250: Customer attachment owner read permissions', () => {
  for (const { collection, entityId, otherCollection } of owners) {
    test(`${collection} attachments require the matching Customer read grant`, async ({ request }) => {
      const admin = await getAuthToken(request, 'superadmin')
      const { organizationId, tenantId } = getTokenContext(admin)
      const name = `attachment-owner-${randomUUID()}`
      const roleIds: string[] = []
      const userIds: string[] = []
      let ownerId: string | null = null
      let attachmentId: string | null = null

      const createReader = async (customerCollection: string) => {
        const roleId = await createRoleFixture(request, admin, { name: `${name}-${customerCollection}`, tenantId })
        roleIds.push(roleId)
        await setRoleAclFeatures(request, admin, {
          roleId,
          features: ['attachments.view', `customers.${customerCollection}.view`],
          organizations: [organizationId],
        })
        const email = `${name}-${customerCollection}@example.com`
        const password = `Fixture-${randomUUID()}-1!`
        const userId = await createUserFixture(request, admin, { email, password, organizationId, roles: [roleId] })
        userIds.push(userId)
        const token = await getAuthToken(request, email, password)
        expect(getTokenContext(token)).toEqual({ organizationId, tenantId })
        return token
      }

      try {
        if (collection === 'people') {
          ownerId = await createPersonFixture(request, admin, {
            firstName: 'Attachment', lastName: 'Fixture', displayName: name,
          })
        } else if (collection === 'companies') {
          ownerId = await createCompanyFixture(request, admin, name)
        } else {
          ownerId = await createDealFixture(request, admin, { title: name })
        }
        const buffer = await sharp({
          create: { width: 2, height: 2, channels: 3, background: '#537289' },
        }).png().toBuffer()
        const attachment = await uploadAttachmentFixture(request, admin, {
          entityId, recordId: ownerId, partitionCode: 'privateAttachments',
          fileName: `${name}.png`, mimeType: 'image/png', buffer,
        })
        attachmentId = attachment.id
        const allowed = await createReader(collection)
        const denied = await createReader(otherCollection)

        const paths = [
          { path: `/api/attachments/file/${attachmentId}`, rendered: false },
          { path: `/api/attachments/file/${attachmentId}?download=1`, rendered: false },
          { path: `/api/attachments/image/${attachmentId}?width=1`, rendered: true },
        ]
        await withCredentialIsolatedRequest(async (reader) => {
          for (const { path, rendered } of paths) {
            const response = await apiRequest(reader, 'GET', path, { token: allowed })
            expect(response.status(), path).toBe(200)
            expect(response.headers()['cache-control'], path).toBe('private, no-store')
            const bytes = await response.body()
            if (rendered) {
              expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 1, height: 1 })
            } else {
              expect(bytes, path).toEqual(buffer)
            }
          }
        })
        await withCredentialIsolatedRequest(async (reader) => {
          for (const { path } of paths) {
            const response = await apiRequest(reader, 'GET', path, { token: denied })
            expect(response.status(), path).toBe(404)
            expect(response.headers()['cache-control'], path).toBe('private, no-store')
            expect(response.headers()['content-type'], path).toContain('application/json')
          }
        })
      } finally {
        await deleteAttachmentIfExists(request, admin, attachmentId)
        await deleteEntityIfExists(request, admin, `/api/customers/${collection}`, ownerId)
        for (const userId of userIds) await deleteUserIfExists(request, admin, userId)
        for (const roleId of roleIds) await deleteRoleIfExists(request, admin, roleId)
      }
    })
  }
})
