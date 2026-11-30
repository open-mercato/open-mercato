import path from 'node:path'
import os from 'node:os'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import {
  PREBUILT_ARTIFACTS_ENV_VAR,
  assertPrebuiltArtifactsUsable,
  findMissingPrebuiltArtifacts,
  findPrebuiltBuildEnvironmentMismatches,
  resolvePrebuiltArtifactRequirements,
  resolvePrebuiltArtifactsMode,
} from '../integration'
import type { PrebuiltArtifactRequirement } from '../integration'

describe('prebuilt integration artifacts', () => {
  let tempDirectory: string

  beforeEach(async () => {
    tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'om-prebuilt-artifacts-'))
  })

  afterEach(async () => {
    await rm(tempDirectory, { recursive: true, force: true })
  })

  const writeArtifact = async (relativePath: string, contents = 'built'): Promise<string> => {
    const filePath = path.join(tempDirectory, relativePath)
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, contents, 'utf8')
    return filePath
  }

  const buildRequirements = (): PrebuiltArtifactRequirement[] => [
    {
      label: 'Next.js build output (BUILD_ID)',
      anyOf: [path.join(tempDirectory, '.mercato/next/BUILD_ID'), path.join(tempDirectory, '.next/BUILD_ID')],
    },
    { label: 'core package dist', anyOf: [path.join(tempDirectory, 'core/dist/index.js')] },
  ]

  describe('resolvePrebuiltArtifactsMode', () => {
    it('is off when the variable is unset, so default runs keep rebuilding', () => {
      expect(resolvePrebuiltArtifactsMode({})).toBe(false)
    })

    it.each(['1', 'true', 'yes', 'on'])('is on for %s', (value) => {
      expect(resolvePrebuiltArtifactsMode({ [PREBUILT_ARTIFACTS_ENV_VAR]: value })).toBe(true)
    })

    it.each(['0', 'false', 'no', '', 'garbage'])('is off for %s', (value) => {
      expect(resolvePrebuiltArtifactsMode({ [PREBUILT_ARTIFACTS_ENV_VAR]: value })).toBe(false)
    })
  })

  describe('resolvePrebuiltArtifactRequirements', () => {
    it('requires the Next build output and the generated module registry', () => {
      const labels = resolvePrebuiltArtifactRequirements().map((requirement) => requirement.label)
      expect(labels).toEqual(expect.arrayContaining(['Next.js build output (BUILD_ID)', 'generated module registry']))
      const nextRequirement = resolvePrebuiltArtifactRequirements()[0]
      expect(nextRequirement.anyOf.some((candidate) => candidate.endsWith(path.join('.mercato', 'next', 'BUILD_ID')))).toBe(true)
    })
  })

  describe('findMissingPrebuiltArtifacts', () => {
    it('reports every requirement when nothing was built', async () => {
      const missing = await findMissingPrebuiltArtifacts(buildRequirements())
      expect(missing.map((requirement) => requirement.label)).toEqual([
        'Next.js build output (BUILD_ID)',
        'core package dist',
      ])
    })

    it('accepts any one of the alternative paths', async () => {
      await writeArtifact('.next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await expect(findMissingPrebuiltArtifacts(buildRequirements())).resolves.toEqual([])
    })

    it('treats an empty file as missing', async () => {
      await writeArtifact('.mercato/next/BUILD_ID', '')
      await writeArtifact('core/dist/index.js')
      const missing = await findMissingPrebuiltArtifacts(buildRequirements())
      expect(missing.map((requirement) => requirement.label)).toEqual(['Next.js build output (BUILD_ID)'])
    })
  })

  describe('findPrebuiltBuildEnvironmentMismatches', () => {
    it('returns nothing when the runner injects no different build-shaping values', () => {
      const callerEnvironment = { OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_UMES_DEVTOOLS: 'true', OM_ENABLE_ENTERPRISE_MODULES: 'true' }
      const runtimeEnvironment = {
        ...callerEnvironment,
        NODE_ENV: 'production',
        OM_TEST_MODE: '1',
        DATABASE_URL: 'postgres://x',
        NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:43769',
      }
      expect(findPrebuiltBuildEnvironmentMismatches(callerEnvironment, runtimeEnvironment)).toEqual([])
    })

    it('flags build-shaping keys and NEXT_PUBLIC_* values the artifacts were not built with', () => {
      const callerEnvironment = { OM_ENABLE_ENTERPRISE_MODULES: 'true', NEXT_PUBLIC_ONLY_AT_BUILD: 'x' }
      const runtimeEnvironment = {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_INTEGRATION_TEST: 'true',
        NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
      }
      expect(findPrebuiltBuildEnvironmentMismatches(callerEnvironment, runtimeEnvironment)).toEqual([
        'NEXT_PUBLIC_ONLY_AT_BUILD',
        'NEXT_PUBLIC_UMES_DEVTOOLS',
        'OM_INTEGRATION_TEST',
      ])
    })

    it('treats an unset module flag as false and compares boolean tokens by meaning', () => {
      const callerEnvironment = { OM_INTEGRATION_TEST: '1', NEXT_PUBLIC_UMES_DEVTOOLS: 'true' }
      const runtimeEnvironment = {
        OM_ENABLE_ENTERPRISE_MODULES: 'false',
        OM_INTEGRATION_TEST: 'true',
        NEXT_PUBLIC_UMES_DEVTOOLS: 'yes',
      }
      expect(findPrebuiltBuildEnvironmentMismatches(callerEnvironment, runtimeEnvironment)).toEqual([])
    })
  })

  describe('assertPrebuiltArtifactsUsable', () => {
    it('fails loudly with an [internal] error when artifacts are missing', async () => {
      await expect(
        assertPrebuiltArtifactsUsable({ callerEnvironment: {}, runtimeEnvironment: {}, requirements: buildRequirements() }),
      ).rejects.toThrow(/^\[internal\] OM_INTEGRATION_PREBUILT_ARTIFACTS is set but prebuilt artifacts are missing: Next\.js build output/)
    })

    it('fails loudly when the build environment differs from the runner environment', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await expect(
        assertPrebuiltArtifactsUsable({
          callerEnvironment: {},
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true' },
          requirements: buildRequirements(),
        }),
      ).rejects.toThrow(/^\[internal\] .*OM_INTEGRATION_TEST \(build env "", runner "true"\)/)
    })

    it('passes when artifacts exist and the environments agree', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await expect(
        assertPrebuiltArtifactsUsable({
          callerEnvironment: { OM_INTEGRATION_TEST: 'true' },
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true', NODE_ENV: 'production' },
          requirements: buildRequirements(),
        }),
      ).resolves.toBeUndefined()
    })
  })
})
