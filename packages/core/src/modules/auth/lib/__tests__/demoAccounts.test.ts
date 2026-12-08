import { resolveDemoAccountCandidates } from '@open-mercato/core/modules/auth/lib/demoAccounts'

const demoEnv = { NODE_ENV: 'development', OM_LOGIN_DEMO_ACCOUNTS: 'true' }

describe('resolveDemoAccountCandidates', () => {
  it('lists the seeded roles with the default password in explicitly enabled development', () => {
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

  it('returns nothing in production', () => {
    expect(resolveDemoAccountCandidates({ ...demoEnv, NODE_ENV: 'production' })).toEqual([])
  })

  it('requires explicit enablement', () => {
    expect(resolveDemoAccountCandidates({ NODE_ENV: 'development' })).toEqual([])
  })

  it('can be switched off explicitly', () => {
    expect(resolveDemoAccountCandidates({ ...demoEnv, OM_LOGIN_DEMO_ACCOUNTS: 'false' })).toEqual([])
  })

  it('never exposes a role whose password the operator overrode', () => {
    const accounts = resolveDemoAccountCandidates({ ...demoEnv, OM_INIT_ADMIN_PASSWORD: 'chosen-by-operator' })
    expect(accounts.map((account) => account.role)).toEqual(['superadmin', 'employee'])
    expect(accounts.every((account) => account.password === 'secret')).toBe(true)
  })

  it('drops duplicate emails', () => {
    const accounts = resolveDemoAccountCandidates({ ...demoEnv, OM_INIT_ADMIN_EMAIL: 'superadmin@acme.com' })
    expect(accounts.map((account) => account.role)).toEqual(['superadmin', 'employee'])
  })
})
