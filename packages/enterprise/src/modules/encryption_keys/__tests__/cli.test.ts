import cli from '../cli'
import { createEnterpriseKeyStorePool, discardKmsMaintenanceCheckpoint, runKmsRewrap } from '../lib'

jest.mock('../lib', () => ({
  EnterpriseKmsError: jest.requireActual('../lib/errors').EnterpriseKmsError,
  EnterpriseKeyStore: jest.fn(),
  requireEnterpriseKmsEnabled: jest.fn(),
  createEnterpriseKeyStorePool: jest.fn(() => ({ close: jest.fn() })),
  discardKmsMaintenanceCheckpoint: jest.fn(async () => ({ discardedEnvelopes: 1 })),
  runKmsRewrap: jest.fn(async () => ({ mode: 'preview' })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
  loadKmsMaintenanceManifestFromAppRoot: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/kms-driver', () => ({
  resolveKmsMaintenanceProfile: async () => ({ definition: { createAdapter: () => ({ close: jest.fn() }) } }),
}))

describe('encryption_keys rewrap modes', () => {
  const rewrap = cli.find((entry) => entry.command === 'rewrap')!
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(process.stdout, 'write').mockReturnValue(true)
  })
  afterEach(() => jest.restoreAllMocks())

  it.each([['--dry-run'], ['--resume', 'old']])('rejects discard with %s before opening a store', async (...args) => {
    await expect(rewrap.run(['--discard', 'checkpoint', ...args])).rejects.toMatchObject({ code: 'checkpoint_conflict' })
    expect(createEnterpriseKeyStorePool).not.toHaveBeenCalled()
    expect(discardKmsMaintenanceCheckpoint).not.toHaveBeenCalled()
    expect(runKmsRewrap).not.toHaveBeenCalled()
  })

  it('passes a standalone preview to the runner', async () => {
    await rewrap.run(['--source-profile', 'source', '--target-profile', 'target', '--dry-run', '--json'])
    expect(runKmsRewrap).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }))
    expect(discardKmsMaintenanceCheckpoint).not.toHaveBeenCalled()
  })

  it('only discards the explicitly selected checkpoint', async () => {
    await rewrap.run(['--discard', 'checkpoint', '--json'])
    expect(discardKmsMaintenanceCheckpoint).toHaveBeenCalledWith(expect.anything(), 'checkpoint')
    expect(runKmsRewrap).not.toHaveBeenCalled()
  })
})
