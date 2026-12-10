import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  countCustomerSettingsRows,
  createFreeMailSandbox,
  createSandboxOrganization,
  createSandboxUserToken,
  disposeFreeMailSandbox,
  freeMailDomainsRequest,
  type FreeMailDomainsBody,
} from './helpers/freeMailDomainsFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

type FieldErrorBody = { error?: string; fieldErrors?: Record<string, string> }
type ConflictBody = { code?: string; currentUpdatedAt?: string; expectedUpdatedAt?: string }

test.describe('TC-CRM-FREEMAIL-001: free-mail domains settings API', () => {
  test('saves overrides on a fresh organization, validates entries and detects stale versions', async ({ request }) => {
    const marker = `tc-freemail-001-${randomUUID().slice(0, 8)}`
    const sandbox = createFreeMailSandbox()
    let rootToken: string | null = null
    try {
      rootToken = await getAuthToken(request, 'superadmin')
      const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
      const organizationId = await createSandboxOrganization(sandbox, { name: marker, tenantId })
      const token = await createSandboxUserToken(request, sandbox, {
        rootToken,
        tenantId,
        organizationId,
        email: `${marker}@example.com`,
        features: ['customers.settings.manage'],
      })
      expect(await countCustomerSettingsRows(organizationId)).toBe(0)

      const initialResponse = await freeMailDomainsRequest(request, 'GET', token)
      expect(initialResponse.status(), await initialResponse.text()).toBe(200)
      const initial = await readJsonSafe<FreeMailDomainsBody>(initialResponse)
      expect(initial?.updatedAt).toBeNull()
      expect(initial?.additional).toEqual([])
      expect(initial?.excluded).toEqual([])
      expect(initial?.defaults).toEqual(expect.arrayContaining(['gmail.com', 'outlook.com', 'wp.pl']))
      expect([...(initial?.effective ?? [])].sort()).toEqual([...(initial?.defaults ?? [])].sort())

      const firstSave = await freeMailDomainsRequest(request, 'PUT', token, {
        data: { additional: ['Example-Mail.test'], excluded: ['wp.pl'] },
      })
      expect(firstSave.status(), await firstSave.text()).toBe(200)
      const saved = await readJsonSafe<FreeMailDomainsBody>(firstSave)
      expect(saved?.additional).toEqual(['example-mail.test'])
      expect(saved?.excluded).toEqual(['wp.pl'])
      expect(saved?.effective).toContain('example-mail.test')
      expect(saved?.effective).not.toContain('wp.pl')
      expect(saved?.effective).toContain('gmail.com')
      expect(typeof saved?.updatedAt).toBe('string')
      expect(await countCustomerSettingsRows(organizationId)).toBe(1)
      const firstVersion = saved?.updatedAt ?? ''

      const unlockedSave = await freeMailDomainsRequest(request, 'PUT', token, {
        data: { additional: ['example-mail.test', 'second-mail.test'], excluded: ['wp.pl'] },
      })
      expect(unlockedSave.status(), await unlockedSave.text()).toBe(200)
      const secondVersion = (await readJsonSafe<FreeMailDomainsBody>(unlockedSave))?.updatedAt ?? ''
      expect(secondVersion).not.toBe(firstVersion)

      const reread = await readJsonSafe<FreeMailDomainsBody>(await freeMailDomainsRequest(request, 'GET', token))
      expect(reread?.additional).toEqual(['example-mail.test', 'second-mail.test'])
      expect(reread?.updatedAt).toBe(secondVersion)

      const invalidResponse = await freeMailDomainsRequest(request, 'PUT', token, {
        data: { additional: ['ok-mail.test', 'not a domain'], excluded: [] },
      })
      expect(invalidResponse.status()).toBe(400)
      const invalidBody = await readJsonSafe<FieldErrorBody>(invalidResponse)
      expect(Object.keys(invalidBody?.fieldErrors ?? {})).toEqual(['additional.1'])

      const notDefaultResponse = await freeMailDomainsRequest(request, 'PUT', token, {
        data: { additional: [], excluded: ['example-mail.test'] },
      })
      expect(notDefaultResponse.status()).toBe(400)
      const notDefaultBody = await readJsonSafe<FieldErrorBody>(notDefaultResponse)
      expect(Object.keys(notDefaultBody?.fieldErrors ?? {})).toEqual(['excluded.0'])

      const staleResponse = await freeMailDomainsRequest(request, 'PUT', token, {
        data: { additional: [], excluded: [] },
        lockToken: firstVersion,
      })
      expect(staleResponse.status(), await staleResponse.text()).toBe(409)
      const conflict = await readJsonSafe<ConflictBody>(staleResponse)
      expect(conflict?.code).toBe('optimistic_lock_conflict')
      expect(conflict?.currentUpdatedAt).toBe(secondVersion)

      const lockedSave = await freeMailDomainsRequest(request, 'PUT', token, {
        data: { additional: [], excluded: [] },
        lockToken: secondVersion,
      })
      expect(lockedSave.status(), await lockedSave.text()).toBe(200)
      const cleared = await readJsonSafe<FreeMailDomainsBody>(lockedSave)
      expect(cleared?.additional).toEqual([])
      expect(cleared?.effective).toContain('wp.pl')
    } finally {
      await disposeFreeMailSandbox(request, sandbox, rootToken)
    }
  })
})
