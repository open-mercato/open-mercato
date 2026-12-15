import fs from 'node:fs/promises'
import path from 'node:path'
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
import {
  resolveDemoAccountCandidates,
  resolveLocalDevLoginGuidance,
  type LocalDevContextOptions,
} from '@open-mercato/core/modules/auth/lib/demoAccounts'

export const metadata = { requireAuth: false }

const demoScopeSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

function isDemoInstance(): boolean {
  return process.env.NODE_ENV !== 'development' && parseBooleanWithDefault(process.env.DEMO_MODE, true)
}

async function detectMonorepoRuntime(): Promise<boolean> {
  const cwd = process.cwd().replace(/\\/g, '/')
  if (cwd.endsWith('/apps/mercato')) return true
  return fs.access(path.join(process.cwd(), 'apps', 'mercato', '.env.example')).then(
    () => true,
    () => false,
  )
}

function buildLocalDevContext(request?: Request): LocalDevContextOptions {
  return {
    host: request?.headers?.get('host') ?? undefined,
    forwardedHost: request?.headers?.get('x-forwarded-host') ?? undefined,
    forwardedFor: request?.headers?.get('x-forwarded-for') ?? undefined,
    realIp: request?.headers?.get('x-real-ip') ?? undefined,
    cfConnectingIp: request?.headers?.get('cf-connecting-ip') ?? undefined,
    forwarded: request?.headers?.get('forwarded') ?? undefined,
    requestUrl: request?.url ?? undefined,
  }
}

export async function GET(request?: Request) {
  const options = { headers: { 'cache-control': 'no-store' } }
  const demoMode = isDemoInstance()
  const context = buildLocalDevContext(request)
  const localDevGuidance = resolveLocalDevLoginGuidance(process.env, context)
  if (!localDevGuidance) return Response.json({ accounts: [], demoMode }, options)
  if (await detectMonorepoRuntime()) localDevGuidance.envFile = 'apps/mercato/.env'

  const candidates = resolveDemoAccountCandidates(process.env, context)
  const scope = demoScopeSchema.safeParse({
    tenantId: process.env.OM_LOGIN_DEMO_TENANT_ID,
    organizationId: process.env.OM_LOGIN_DEMO_ORGANIZATION_ID,
  })
  if (candidates.length === 0 || !scope.success) {
    return Response.json({ accounts: [], demoMode, localDevGuidance }, options)
  }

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
    return Response.json({ accounts: checked.filter(Boolean), demoMode, localDevGuidance }, options)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.demo_accounts_failed' })
    return Response.json({ accounts: [], demoMode, localDevGuidance }, options)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Demo accounts',
  methods: {
    GET: {
      summary: 'List verified seeded demo accounts and local sign-in guidance for local development',
      description:
        'Lists verified default-password demo accounts for the configured tenant and organization and returns secret-free local development sign-in guidance when running in explicitly local development. Custom init passwords are never returned; returns an empty list with no guidance outside local development or when disabled. `demoMode` is true on a demo instance outside development.',
      responses: [
        { status: 200, description: 'Demo accounts and local guidance available for local development sign in', mediaType: 'application/json' },
      ],
    },
  },
}
