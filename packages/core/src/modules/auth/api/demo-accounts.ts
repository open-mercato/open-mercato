import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { resolveDemoAccountCandidates } from '@open-mercato/core/modules/auth/lib/demoAccounts'

export const metadata = { requireAuth: false }

const demoScopeSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

function isDemoInstance(): boolean {
  return process.env.NODE_ENV !== 'development' && parseBooleanWithDefault(process.env.DEMO_MODE, true)
}

export async function GET() {
  const options = { headers: { 'cache-control': 'no-store' } }
  const demoMode = isDemoInstance()
  const candidates = resolveDemoAccountCandidates()
  const scope = demoScopeSchema.safeParse({
    tenantId: process.env.OM_LOGIN_DEMO_TENANT_ID,
    organizationId: process.env.OM_LOGIN_DEMO_ORGANIZATION_ID,
  })
  if (candidates.length === 0 || !scope.success) return Response.json({ accounts: [], demoMode }, options)

  try {
    const container = await createRequestContainer()
    const auth = container.resolve<AuthService>('authService')
    const em = container.resolve<EntityManager>('em')
    const emails = candidates.map(({ email }) => email)
    const users = await findWithDecryption(em, User, {
      ...scope.data,
      deletedAt: null,
      isConfirmed: true,
      $or: [
        { email: { $in: emails } },
        { emailHash: { $in: emails.flatMap(emailHashLookupValues) } },
      ],
    }, undefined, scope.data)
    const checked = await Promise.all(candidates.map(async (candidate) => {
      const matches = users.filter((user) => user.email.toLowerCase() === candidate.email.toLowerCase())
      if (matches.length !== 1) return null
      return await auth.verifyPassword(matches[0], candidate.password) ? candidate : null
    }))
    return Response.json({ accounts: checked.filter(Boolean), demoMode }, options)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.demo_accounts_failed' })
    return Response.json({ accounts: [], demoMode }, options)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Demo accounts',
  methods: {
    GET: {
      summary: 'List verified seeded demo accounts for local development',
      description:
        'Lists verified demo accounts for the configured tenant and organization when explicitly enabled in development. Returns an empty list when disabled, outside development, or when a stored account password no longer matches the configured init password. `demoMode` is true on a demo instance outside development.',
      responses: [
        { status: 200, description: 'Demo accounts available for one-click sign in', mediaType: 'application/json' },
      ],
    },
  },
}
