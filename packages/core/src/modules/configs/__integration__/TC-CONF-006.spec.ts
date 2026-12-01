import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['configs'], optionalModules: ['upgrade_actions'] }

const LEGACY_ACTIONS_PATH = '/api/configs/upgrade-actions'
const ACTIONS_PATH = '/api/upgrade_actions/actions'

/**
 * TC-CONF-006: List pending upgrade actions
 * Source: issue #2465
 *
 * GET /api/configs/upgrade-actions returns the current app version and a (possibly
 * empty) list of pending upgrade actions; each action carries the expected
 * descriptor fields. Access requires configs.manage.
 */
test.describe('TC-CONF-006: Upgrade actions listing', () => {
  test('returns version and a well-formed actions array for an admin', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')

    const response = await apiRequest(request, 'GET', LEGACY_ACTIONS_PATH, { token })
    expect(response.status(), 'admin should be allowed to list upgrade actions').toBe(200)

    const body = (await response.json()) as {
      version?: string
      actions?: Array<Record<string, unknown>>
    }
    expect(typeof body.version).toBe('string')
    expect((body.version as string).length).toBeGreaterThan(0)
    expect(Array.isArray(body.actions)).toBe(true)

    for (const action of body.actions as Array<Record<string, unknown>>) {
      expect(typeof action.id).toBe('string')
      expect(typeof action.version).toBe('string')
      expect(typeof action.message).toBe('string')
      expect(typeof action.ctaLabel).toBe('string')
      expect(typeof action.successMessage).toBe('string')
      expect(typeof action.loadingLabel).toBe('string')
    }
  })

  test('keeps upgrade actions disabled when the optional module is absent', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const inventory = await apiRequest(request, 'GET', '/api/configs/modules', { token })
    expect(inventory.status(), 'the Configs module inventory still works').toBe(200)
    const body = await readJsonSafe<{ modules?: Array<{ id: string }> }>(inventory)
    expect(Array.isArray(body?.modules)).toBe(true)
    test.skip(body?.modules?.some(({ id }) => id === 'upgrade_actions') === true, 'Requires an app without the upgrade_actions module')

    const data = { actionId: 'qa.unknown-action' }
    const canonicalList = await apiRequest(request, 'GET', ACTIONS_PATH, { token })
    const canonicalApply = await apiRequest(request, 'POST', ACTIONS_PATH, { token, data })
    expect(canonicalList.status()).toBe(404)
    expect(canonicalApply.status()).toBe(404)

    const legacyList = await apiRequest(request, 'GET', LEGACY_ACTIONS_PATH, { token })
    expect(legacyList.status()).toBe(200)
    expect(await readJsonSafe(legacyList)).toMatchObject({ version: expect.any(String), actions: [] })

    const legacyApply = await apiRequest(request, 'POST', LEGACY_ACTIONS_PATH, { token, data })
    expect(legacyApply.status()).toBe(403)

    const appDir = resolveAppRoot()
    const cliBin = path.join(appDir, 'scripts', 'mercato-cli.mjs')
    const cli = spawnSync(process.execPath, [cliBin, 'upgrade_actions', 'actions', '--help'], {
      cwd: appDir,
      env: { ...process.env, UPGRADE_ACTIONS_ENABLED: 'true' },
      encoding: 'utf8',
      timeout: 15_000,
    })
    expect(cli.status, cli.stderr).toBe(1)
    expect(cli.stderr).toContain('Module not found: "upgrade_actions"')
  })

  test('denies upgrade actions to a user without configs.manage', async ({ request }) => {
    const token = await getAuthToken(request, 'employee')

    const response = await apiRequest(request, 'GET', LEGACY_ACTIONS_PATH, { token })
    expect(response.ok(), 'employee must not list upgrade actions').toBe(false)
    expect([400, 401, 403]).toContain(response.status())
  })
})
