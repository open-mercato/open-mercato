/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { AccessScopeReportingLineSync } from '../services/accessScopeReportingLineSync'
import { resolveReportingLineSyncHook } from '../../sso/lib/reporting-line-sync-hook'

const TENANT = '10000000-0000-4000-8000-000000000001'

function syncWith(execute: (...args: unknown[]) => Promise<unknown>) {
  const commandBus = { execute: jest.fn(execute) }
  const container = {
    resolve: (name: string) => (name === 'commandBus' ? commandBus : undefined),
  } as unknown as AppContainer
  return { sync: new AccessScopeReportingLineSync(container), commandBus, container }
}

const input = { tenantId: TENANT, organizationId: 'org-1', userId: 'user-1', managerUserId: 'manager-1', actorUserId: 'actor-1' }

describe('SSO manager sync into access scopes', () => {
  it('sets the manager through the command with source sso and the SCIM actor', async () => {
    const { sync, commandBus, container } = syncWith(async () => ({ result: { changed: true, skipped: null } }))
    await expect(sync.syncSsoManager(input)).resolves.toEqual({ status: 'applied', changed: true })
    expect(commandBus.execute).toHaveBeenCalledWith('access_scopes.reporting_lines.set', expect.objectContaining({
      input: { userId: 'user-1', managerUserId: 'manager-1', source: 'sso' },
      ctx: expect.objectContaining({ auth: { sub: 'actor-1', tenantId: TENANT, orgId: 'org-1' }, tenantId: TENANT }),
    }))
    expect(resolveReportingLineSyncHook(container)).toBeUndefined()
    expect(resolveReportingLineSyncHook({ resolve: () => sync })).toBe(sync)
  })

  it('clears an sso line when the manager is missing and reports protected manual lines', async () => {
    const { sync, commandBus } = syncWith(async () => ({ result: { changed: false, skipped: 'protected_source' } }))
    await expect(sync.syncSsoManager({ ...input, managerUserId: null })).resolves.toEqual({ status: 'protected' })
    expect(commandBus.execute).toHaveBeenCalledWith('access_scopes.reporting_lines.clear', expect.objectContaining({
      input: { userId: 'user-1', source: 'sso' },
    }))
  })

  it('turns cycles and cap violations into a logged rejection, but rethrows server errors', async () => {
    const rejected = syncWith(async () => { throw new CrudHttpError(422, { error: 'cycle', code: 'ACCESS_SCOPE_REPORTING_CYCLE' }) })
    await expect(rejected.sync.syncSsoManager(input)).resolves.toEqual({ status: 'rejected', code: 'ACCESS_SCOPE_REPORTING_CYCLE' })
    const broken = syncWith(async () => { throw new Error('[internal] db down') })
    await expect(broken.sync.syncSsoManager(input)).rejects.toThrow('db down')
  })
})
