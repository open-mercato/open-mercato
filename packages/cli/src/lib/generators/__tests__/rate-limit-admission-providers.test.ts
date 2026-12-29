import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  generateRateLimitAdmissionProviders,
  RATE_LIMIT_ADMISSION_PROVIDERS_GENERATED_FILE,
} from '../rate-limit-admission-providers'

function createTempResolver(appDir: string): PackageResolver {
  const outputDir = path.join(appDir, '.mercato', 'generated')
  fs.mkdirSync(outputDir, { recursive: true })
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

describe('generateRateLimitAdmissionProviders', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-rl-admission-gen-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('writes an empty registry when src/providers/rate-limit-admission.ts is absent', async () => {
    const resolver = createTempResolver(tmpDir)
    const result = await generateRateLimitAdmissionProviders({ resolver, quiet: true })
    expect(result.errors).toEqual([])
    const outFile = path.join(resolver.getOutputDir(), RATE_LIMIT_ADMISSION_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain('export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = []')
  })

  it('re-exports rateLimitAdmissionProviders when src/providers/rate-limit-admission.ts exists', async () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    fs.writeFileSync(path.join(providerDir, 'rate-limit-admission.ts'), 'export const rateLimitAdmissionProviders = []\n')

    const resolver = createTempResolver(tmpDir)
    const result = await generateRateLimitAdmissionProviders({ resolver, quiet: true })
    expect(result.errors).toEqual([])
    const outFile = path.join(resolver.getOutputDir(), RATE_LIMIT_ADMISSION_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain("import { rateLimitAdmissionProviders as appRateLimitAdmissionProviders } from '../../src/providers/rate-limit-admission'")
  })

  it('rejects unsupported manifest extensions', async () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    fs.writeFileSync(path.join(providerDir, 'rate-limit-admission.mts'), 'export const rateLimitAdmissionProviders = []\n')

    const resolver = createTempResolver(tmpDir)
    await expect(generateRateLimitAdmissionProviders({ resolver, quiet: true })).rejects.toThrow(
      /Unsupported rate-limit admission provider manifest/,
    )
  })
})
