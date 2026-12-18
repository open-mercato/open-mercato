import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  KMS_DRIVERS_CHECKSUM_FILE,
  KMS_DRIVERS_GENERATED_FILE,
  generateKmsDrivers,
} from '../kms-drivers'

let appDir: string
let outputDir: string

function createMockResolver(): PackageResolver {
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

function readGenerated(): string {
  return fs.readFileSync(path.join(outputDir, KMS_DRIVERS_GENERATED_FILE), 'utf8')
}

beforeEach(() => {
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-kms-drivers-'))
  fs.mkdirSync(path.join(appDir, 'src/providers'), { recursive: true })
  outputDir = path.join(appDir, '.mercato', 'generated')
})

afterEach(() => {
  fs.rmSync(appDir, { recursive: true, force: true })
})

describe('generateKmsDrivers', () => {
  it('emits an empty typed manifest when the app has no src/providers/kms file', async () => {
    const result = await generateKmsDrivers({ resolver: createMockResolver(), quiet: true })

    const content = readGenerated()
    expect(result.filesWritten).toEqual([path.join(outputDir, KMS_DRIVERS_GENERATED_FILE)])
    expect(content).toContain("import type { KmsDriverRegistration, KmsMaintenanceProfile } from '@open-mercato/shared/lib/encryption/kms-driver'")
    expect(content).toContain('export const kmsDrivers: ReadonlyArray<KmsDriverRegistration> = []')
    expect(content).toContain('export const kmsMaintenanceProfiles: Readonly<Record<string, KmsMaintenanceProfile>> = {}')
    expect(content).not.toContain('src/providers/kms\'')
    expect(fs.existsSync(path.join(outputDir, KMS_DRIVERS_CHECKSUM_FILE))).toBe(true)
  })

  it('re-exports the app manifest through a literal extensionless relative import', async () => {
    fs.writeFileSync(path.join(appDir, 'src/providers/kms.ts'), 'throw new Error("must not be evaluated")\n')

    await generateKmsDrivers({ resolver: createMockResolver(), quiet: true })

    const content = readGenerated()
    expect(content).toContain("import * as appKmsManifest from '../../src/providers/kms'")
    expect(content).toContain('export const kmsDrivers: ReadonlyArray<KmsDriverRegistration> = appKmsManifest.kmsDrivers')
    expect(content).toContain('export const kmsMaintenanceProfiles: Readonly<Record<string, KmsMaintenanceProfile>>')
    expect(path.resolve(outputDir, '../../src/providers/kms.ts')).toBe(path.join(appDir, 'src/providers/kms.ts'))
  })

  it('accepts a JavaScript manifest', async () => {
    fs.writeFileSync(path.join(appDir, 'src/providers/kms.js'), 'export const kmsDrivers = []\n')

    await generateKmsDrivers({ resolver: createMockResolver(), quiet: true })

    expect(readGenerated()).toContain("from '../../src/providers/kms'")
  })

  it('rejects ambiguous and unsupported manifest files', async () => {
    fs.writeFileSync(path.join(appDir, 'src/providers/kms.ts'), '')
    fs.writeFileSync(path.join(appDir, 'src/providers/kms.js'), '')
    await expect(generateKmsDrivers({ resolver: createMockResolver(), quiet: true })).rejects.toThrow(
      /Multiple KMS driver manifests/,
    )

    fs.rmSync(path.join(appDir, 'src/providers/kms.js'))
    fs.writeFileSync(path.join(appDir, 'src/providers/kms.mts'), '')
    await expect(generateKmsDrivers({ resolver: createMockResolver(), quiet: true })).rejects.toThrow(
      /Unsupported KMS driver manifest src\/providers\/kms\.mts/,
    )
  })

  it('is deterministic and leaves the output untouched on rerun', async () => {
    fs.writeFileSync(path.join(appDir, 'src/providers/kms.ts'), 'export const kmsDrivers = []\n')
    await generateKmsDrivers({ resolver: createMockResolver(), quiet: true })
    const first = readGenerated()

    const rerun = await generateKmsDrivers({ resolver: createMockResolver(), quiet: true })

    expect(rerun.filesWritten).toEqual([])
    expect(rerun.filesUnchanged).toEqual([path.join(outputDir, KMS_DRIVERS_GENERATED_FILE)])
    expect(readGenerated()).toBe(first)
  })

  it('switches back to the empty manifest when the app file is removed', async () => {
    fs.writeFileSync(path.join(appDir, 'src/providers/kms.ts'), 'export const kmsDrivers = []\n')
    await generateKmsDrivers({ resolver: createMockResolver(), quiet: true })
    fs.rmSync(path.join(appDir, 'src/providers/kms.ts'))

    const result = await generateKmsDrivers({ resolver: createMockResolver(), quiet: true })

    expect(result.filesWritten).toHaveLength(1)
    expect(readGenerated()).toContain('export const kmsDrivers: ReadonlyArray<KmsDriverRegistration> = []')
  })
})
