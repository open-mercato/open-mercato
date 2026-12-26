import {
  isDemoInstance,
  isExplicitLocalDevelopment,
  isLoopbackHostname,
  resolveDemoAccountCandidates,
  resolveLocalDevLoginGuidance,
} from '@open-mercato/core/modules/auth/lib/demoAccounts'

const demoEnv = { NODE_ENV: 'development', OM_LOGIN_DEMO_ACCOUNTS: 'true' }

describe('isDemoInstance', () => {
  it('defaults to true outside development and respects DEMO_MODE=false', () => {
    expect(isDemoInstance({ NODE_ENV: 'production' })).toBe(true)
    expect(isDemoInstance({ NODE_ENV: 'production', DEMO_MODE: 'true' })).toBe(true)
    expect(isDemoInstance({ NODE_ENV: 'production', DEMO_MODE: 'false' })).toBe(false)
    expect(isDemoInstance({ NODE_ENV: 'development' })).toBe(false)
    expect(isDemoInstance({ NODE_ENV: 'development', DEMO_MODE: 'true' })).toBe(false)
  })
})

describe('isLoopbackHostname', () => {
  it('accepts loopback hosts and rejects external hosts', () => {
    expect(isLoopbackHostname('localhost:3000')).toBe(true)
    expect(isLoopbackHostname('127.0.0.1:3000')).toBe(true)
    expect(isLoopbackHostname('[::1]:3000')).toBe(true)
    expect(isLoopbackHostname('app.localhost:3000')).toBe(true)
    expect(isLoopbackHostname('qa1.openmercato.com')).toBe(false)
    expect(isLoopbackHostname('preview-123.openmercato.com:443')).toBe(false)
    expect(isLoopbackHostname('10.0.0.5:3000')).toBe(false)
  })
})

describe('isExplicitLocalDevelopment', () => {
  it('allows explicitly local development with loopback URLs and hosts', () => {
    expect(isExplicitLocalDevelopment(
      { NODE_ENV: 'development', APP_URL: 'http://localhost:3000', DEPLOY_ENV: 'local' },
      { host: 'localhost:3000', requestUrl: 'http://localhost:3000/api/auth/demo-accounts' },
    )).toBe(true)
  })

  it('rejects production, preview, QA, test, hosted platforms, and non-loopback hosts', () => {
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'production' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'test' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development', OM_PREVIEW_DEPLOYMENT: '1' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development', OM_TEST_MODE: '1' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development', DEPLOY_ENV: 'qa' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development', DEPLOY_ENV: 'preview' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development', RAILWAY_ENVIRONMENT: 'production' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development', VERCEL: '1' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development', APP_URL: 'https://qa1.openmercato.com' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { host: 'qa1.openmercato.com' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { host: 'localhost:3000', forwardedHost: 'preview.openmercato.com' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { host: 'localhost:3000', forwardedHost: 'localhost:3000, preview.openmercato.com' })).toBe(false)
  })

  it('allows loopback client-IP and RFC 7239 Forwarded headers and rejects non-loopback values', () => {
    expect(isExplicitLocalDevelopment(
      { NODE_ENV: 'development' },
      {
        host: 'localhost:3000',
        forwardedFor: '127.0.0.1, ::1, ::ffff:127.0.0.1',
        realIp: '127.0.0.1',
        cfConnectingIp: '::1',
        forwarded: 'for="[::1]:4711";host="localhost:3000";proto=http, for=127.0.0.1;host=127.0.0.1:3000',
      },
    )).toBe(true)

    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwardedFor: '203.0.113.10' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwardedFor: '127.0.0.1, 203.0.113.10' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { realIp: '10.0.0.5' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { cfConnectingIp: '198.51.100.7' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwarded: 'for=203.0.113.10;host=localhost:3000' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwarded: 'for=127.0.0.1;host=qa1.openmercato.com' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwarded: 'for=unknown;host=localhost:3000' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwarded: 'for="[2001:db8::1]:443"' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwarded: 'for="[::1]' })).toBe(false)
    expect(isExplicitLocalDevelopment({ NODE_ENV: 'development' }, { forwardedFor: 'localhost' })).toBe(false)
  })
})

describe('resolveDemoAccountCandidates', () => {
  it('lists the seeded roles with the default password in explicitly enabled local development', () => {
    expect(resolveDemoAccountCandidates(demoEnv)).toEqual([
      { role: 'superadmin', email: 'superadmin@acme.com', password: 'secret' },
      { role: 'admin', email: 'admin@acme.com', password: 'secret' },
      { role: 'employee', email: 'employee@acme.com', password: 'secret' },
    ])
  })

  it('derives admin and employee emails from the superadmin domain', () => {
    const accounts = resolveDemoAccountCandidates({ ...demoEnv, OM_INIT_SUPERADMIN_EMAIL: 'root@shop.test', OM_INIT_EMPLOYEE_EMAIL: 'staff@shop.test' })
    expect(accounts.map((account) => account.email)).toEqual(['root@shop.test', 'admin@shop.test', 'staff@shop.test'])
  })

  it('returns nothing in production, preview, or non-local profiles', () => {
    expect(resolveDemoAccountCandidates({ ...demoEnv, NODE_ENV: 'production' })).toEqual([])
    expect(resolveDemoAccountCandidates({ ...demoEnv, OM_PREVIEW_DEPLOYMENT: '1' })).toEqual([])
    expect(resolveDemoAccountCandidates({ ...demoEnv, APP_URL: 'https://qa1.openmercato.com' })).toEqual([])
    expect(resolveDemoAccountCandidates(demoEnv, { host: 'qa1.openmercato.com' })).toEqual([])
  })

  it('requires explicit enablement', () => {
    expect(resolveDemoAccountCandidates({ NODE_ENV: 'development' })).toEqual([])
  })

  it('can be switched off explicitly', () => {
    expect(resolveDemoAccountCandidates({ ...demoEnv, OM_LOGIN_DEMO_ACCOUNTS: 'false' })).toEqual([])
  })

  it('never exposes custom OM_INIT_*_PASSWORD values', () => {
    const accounts = resolveDemoAccountCandidates({
      ...demoEnv,
      OM_INIT_SUPERADMIN_PASSWORD: 'secret',
      OM_INIT_ADMIN_PASSWORD: 'custom-dev-admin-password',
    })
    expect(accounts).toEqual([
      { role: 'superadmin', email: 'superadmin@acme.com', password: 'secret' },
      { role: 'employee', email: 'employee@acme.com', password: 'secret' },
    ])
  })

  it('drops duplicate emails', () => {
    const accounts = resolveDemoAccountCandidates({ ...demoEnv, OM_INIT_ADMIN_EMAIL: 'superadmin@acme.com' })
    expect(accounts.map((account) => account.role)).toEqual(['superadmin', 'employee'])
  })
})

describe('resolveLocalDevLoginGuidance', () => {
  it('returns actionable secret-free guidance only in explicitly local development', () => {
    expect(resolveLocalDevLoginGuidance({ NODE_ENV: 'development' }, { isMonorepo: true })).toEqual({
      envFile: 'apps/mercato/.env',
      setupLogPattern: '.mercato/logs/*-dev-setup-runner.log',
      hasCustomInitPasswords: false,
      hasScopedDemoAccounts: false,
    })

    expect(
      resolveLocalDevLoginGuidance(
        { NODE_ENV: 'development', OM_INIT_ADMIN_PASSWORD: 'My-Custom-Password-99!' },
        { isMonorepo: false },
      ),
    ).toEqual({
      envFile: '.env',
      setupLogPattern: '.mercato/logs/*-dev-setup-runner.log',
      hasCustomInitPasswords: true,
      hasScopedDemoAccounts: false,
    })
  })

  it('returns null outside local development or when explicitly opted out', () => {
    expect(resolveLocalDevLoginGuidance({ NODE_ENV: 'production' })).toBeNull()
    expect(resolveLocalDevLoginGuidance({ NODE_ENV: 'development', OM_PREVIEW_DEPLOYMENT: '1' })).toBeNull()
    expect(resolveLocalDevLoginGuidance({ NODE_ENV: 'development', OM_LOGIN_DEMO_ACCOUNTS: 'false' })).toBeNull()
    expect(resolveLocalDevLoginGuidance({ NODE_ENV: 'development' }, { host: 'preview.openmercato.com' })).toBeNull()
  })
})
