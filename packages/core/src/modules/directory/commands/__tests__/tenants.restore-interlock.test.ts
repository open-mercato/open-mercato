/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn(async () => {}),
    emitCrudUndoSideEffects: jest.fn(async () => {}),
  }
})

import '@open-mercato/core/modules/directory/commands/tenants'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import type { CommandUndoLogEntry } from '@open-mercato/shared/lib/commands/types'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  buildTenantLifecycleLockKey,
  TENANT_PURGE_INTERLOCK_DI_KEY,
  type TenantPurgeInterlock,
} from '@open-mercato/core/modules/directory/lib/tenantLifecycleLock'

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTOR_TENANT_ID = '11111111-1111-4111-8111-111111111111'

function makeHarness(options: {
  isSuperAdmin?: boolean
  tenant?: Tenant | null
  interlock?: TenantPurgeInterlock | null
} = {}) {
  const events: string[] = []
  const tenant =
    options.tenant === undefined
      ? ({
          id: TENANT_ID,
          name: 'Soft Deleted Tenant',
          isActive: true,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-02T00:00:00.000Z'),
          deletedAt: new Date('2026-01-05T00:00:00.000Z'),
        } as Tenant)
      : options.tenant

  const tx = {
    execute: jest.fn(async (sql: string, params: unknown[]) => {
      events.push(`execute:${sql}:${JSON.stringify(params)}`)
      return []
    }),
    findOne: jest.fn(async () => tenant),
    persist: jest.fn(),
    flush: jest.fn(async () => {}),
  }

  const em = {
    fork: jest.fn(() => ({
      transactional: jest.fn(async (fn: (innerTx: typeof tx) => Promise<unknown>) => fn(tx)),
    })),
    findOne: jest.fn(async () => tenant),
  }

  const de = {
    deleteOrmEntity: jest.fn(async () => tenant),
    updateOrmEntity: jest.fn(async () => tenant),
  }

  const isSuperAdmin = options.isSuperAdmin ?? true

  const ctx = {
    container: {
      hasRegistration: (token: string) =>
        token === 'em' ||
        token === 'dataEngine' ||
        token === 'rbacService' ||
        (token === TENANT_PURGE_INTERLOCK_DI_KEY && Boolean(options.interlock)),
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return de
        if (token === 'rbacService') return { loadAcl: async () => ({ isSuperAdmin }) }
        if (token === TENANT_PURGE_INTERLOCK_DI_KEY && options.interlock) return options.interlock
        throw new Error(`[internal] Unexpected DI token: ${token}`)
      },
    },
    auth: { sub: 'user-1', tenantId: ACTOR_TENANT_ID, orgId: null, isSuperAdmin },
  } as unknown as Parameters<CommandHandler['execute']>[1]

  return { ctx, tx, em, de, tenant, events }
}

describe('directory tenant restore and purge interlock', () => {
  afterEach(() => jest.clearAllMocks())

  it('acquires the tenant lifecycle lock, checks the purge interlock, and restores deletedAt on directory.tenants.restore', async () => {
    const assertCanMutateTenant = jest.fn(async () => {})
    const { ctx, tx, tenant } = makeHarness({
      interlock: { assertCanMutateTenant },
    })
    const handler = commandRegistry.get('directory.tenants.restore') as CommandHandler
    expect(handler).toBeDefined()

    const restored = (await handler.execute({ id: TENANT_ID }, ctx)) as Tenant
    expect(restored.deletedAt).toBeNull()
    expect(tenant?.deletedAt).toBeNull()
    expect(tx.execute).toHaveBeenCalledWith('select pg_advisory_xact_lock(hashtext(?))', [
      buildTenantLifecycleLockKey(TENANT_ID),
    ])
    expect(assertCanMutateTenant).toHaveBeenCalledWith(tx, TENANT_ID, 'restore')
    expect(emitCrudSideEffects).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'updated',
        identifiers: { id: TENANT_ID, organizationId: null, tenantId: null },
      }),
    )
  })

  it('refuses directory.tenants.restore with 409 when tenantPurgeInterlock reports an active or incomplete purge', async () => {
    const conflict = new CrudHttpError(409, {
      error: 'Tenant purge in progress',
      code: 'tenant_purge_in_progress',
    })
    const { ctx, tenant } = makeHarness({
      interlock: {
        assertCanMutateTenant: jest.fn(async () => {
          throw conflict
        }),
      },
    })
    const handler = commandRegistry.get('directory.tenants.restore') as CommandHandler

    await expect(handler.execute({ id: TENANT_ID }, ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'tenant_purge_in_progress' },
    })
    expect(tenant?.deletedAt).not.toBeNull()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
  })

  it('refuses directory.tenants.delete undo with 409 when tenantPurgeInterlock blocks restore', async () => {
    const conflict = new CrudHttpError(409, {
      error: 'Tenant purge in progress',
      code: 'tenant_purge_in_progress',
    })
    const { ctx, tenant } = makeHarness({
      interlock: {
        assertCanMutateTenant: jest.fn(async () => {
          throw conflict
        }),
      },
    })
    const handler = commandRegistry.get('directory.tenants.delete') as CommandHandler
    expect(handler.undo).toBeDefined()

    const logEntry = {
      resourceId: TENANT_ID,
      payload: {
        undo: {
          before: {
            id: TENANT_ID,
            name: 'Soft Deleted Tenant',
            isActive: true,
          },
        },
      },
    } as unknown as CommandUndoLogEntry

    await expect(handler.undo!({ input: {}, ctx, logEntry })).rejects.toMatchObject({
      status: 409,
      body: { code: 'tenant_purge_in_progress' },
    })
    expect(tenant?.deletedAt).not.toBeNull()
    expect(emitCrudUndoSideEffects).not.toHaveBeenCalled()
  })

  it('restores a soft-deleted tenant on directory.tenants.delete undo when no purge is active', async () => {
    const assertCanMutateTenant = jest.fn(async () => {})
    const { ctx, tenant } = makeHarness({
      interlock: { assertCanMutateTenant },
    })
    const handler = commandRegistry.get('directory.tenants.delete') as CommandHandler

    const logEntry = {
      resourceId: TENANT_ID,
      payload: { undo: { before: { id: TENANT_ID, name: 'Soft Deleted Tenant', isActive: true } } },
    } as unknown as CommandUndoLogEntry

    await handler.undo!({ input: {}, ctx, logEntry })

    expect(tenant?.deletedAt).toBeNull()
    expect(assertCanMutateTenant).toHaveBeenCalledWith(expect.anything(), TENANT_ID, 'restore')
    expect(emitCrudUndoSideEffects).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'updated',
        identifiers: { id: TENANT_ID, organizationId: null, tenantId: null },
      }),
    )
  })

  it('returns 404 when restoring an already-purged tenant and rejects non-superadmins with 403', async () => {
    const missingHarness = makeHarness({ tenant: null })
    const handler = commandRegistry.get('directory.tenants.restore') as CommandHandler

    await expect(handler.execute({ id: TENANT_ID }, missingHarness.ctx)).rejects.toMatchObject({
      status: 404,
      body: { code: 'tenant_not_found' },
    })

    const nonSuperHarness = makeHarness({ isSuperAdmin: false })
    await expect(handler.execute({ id: TENANT_ID }, nonSuperHarness.ctx)).rejects.toMatchObject({
      status: 403,
    })
  })
})
