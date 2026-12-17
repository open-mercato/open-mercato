import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  RATE_LIMIT_PROVIDERS_GENERATED_FILE,
  generateRateLimitProviders,
} from '../rate-limit-providers'

describe('generateRateLimitProviders', () => {
  let appDir: string
  let outputDir: string

  beforeEach(() => {
    appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-rate-limit-providers-'))
    outputDir = path.join(appDir, '.mercato', 'generated')
  })

  afterEach(() => {
    fs.rmSync(appDir, { recursive: true, force: true })
  })

  function createResolver(): PackageResolver {
    return {
      getAppDir: () => appDir,
      getOutputDir: () => outputDir,
    } as unknown as PackageResolver
  }

  it('writes an empty registry when src/providers/rate-limit.ts is absent', async () => {
    await generateRateLimitProviders({ resolver: createResolver(), quiet: true })
    const content = fs.readFileSync(path.join(outputDir, RATE_LIMIT_PROVIDERS_GENERATED_FILE), 'utf8')
    expect(content).toContain('export const rateLimitProviders: RateLimitProviderRegistration[] = []')
  })

  it('re-exports rateLimitProviders when src/providers/rate-limit.ts exists', async () => {
    fs.mkdirSync(path.join(appDir, 'src', 'providers'), { recursive: true })
    fs.writeFileSync(path.join(appDir, 'src', 'providers', 'rate-limit.ts'), 'export const rateLimitProviders = []\n')

    await generateRateLimitProviders({ resolver: createResolver(), quiet: true })
    const content = fs.readFileSync(path.join(outputDir, RATE_LIMIT_PROVIDERS_GENERATED_FILE), 'utf8')
    expect(content).toContain("import { rateLimitProviders as appRateLimitProviders } from '../../src/providers/rate-limit'")
    expect(content).toContain('export const rateLimitProviders: RateLimitProviderRegistration[] = appRateLimitProviders')
  })

  it('rejects unsupported manifest extensions', async () => {
    fs.mkdirSync(path.join(appDir, 'src', 'providers'), { recursive: true })
    fs.writeFileSync(path.join(appDir, 'src', 'providers', 'rate-limit.mjs'), 'export const rateLimitProviders = []\n')

    await expect(generateRateLimitProviders({ resolver: createResolver(), quiet: true })).rejects.toThrow(
      /Unsupported rate-limit provider manifest/,
    )
  })
})
