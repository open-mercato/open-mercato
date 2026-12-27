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

const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'

type HarnessOptions = {
  customerUserFound?: boolean
  sessionServiceAvailable?: boolean
  customerOrganizationId?: string | null
  aclOrganizations?: string[] | null
}

function buildContext(options: HarnessOptions = {}) {
  const sessionService = { revokeAllUserSessions: jest.fn(async () => undefined) }
  const resolver = {
    isAvailable: jest.fn(() => true),
    findTenantUser: jest.fn(async () => (
      options.customerUserFound === false
        ? null
        : {
          id: CUSTOMER_ID,
          tenantId: TENANT_ID,
          organizationId: options.customerOrganizationId === undefined ? ORG_ID : options.customerOrganizationId,
        }
    )),
    getSessionService: jest.fn(() => (options.sessionServiceAvailable === false ? null : sessionService)),
  }
  const mfaAdminService = {
    resetPrincipalMfa: jest.fn(async () => ({ methodCount: 2, recoveryCodesInvalidated: 10, challengesInvalidated: 1 })),
  }
  const rbacService = {
    loadAcl: jest.fn(async () => ({
      organizations: null,
    })),
    resolveFeatureOrganizationAccess: jest.fn(async () => {
      const organizations = options.aclOrganizations === undefined ? null : options.aclOrganizations
      if (organizations === null || organizations.includes('__all__')) {
        return {
          unrestricted: true,
          filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((candidate) => candidate.id),
        }
      }
      return {
        unrestricted: false,
        filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          candidates
            .filter((candidate) => [candidate.id, ...(candidate.ancestorIds ?? [])].some((id) => organizations.includes(id)))
            .map((candidate) => candidate.id),
      }
    }),
  }
  const em = {
    findOne: jest.fn(async (_entity: unknown, where: { id?: string; tenant?: string }) => {
      if (where.tenant && where.tenant !== TENANT_ID) return null
      if (!where.id) return null
      return { id: where.id, ancestorIds: [] }
    }),
  }
  const services: Record<string, unknown> = {
    customerMfaPrincipalResolver: resolver,
    mfaAdminService,
    rbacService,
    em,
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
  return { ctx, resolver, sessionService, mfaAdminService, rbacService }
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

  test('rejects a customer user outside the actor organization scope with 404 even when combined ACL is unrestricted', async () => {
    const harness = buildContext({ customerOrganizationId: OTHER_ORG_ID, aclOrganizations: [ORG_ID] })

    await expect(handler!.execute(
      { customerUserId: CUSTOMER_ID, reason: 'Lost device' },
      harness.ctx as never,
    )).rejects.toMatchObject({ status: 404 })
    expect(harness.rbacService.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      'admin-1',
      ['security.portal_mfa.reset'],
      { tenantId: TENANT_ID },
    )
    expect(harness.rbacService.loadAcl).not.toHaveBeenCalled()
    expect(harness.mfaAdminService.resetPrincipalMfa).not.toHaveBeenCalled()
    expect(harness.sessionService.revokeAllUserSessions).not.toHaveBeenCalled()
  })

  test('rejects a customer user without an organization when the actor is organization-scoped', async () => {
    const harness = buildContext({ customerOrganizationId: null, aclOrganizations: [ORG_ID] })

    await expect(handler!.execute(
      { customerUserId: CUSTOMER_ID, reason: 'Lost device' },
      harness.ctx as never,
    )).rejects.toMatchObject({ status: 404 })
    expect(harness.mfaAdminService.resetPrincipalMfa).not.toHaveBeenCalled()
  })

  test('allows an actor with access to every organization', async () => {
    const harness = buildContext({ customerOrganizationId: OTHER_ORG_ID, aclOrganizations: ['__all__'] })

    await expect(handler!.execute(
      { customerUserId: CUSTOMER_ID, reason: 'Lost device' },
      harness.ctx as never,
    )).resolves.toEqual({ ok: true })
    expect(harness.mfaAdminService.resetPrincipalMfa).toHaveBeenCalledWith(
      { type: 'customer_user', id: CUSTOMER_ID },
      expect.objectContaining({ organizationId: OTHER_ORG_ID }),
    )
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
