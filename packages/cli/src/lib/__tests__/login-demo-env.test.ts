import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyLoginDemoAccountsEnv,
  shouldEnableLoginDemoAccounts,
  writeLoginDemoAccountsEnv,
} from '../login-demo-env'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

describe('shouldEnableLoginDemoAccounts', () => {
  it('enables the list for a local init that seeds the demo users', () => {
    expect(shouldEnableLoginDemoAccounts({ env: { NODE_ENV: 'development' }, skipDemoUsers: false })).toBe(true)
    expect(shouldEnableLoginDemoAccounts({ env: {}, skipDemoUsers: false })).toBe(true)
  })

  it('never enables it in production, preview/QA, non-local URLs, without demo users or with self-service onboarding', () => {
    expect(shouldEnableLoginDemoAccounts({ env: { NODE_ENV: 'production' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { OM_PREVIEW_DEPLOYMENT: '1' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { OM_TEST_MODE: '1' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { OM_INTEGRATION_TEST: 'true' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { DEPLOY_ENV: 'qa' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { RAILWAY_ENVIRONMENT: 'production' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { VERCEL: '1' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { FLY_APP_NAME: 'mercato-app' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { KUBERNETES_SERVICE_HOST: '10.96.0.1' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { DOKPLOY_PROJECT_ID: 'proj-1' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { APP_URL: 'https://qa1.openmercato.com' }, skipDemoUsers: false })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: {}, skipDemoUsers: true })).toBe(false)
    expect(shouldEnableLoginDemoAccounts({ env: { SELF_SERVICE_ONBOARDING_ENABLED: 'true' }, skipDemoUsers: false })).toBe(false)
  })

  it('respects an explicit opt-out', () => {
    expect(shouldEnableLoginDemoAccounts({ env: { OM_LOGIN_DEMO_ACCOUNTS: 'false' }, skipDemoUsers: false })).toBe(false)
  })
})

describe('applyLoginDemoAccountsEnv', () => {
  it('appends the switch and the seeded scope', () => {
    const next = applyLoginDemoAccountsEnv('JWT_SECRET=x\n', scope)
    expect(next).toContain('JWT_SECRET=x\n')
    expect(next).toContain('OM_LOGIN_DEMO_ACCOUNTS=true\n')
    expect(next).toContain(`OM_LOGIN_DEMO_TENANT_ID=${scope.tenantId}\n`)
    expect(next).toContain(`OM_LOGIN_DEMO_ORGANIZATION_ID=${scope.organizationId}\n`)
  })

  it('replaces the scope of an earlier init instead of duplicating lines', () => {
    const first = applyLoginDemoAccountsEnv('', { tenantId: 'old-tenant', organizationId: 'old-org' }) ?? ''
    const next = applyLoginDemoAccountsEnv(first, scope) ?? ''
    expect(next.match(/OM_LOGIN_DEMO_TENANT_ID=/g)).toHaveLength(1)
    expect(next).toContain(`OM_LOGIN_DEMO_TENANT_ID=${scope.tenantId}`)
    expect(next).not.toContain('old-tenant')
  })

  it('fills in commented placeholders from .env.example', () => {
    const next = applyLoginDemoAccountsEnv('# OM_LOGIN_DEMO_ACCOUNTS=true\n# OM_LOGIN_DEMO_TENANT_ID=\n', scope) ?? ''
    expect(next).toContain('OM_LOGIN_DEMO_ACCOUNTS=true\n')
    expect(next).not.toContain('# OM_LOGIN_DEMO_TENANT_ID')
    expect(next).toContain(`OM_LOGIN_DEMO_TENANT_ID=${scope.tenantId}`)
  })

  it('leaves a file that opted out untouched', () => {
    expect(applyLoginDemoAccountsEnv('OM_LOGIN_DEMO_ACCOUNTS=false\n', scope)).toBeNull()
  })
})

describe('writeLoginDemoAccountsEnv', () => {
  it('writes the scope into the app .env file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-demo-env-'))
    const envPath = path.join(dir, '.env')
    fs.writeFileSync(envPath, 'DATABASE_URL=postgres://localhost/db\n')
    expect(writeLoginDemoAccountsEnv(envPath, scope)).toBe(true)
    const content = fs.readFileSync(envPath, 'utf8')
    expect(content).toContain('DATABASE_URL=postgres://localhost/db\n')
    expect(content).toContain(`OM_LOGIN_DEMO_ORGANIZATION_ID=${scope.organizationId}`)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
