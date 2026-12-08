import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { resolveDemoAccountCandidates, type DemoAccountCandidate } from '@open-mercato/core/modules/auth/lib/demoAccounts'

export const metadata = { requireAuth: false }

const cacheTtlMs = 60 * 1000
let cached: { key: string; expiresAt: number; accounts: DemoAccountCandidate[] } | null = null

async function verifyCandidates(candidates: DemoAccountCandidate[]): Promise<DemoAccountCandidate[]> {
  if (candidates.length === 0) return []
  const container = await createRequestContainer()
  const auth = container.resolve<AuthService>('authService')
  const verified: DemoAccountCandidate[] = []
  for (const candidate of candidates) {
    const users = await auth.findUsersByEmail(candidate.email)
    if (users.length !== 1) continue
    if (await auth.verifyPassword(users[0], candidate.password)) verified.push(candidate)
  }
  return verified
}

// Development convenience for the login page: lists the seeded accounts that
// still accept the documented default password. Empty in production, when the
// operator set OM_INIT_*_PASSWORD, or when the password was changed in the app.
export async function GET() {
  const candidates = resolveDemoAccountCandidates()
  const key = JSON.stringify(candidates)
  const now = Date.now()
  if (!cached || cached.key !== key || cached.expiresAt <= now) {
    const accounts = await verifyCandidates(candidates).catch(() => [])
    cached = { key, expiresAt: now + cacheTtlMs, accounts }
  }
  return Response.json({ accounts: cached.accounts }, { headers: { 'cache-control': 'no-store' } })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Demo accounts',
  methods: {
    GET: {
      summary: 'List seeded demo accounts that still use the default password',
      description:
        'Development only. Returns the superadmin, admin and employee accounts seeded by `mercato init` together with the documented default password, but only for accounts that still accept it. Always empty when NODE_ENV is production, when OM_INIT_*_PASSWORD overrides are set, or when OM_LOGIN_DEMO_ACCOUNTS=false.',
      responses: [
        { status: 200, description: 'Demo accounts available for one-click sign in', mediaType: 'application/json' },
      ],
    },
  },
}
