jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (_key: string, fallback: string) => fallback }),
}))

import { searchConfig } from '../search'

describe('customer account search privacy', () => {
  test.each(['display_name', 'displayName'])('keeps email out of vector text and presenters with %s', async (nameField) => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customer_accounts:customer_user')!
    const context = {
      tenantId: 'tenant-privacy',
      record: {
        id: 'account-privacy',
        [nameField]: 'Encrypted Account Name',
        email: 'private-account@example.com',
        password_hash: 'private-password-hash',
      },
      customFields: { summary: 'private-summary', email: 'private-custom@example.com' },
    }
    const source = await config.buildSource!(context)
    expect(source).not.toBeNull()
    expect(JSON.stringify(source)).not.toContain('private-')
    expect(JSON.stringify(source!.text)).not.toContain('Encrypted Account Name')
    expect(source!.presenter?.title).toBe('Encrypted Account Name')
    expect(await config.formatResult!(context)).not.toHaveProperty('subtitle', expect.stringContaining('private-'))
    expect(config.fieldPolicy?.searchable).not.toContain('email')
    expect(config.fieldPolicy?.hashOnly).toContain('email')
  })

  test('indexes a nameless account using its ID without falling back to email', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customer_accounts:customer_user')!
    const source = await config.buildSource!({
      record: { id: 'nameless-account', email: 'private-nameless@example.com' },
      customFields: {},
    })
    expect(source?.text).toEqual(['Customer user ID: nameless-account'])
    expect(source?.presenter?.title).toBe('nameless-account')
    expect(JSON.stringify(source)).not.toContain('private-')
  })
})

describe('customer account search result URLs', () => {
  test('resolves customer_user URL to underscored backend route with encoded id', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customer_accounts:customer_user')!
    expect(await config.resolveUrl!({
      record: { id: 'user-123' },
      customFields: {},
    })).toBe('/backend/customer_accounts/users/user-123')

    expect(await config.resolveUrl!({
      record: { id: 'user/with spaces?foo=1#bar' },
      customFields: {},
    })).toBe('/backend/customer_accounts/users/user%2Fwith%20spaces%3Ffoo%3D1%23bar')
  })

  test('resolves customer_role URL to underscored backend route without /edit suffix and with encoded id', async () => {
    const config = searchConfig.entities.find((entity) => entity.entityId === 'customer_accounts:customer_role')!
    expect(await config.resolveUrl!({
      record: { id: 'role-456' },
      customFields: {},
    })).toBe('/backend/customer_accounts/roles/role-456')

    expect(await config.resolveUrl!({
      record: { id: 'role/with spaces?foo=1#bar' },
      customFields: {},
    })).toBe('/backend/customer_accounts/roles/role%2Fwith%20spaces%3Ffoo%3D1%23bar')
  })
})
