import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createFreeMailSandbox,
  createSandboxOrganization,
  createSandboxUserToken,
  disposeFreeMailSandbox,
  freeMailDomainsRequest,
  type FreeMailDomainsBody,
} from './helpers/freeMailDomainsFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

test.describe('TC-CRM-FREEMAIL-002: free-mail domains settings ACL and organization isolation', () => {
  test('requires customers.settings.manage and keeps overrides per organization', async ({ request }) => {
    const marker = `tc-freemail-002-${randomUUID().slice(0, 8)}`
    const sandbox = createFreeMailSandbox()
    let rootToken: string | null = null
    try {
      rootToken = await getAuthToken(request, 'superadmin')
      const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
      const organizationA = await createSandboxOrganization(sandbox, { name: `${marker}-a`, tenantId })
      const organizationB = await createSandboxOrganization(sandbox, { name: `${marker}-b`, tenantId })
      const managerA = await createSandboxUserToken(request, sandbox, {
        rootToken,
        tenantId,
        organizationId: organizationA,
        email: `${marker}-manager-a@example.com`,
        features: ['customers.settings.manage'],
      })
      const managerB = await createSandboxUserToken(request, sandbox, {
        rootToken,
        tenantId,
        organizationId: organizationB,
        email: `${marker}-manager-b@example.com`,
        features: ['customers.settings.manage'],
      })
      const viewerA = await createSandboxUserToken(request, sandbox, {
        rootToken,
        tenantId,
        organizationId: organizationA,
        email: `${marker}-viewer-a@example.com`,
        features: ['customers.people.view'],
      })

      const forbiddenRead = await freeMailDomainsRequest(request, 'GET', viewerA)
      expect(forbiddenRead.status()).toBe(403)
      const forbiddenWrite = await freeMailDomainsRequest(request, 'PUT', viewerA, {
        data: { additional: ['viewer-mail.test'], excluded: [] },
      })
      expect(forbiddenWrite.status()).toBe(403)

      const saveA = await freeMailDomainsRequest(request, 'PUT', managerA, {
        data: { additional: ['org-a-only.test'], excluded: ['gmail.com'] },
      })
      expect(saveA.status(), await saveA.text()).toBe(200)
      const savedA = await readJsonSafe<FreeMailDomainsBody>(saveA)
      expect(savedA?.effective).toContain('org-a-only.test')

      const readB = await freeMailDomainsRequest(request, 'GET', managerB)
      expect(readB.status(), await readB.text()).toBe(200)
      const bodyB = await readJsonSafe<FreeMailDomainsBody>(readB)
      expect(bodyB?.additional).toEqual([])
      expect(bodyB?.excluded).toEqual([])
      expect(bodyB?.updatedAt).toBeNull()
      expect(bodyB?.effective).not.toContain('org-a-only.test')
      expect(bodyB?.effective).toContain('gmail.com')

      const readA = await readJsonSafe<FreeMailDomainsBody>(await freeMailDomainsRequest(request, 'GET', managerA))
      expect(readA?.additional).toEqual(['org-a-only.test'])
      expect(readA?.excluded).toEqual(['gmail.com'])
      expect(readA?.updatedAt).toBe(savedA?.updatedAt)

      const viewerAfterSave = await freeMailDomainsRequest(request, 'GET', viewerA)
      expect(viewerAfterSave.status()).toBe(403)
    } finally {
      await disposeFreeMailSandbox(request, sandbox, rootToken)
    }
  })
})
