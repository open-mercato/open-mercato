/** @jest-environment node */

const mockRequireWriteDek = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/toggles'),
  isTenantDataEncryptionEnabled: () => true,
}))

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/kms'),
  createKmsService: () => ({}),
}))

jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  TenantDataEncryptionService: jest.fn().mockImplementation(() => ({
    requireWriteDek: mockRequireWriteDek,
    runWithPinnedWriteDek: jest.fn(),
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

import {
  DerivedUserPasswordRequiredError,
  setupInitialTenant,
} from '@open-mercato/core/modules/auth/lib/setup-app'

describe('setupInitialTenant provisions the tenant key only after the setup input is valid', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
    mockRequireWriteDek.mockReset()
  })

  it('creates no tenant key when production derived-user passwords are missing', async () => {
    process.env = { ...originalEnv, NODE_ENV: 'production' }
    delete process.env.OM_INIT_ADMIN_PASSWORD
    delete process.env.OM_INIT_EMPLOYEE_PASSWORD
    const transactional = jest.fn()
    const em = { transactional } as never

    await expect(
      setupInitialTenant(em, {
        orgName: 'Acme',
        primaryUser: { email: 'owner@example.com', password: 'Str0ng!Passw0rd-1' },
        modules: [],
      }),
    ).rejects.toBeInstanceOf(DerivedUserPasswordRequiredError)

    expect(mockRequireWriteDek).not.toHaveBeenCalled()
    expect(transactional).not.toHaveBeenCalled()
  })

  it('creates no tenant key when the primary user password fails the policy', async () => {
    const transactional = jest.fn()
    const em = { transactional } as never

    await expect(
      setupInitialTenant(em, {
        orgName: 'Acme',
        primaryUser: { email: 'owner@example.com', password: 'x' },
        includeDerivedUsers: false,
        modules: [],
      }),
    ).rejects.toThrow()

    expect(mockRequireWriteDek).not.toHaveBeenCalled()
    expect(transactional).not.toHaveBeenCalled()
  })
})
