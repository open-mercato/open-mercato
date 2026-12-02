import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import '../resetPortalUserMfa'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '55555555-5555-4555-8555-555555555555'

type HarnessOptions = {
  customerUserFound?: boolean
  sessionServiceAvailable?: boolean
}

function buildContext(options: HarnessOptions = {}) {
  const sessionService = { revokeAllUserSessions: jest.fn(async () => undefined) }
  const resolver = {
    isAvailable: jest.fn(() => true),
    findTenantUser: jest.fn(async () => (
      options.customerUserFound === false
        ? null
        : { id: CUSTOMER_ID, tenantId: TENANT_ID, organizationId: ORG_ID }
    )),
    getSessionService: jest.fn(() => (options.sessionServiceAvailable === false ? null : sessionService)),
  }
  const mfaAdminService = {
    resetPrincipalMfa: jest.fn(async () => ({ methodCount: 2, recoveryCodesInvalidated: 10, challengesInvalidated: 1 })),
  }
  const services: Record<string, unknown> = {
    customerMfaPrincipalResolver: resolver,
    mfaAdminService,
  }
  const ctx = {
    auth: { sub: 'admin-1', tenantId: TENANT_ID, orgId: ORG_ID },
    container: {
      resolve: (name: string) => {
        if (name in services) return services[name]
        throw new Error(`Unexpected dependency: ${name}`)
      },
    },
  }
  return { ctx, resolver, sessionService, mfaAdminService }
}

describe('security.admin.portal_mfa.reset command', () => {
  const handler = commandRegistry.get('security.admin.portal_mfa.reset')

  test('is registered', () => {
    expect(handler).toBeTruthy()
  })

  test('resets the customer user principal and revokes every portal session', async () => {
    const harness = buildContext()

    const result = await handler!.execute(
      { customerUserId: CUSTOMER_ID, reason: '  Lost device  ' },
      harness.ctx as never,
    )

    expect(result).toEqual({ ok: true })
    expect(harness.resolver.findTenantUser).toHaveBeenCalledWith(CUSTOMER_ID, TENANT_ID)
    expect(harness.mfaAdminService.resetPrincipalMfa).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      { reason: 'Lost device', actorId: 'admin-1', tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(harness.sessionService.revokeAllUserSessions).toHaveBeenCalledWith(CUSTOMER_ID)
  })

  test('rejects a customer user outside the actor tenant with 404', async () => {
    const harness = buildContext({ customerUserFound: false })

    await expect(handler!.execute(
      { customerUserId: CUSTOMER_ID, reason: 'Lost device' },
      harness.ctx as never,
    )).rejects.toMatchObject({ status: 404 })
    expect(harness.mfaAdminService.resetPrincipalMfa).not.toHaveBeenCalled()
    expect(harness.sessionService.revokeAllUserSessions).not.toHaveBeenCalled()
  })

  test('rejects an empty reason', async () => {
    const harness = buildContext()

    await expect(handler!.execute(
      { customerUserId: CUSTOMER_ID, reason: '' },
      harness.ctx as never,
    )).rejects.toMatchObject({ status: 400 })
  })

  test('builds an audit log entry carrying the reason', async () => {
    const harness = buildContext()
    const input = { customerUserId: CUSTOMER_ID, reason: 'Lost device' }

    const log = await handler!.buildLog!({ input, result: { ok: true }, ctx: harness.ctx } as never)

    expect(log).toMatchObject({
      actionLabel: 'Reset customer user MFA',
      resourceKind: 'security.customer_user_mfa',
      resourceId: CUSTOMER_ID,
      actorUserId: 'admin-1',
      tenantId: TENANT_ID,
      payload: input,
    })
  })
})
