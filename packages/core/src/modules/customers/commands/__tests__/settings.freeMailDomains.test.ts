jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string) => key,
  }),
}))

type StoredOverrides = { additional: string[]; excluded: string[]; updatedAt: string }

const storeState: { overrides: StoredOverrides | null } = { overrides: null }
const committedWrites: StoredOverrides[] = []
const writeFreeMailDomainOverridesMock = jest.fn(async (
  _em: unknown,
  input: {
    overrides: { additional: string[]; excluded: string[] }
    assertVersion?: (current: string | null) => Promise<void>
  },
) => {
  const locked = storeState.overrides
  if (input.assertVersion) await input.assertVersion(locked?.updatedAt ?? null)
  const next: StoredOverrides = {
    additional: [...input.overrides.additional],
    excluded: [...input.overrides.excluded],
    updatedAt: new Date(Date.now() + writeFreeMailDomainOverridesMock.mock.calls.length).toISOString(),
  }
  storeState.overrides = next
  committedWrites.push(next)
  return { before: locked, stored: next }
})

jest.mock('../../lib/freeMailDomainSettingsStore', () => ({
  writeFreeMailDomainOverrides: (...args: Parameters<typeof writeFreeMailDomainOverridesMock>) =>
    writeFreeMailDomainOverridesMock(...args),
}))

import '../settings'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { FREE_MAIL_DOMAINS_RESOURCE_KIND, type FreeMailDomainsSnapshot } from '../settings'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const STORED_VERSION = '2026-12-01T10:00:00.000Z'
const STALE_VERSION = '2026-11-30T08:00:00.000Z'

const em: Record<string, unknown> = {}
em.fork = jest.fn(() => em)

function makeCtx(token?: string): CommandRuntimeContext {
  const headers = new Headers()
  if (token) headers.set(OPTIMISTIC_LOCK_HEADER_NAME, token)
  return {
    container: {
      resolve: (name: string): unknown => {
        if (name === 'em') return em
        throw new Error(`[internal] Unexpected DI token: ${name}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
    selectedOrganizationId: ORGANIZATION_ID,
    organizationScope: null,
    organizationIds: [ORGANIZATION_ID],
    request: new Request('http://localhost/api/customers/settings/free-mail-domains', { method: 'PUT', headers }),
  } as unknown as CommandRuntimeContext
}

function handler(): CommandHandler<Record<string, unknown>, { overrides: StoredOverrides; organizationId: string; tenantId: string }> {
  return commandRegistry.get('customers.settings.save_free_mail_domains') as CommandHandler<
    Record<string, unknown>,
    { overrides: StoredOverrides; organizationId: string; tenantId: string }
  >
}

function input(lists: { additional: string[]; excluded: string[] }) {
  return { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, ...lists }
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => null, (err: unknown) => err)
}

describe('customers.settings.save_free_mail_domains', () => {
  const originalEnv = process.env.OM_OPTIMISTIC_LOCK

  beforeEach(() => {
    jest.clearAllMocks()
    storeState.overrides = null
    committedWrites.length = 0
    delete process.env.OM_OPTIMISTIC_LOCK
  })

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.OM_OPTIMISTIC_LOCK
    else process.env.OM_OPTIMISTIC_LOCK = originalEnv
  })

  it('saves the first override on a fresh organization without a token', async () => {
    const result = await handler().execute(input({ additional: ['Example-Mail.test'], excluded: ['WP.pl'] }), makeCtx())

    expect(result.overrides.additional).toEqual(['example-mail.test'])
    expect(result.overrides.excluded).toEqual(['wp.pl'])
    expect(writeFreeMailDomainOverridesMock).toHaveBeenCalledWith(em, expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: ['example-mail.test'], excluded: ['wp.pl'] },
    }))
    expect(committedWrites).toHaveLength(1)
  })

  it('ignores a token while no override is stored, so the write stays unconditional', async () => {
    await handler().execute(input({ additional: ['example-mail.test'], excluded: [] }), makeCtx(STALE_VERSION))

    expect(committedWrites).toHaveLength(1)
  })

  it('writes when the token matches the locked override version', async () => {
    storeState.overrides = { additional: [], excluded: [], updatedAt: STORED_VERSION }

    const result = await handler().execute(input({ additional: ['example-mail.test'], excluded: [] }), makeCtx(STORED_VERSION))

    expect(committedWrites).toHaveLength(1)
    expect(result.overrides.additional).toEqual(['example-mail.test'])
  })

  it('rejects a stale token with the standard 409 conflict before writing', async () => {
    storeState.overrides = { additional: [], excluded: [], updatedAt: STORED_VERSION }

    const error = await captureError(
      Promise.resolve(handler().execute(input({ additional: [], excluded: [] }), makeCtx(STALE_VERSION))),
    )

    expect(isCrudHttpError(error)).toBe(true)
    if (!isCrudHttpError(error)) return
    expect(error.status).toBe(409)
    expect(error.body).toEqual(expect.objectContaining({
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: STORED_VERSION,
      expectedUpdatedAt: STALE_VERSION,
    }))
    expect(committedWrites).toHaveLength(0)
    expect(storeState.overrides?.updatedAt).toBe(STORED_VERSION)
  })

  it.each([
    ['off', 'off'],
    ['an allowlist that does not name the kind', 'sales.order,customers.person'],
  ])('accepts a stale token unconditionally when OM_OPTIMISTIC_LOCK is %s', async (_label, envValue) => {
    process.env.OM_OPTIMISTIC_LOCK = envValue
    storeState.overrides = { additional: [], excluded: [], updatedAt: STORED_VERSION }

    const result = await handler().execute(input({ additional: ['example-mail.test'], excluded: [] }), makeCtx(STALE_VERSION))

    expect(result.overrides.additional).toEqual(['example-mail.test'])
    expect(committedWrites).toHaveLength(1)
  })

  it('still enforces the lock when an allowlist names the kind', async () => {
    process.env.OM_OPTIMISTIC_LOCK = FREE_MAIL_DOMAINS_RESOURCE_KIND
    storeState.overrides = { additional: [], excluded: [], updatedAt: STORED_VERSION }

    const error = await captureError(
      Promise.resolve(handler().execute(input({ additional: [], excluded: [] }), makeCtx(STALE_VERSION))),
    )

    expect(isCrudHttpError(error) && error.status).toBe(409)
  })

  it('returns 400 field errors keyed by list and index for invalid entries', async () => {
    const error = await captureError(
      Promise.resolve(handler().execute(
        input({ additional: ['ok-mail.test', 'not a domain'], excluded: ['example-mail.test'] }),
        makeCtx(),
      )),
    )

    expect(isCrudHttpError(error)).toBe(true)
    if (!isCrudHttpError(error)) return
    expect(error.status).toBe(400)
    expect(error.body).toEqual({
      error: 'customers.errors.validationFailed',
      fieldErrors: {
        'additional.1': 'customers.settings.freeMailDomains.invalidDomain',
        'excluded.0': 'customers.settings.freeMailDomains.notADefault',
      },
    })
    expect(writeFreeMailDomainOverridesMock).not.toHaveBeenCalled()
  })

  it('has no prepare step, so the before-image is never read outside the row lock', () => {
    expect(handler().prepare).toBeUndefined()
  })

  it('logs the before-image captured under the lock (null included) as the undo snapshot', async () => {
    const command = handler()
    const ctx = makeCtx()
    const commandInput = input({ additional: ['example-mail.test'], excluded: [] })
    const result = await command.execute(commandInput, ctx)
    const after = await command.captureAfter!(commandInput, result, ctx)
    const log = await command.buildLog!({ input: commandInput, result, ctx, snapshots: { after } })

    expect(log).toEqual(expect.objectContaining({
      actionLabel: 'customers.audit.settings.freeMailDomains.save',
      resourceKind: FREE_MAIL_DOMAINS_RESOURCE_KIND,
      resourceId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      payload: {
        undo: {
          before: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, overrides: null },
          after: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, overrides: result.overrides },
        },
      },
    }))
  })

  it('logs the before-image the store returned under the lock and ignores any prepared snapshot', async () => {
    const command = handler()
    const ctx = makeCtx()
    const earlier = { additional: ['earlier-mail.test'], excluded: [], updatedAt: STALE_VERSION }
    const concurrent = { additional: ['concurrent-mail.test'], excluded: [], updatedAt: STORED_VERSION }
    storeState.overrides = earlier
    const commandInput = input({ additional: ['example-mail.test'], excluded: [] })
    storeState.overrides = concurrent
    const result = await command.execute(commandInput, ctx)
    const log = await command.buildLog!({
      input: commandInput,
      result,
      ctx,
      snapshots: { before: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, overrides: earlier } },
    })

    expect(log?.snapshotBefore).toEqual({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, overrides: concurrent })
  })

  it('undo to a null snapshot writes empty lists without a version check', async () => {
    storeState.overrides = { additional: ['example-mail.test'], excluded: [], updatedAt: STORED_VERSION }
    const before: FreeMailDomainsSnapshot = { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, overrides: null }

    await handler().undo!({
      input: input({ additional: ['example-mail.test'], excluded: [] }),
      ctx: makeCtx(),
      logEntry: { commandPayload: { undo: { before, after: null } } },
    })

    expect(writeFreeMailDomainOverridesMock).toHaveBeenCalledWith(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: [], excluded: [] },
    })
    expect(committedWrites[0]?.updatedAt).not.toBe(STORED_VERSION)
  })

  it('undo to a previous override writes its lists without a version check', async () => {
    storeState.overrides = { additional: ['new-mail.test'], excluded: [], updatedAt: STORED_VERSION }
    const before: FreeMailDomainsSnapshot = {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: ['old-mail.test'], excluded: ['wp.pl'], updatedAt: STALE_VERSION },
    }

    await handler().undo!({
      input: input({ additional: ['new-mail.test'], excluded: [] }),
      ctx: makeCtx(),
      logEntry: { commandPayload: { undo: { before, after: null } } },
    })

    expect(writeFreeMailDomainOverridesMock).toHaveBeenCalledWith(em, expect.objectContaining({
      overrides: { additional: ['old-mail.test'], excluded: ['wp.pl'] },
    }))
    expect(committedWrites[0]?.updatedAt).not.toBe(STALE_VERSION)
  })
})
