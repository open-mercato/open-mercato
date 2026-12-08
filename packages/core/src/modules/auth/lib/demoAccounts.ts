import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export type DemoAccountRole = 'superadmin' | 'admin' | 'employee'

export type DemoAccountCandidate = {
  role: DemoAccountRole
  email: string
  password: string
}

export const DEMO_ACCOUNT_DEFAULT_PASSWORD = 'secret'

function readEnvValue(env: Record<string, string | undefined>, key: string): string {
  const value = env[key]
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Lists the accounts `mercato init` seeds with the documented default password,
 * so the login page can offer them as one-click demo entries. Only non-production
 * runs qualify: production derives random passwords and requires an
 * operator-supplied superadmin password. A role is skipped when its
 * `OM_INIT_*_PASSWORD` override is set, because the page must never reveal a
 * password the operator chose. `OM_LOGIN_DEMO_ACCOUNTS=false` turns the list off.
 */
export function resolveDemoAccountCandidates(
  env: Record<string, string | undefined> = process.env,
): DemoAccountCandidate[] {
  if (readEnvValue(env, 'NODE_ENV').toLowerCase() === 'production') return []
  if (parseBooleanToken(readEnvValue(env, 'OM_LOGIN_DEMO_ACCOUNTS')) === false) return []

  const superadminEmail = readEnvValue(env, 'OM_INIT_SUPERADMIN_EMAIL') || 'superadmin@acme.com'
  const domain = superadminEmail.split('@')[1] ?? ''
  const derivedEmail = (prefix: string) => (domain ? `${prefix}@${domain}` : '')
  const entries: Array<{ role: DemoAccountRole; email: string; passwordKey: string }> = [
    { role: 'superadmin', email: superadminEmail, passwordKey: 'OM_INIT_SUPERADMIN_PASSWORD' },
    { role: 'admin', email: readEnvValue(env, 'OM_INIT_ADMIN_EMAIL') || derivedEmail('admin'), passwordKey: 'OM_INIT_ADMIN_PASSWORD' },
    { role: 'employee', email: readEnvValue(env, 'OM_INIT_EMPLOYEE_EMAIL') || derivedEmail('employee'), passwordKey: 'OM_INIT_EMPLOYEE_PASSWORD' },
  ]

  const seen = new Set<string>()
  const candidates: DemoAccountCandidate[] = []
  for (const entry of entries) {
    if (!entry.email.includes('@')) continue
    if (readEnvValue(env, entry.passwordKey)) continue
    const key = entry.email.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push({ role: entry.role, email: entry.email, password: DEMO_ACCOUNT_DEFAULT_PASSWORD })
  }
  return candidates
}
