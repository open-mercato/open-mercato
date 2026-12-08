import { resolveDemoAccountCandidates } from '@open-mercato/core/modules/auth/lib/demoAccounts'

describe('resolveDemoAccountCandidates', () => {
  it('lists the seeded roles with the default password outside production', () => {
    expect(resolveDemoAccountCandidates({})).toEqual([
      { role: 'superadmin', email: 'superadmin@acme.com', password: 'secret' },
      { role: 'admin', email: 'admin@acme.com', password: 'secret' },
      { role: 'employee', email: 'employee@acme.com', password: 'secret' },
    ])
  })

  it('derives admin and employee emails from the superadmin domain', () => {
    const accounts = resolveDemoAccountCandidates({ OM_INIT_SUPERADMIN_EMAIL: 'root@shop.test', OM_INIT_EMPLOYEE_EMAIL: 'staff@shop.test' })
    expect(accounts.map((account) => account.email)).toEqual(['root@shop.test', 'admin@shop.test', 'staff@shop.test'])
  })

  it('returns nothing in production', () => {
    expect(resolveDemoAccountCandidates({ NODE_ENV: 'production' })).toEqual([])
  })

  it('can be switched off explicitly', () => {
    expect(resolveDemoAccountCandidates({ OM_LOGIN_DEMO_ACCOUNTS: 'false' })).toEqual([])
  })

  it('never exposes a role whose password the operator overrode', () => {
    const accounts = resolveDemoAccountCandidates({ OM_INIT_ADMIN_PASSWORD: 'chosen-by-operator' })
    expect(accounts.map((account) => account.role)).toEqual(['superadmin', 'employee'])
    expect(accounts.every((account) => account.password === 'secret')).toBe(true)
  })

  it('drops duplicate emails', () => {
    const accounts = resolveDemoAccountCandidates({ OM_INIT_ADMIN_EMAIL: 'superadmin@acme.com' })
    expect(accounts.map((account) => account.role)).toEqual(['superadmin', 'employee'])
  })
})
