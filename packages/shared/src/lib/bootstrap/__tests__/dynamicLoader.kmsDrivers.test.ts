import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetKmsDriverStateForTests } from '../../encryption/kms-driver'
import { prepareKmsDriverFromAppRoot } from '../dynamicLoader'
import { build } from 'esbuild'

jest.mock('esbuild', () => ({ build: jest.fn(), stop: jest.fn(async () => {}) }))

it('applies the startup deadline while the Node loader compiles the selected app manifest', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-kms-manifest-deadline-'))
  const oldEnv = process.env
  const generated = path.join(appRoot, '.mercato', 'generated')
  fs.mkdirSync(generated, { recursive: true })
  fs.writeFileSync(path.join(appRoot, 'tsconfig.json'), '{}')
  fs.writeFileSync(path.join(generated, 'kms-drivers.generated.ts'), 'export const kmsDrivers = []')
  let failCompile: (error: Error) => void = () => {}
  jest.mocked(build).mockImplementationOnce(() => new Promise((_resolve, reject) => { failCompile = reject }))
  process.env = { ...oldEnv, OM_KMS_DRIVER: 'fixture/key-store', OM_KMS_DRIVER_STARTUP_TIMEOUT_MS: '50', TENANT_DATA_ENCRYPTION: 'yes' }
  try {
    await expect(prepareKmsDriverFromAppRoot(appRoot)).rejects.toMatchObject({ code: 'unavailable' })
    expect(build).toHaveBeenCalledTimes(1)
  } finally {
    failCompile(new Error('fixture compiler stopped'))
    process.env = oldEnv
    await resetKmsDriverStateForTests()
    fs.rmSync(appRoot, { recursive: true, force: true })
  }
})
