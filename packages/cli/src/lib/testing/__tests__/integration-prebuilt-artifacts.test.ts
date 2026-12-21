import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import {
  PREBUILT_ARTIFACTS_ENV_VAR,
  PREBUILT_BUILD_ENV_RECORD_FILE,
  assertPrebuiltArtifactsUsable,
  buildEnvironmentFingerprint,
  findMissingPrebuiltArtifacts,
  findPrebuiltBuildEnvironmentMismatches,
  pickBuildShapingEnvironment,
  readPrebuiltBuildEnvironmentRecord,
  resolveEphemeralBuildDecision,
  resolvePrebuiltArtifactRequirements,
  resolvePrebuiltArtifactsMode,
  resolvePrebuiltSourceRevision,
  writePrebuiltBuildEnvironmentRecord,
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

  const buildOutputDirectories = (): string[] => [
    path.join(tempDirectory, '.mercato/next'),
    path.join(tempDirectory, '.next'),
  ]

  const builtCommit = 'a'.repeat(40)
  const builtSource = { commit: builtCommit }
  const sameSource = () => ({ commit: builtCommit, changedFiles: [] })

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
    it('returns nothing when the runner uses the values the app was built with', () => {
      const builtEnvironment = { OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_UMES_DEVTOOLS: 'true', OM_ENABLE_ENTERPRISE_MODULES: 'true' }
      const runtimeEnvironment = {
        ...builtEnvironment,
        NODE_ENV: 'production',
        OM_TEST_MODE: '1',
        DATABASE_URL: 'postgres://x',
        NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:43769',
      }
      expect(findPrebuiltBuildEnvironmentMismatches(builtEnvironment, runtimeEnvironment)).toEqual([])
    })

    it('flags build-shaping keys and NEXT_PUBLIC_* values the artifacts were not built with', () => {
      const builtEnvironment = { OM_ENABLE_ENTERPRISE_MODULES: 'true', NEXT_PUBLIC_ONLY_AT_BUILD: 'x' }
      const runtimeEnvironment = {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_INTEGRATION_TEST: 'true',
        NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
      }
      expect(findPrebuiltBuildEnvironmentMismatches(builtEnvironment, runtimeEnvironment)).toEqual([
        'NEXT_PUBLIC_ONLY_AT_BUILD',
        'NEXT_PUBLIC_UMES_DEVTOOLS',
        'OM_INTEGRATION_TEST',
      ])
    })

    it('treats an unset module flag as false and compares module flag boolean tokens by meaning', () => {
      const builtEnvironment = { OM_INTEGRATION_TEST: '1', NEXT_PUBLIC_UMES_DEVTOOLS: 'true' }
      const runtimeEnvironment = {
        OM_ENABLE_ENTERPRISE_MODULES: 'false',
        OM_INTEGRATION_TEST: 'true',
        NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
      }
      expect(findPrebuiltBuildEnvironmentMismatches(builtEnvironment, runtimeEnvironment)).toEqual([])
    })

    it('compares NEXT_PUBLIC_* values literally, because client code reads the exact inlined string', () => {
      expect(findPrebuiltBuildEnvironmentMismatches(
        { NEXT_PUBLIC_UMES_DEVTOOLS: '1' },
        { NEXT_PUBLIC_UMES_DEVTOOLS: 'true' },
      )).toEqual(['NEXT_PUBLIC_UMES_DEVTOOLS'])
    })

    it.each(['NEXT_PUBLIC_UMES_DEVTOOLS', 'SELF_SERVICE_ONBOARDING_ENABLED'])(
      'preserves whitespace when comparing %s',
      (key) => {
        expect(findPrebuiltBuildEnvironmentMismatches({ [key]: 'true ' }, { [key]: 'true' })).toEqual([key])
      },
    )

    it('rejects a prebuilt app compiled without Data Exit when the suite enables it', () => {
      expect(findPrebuiltBuildEnvironmentMismatches(
        {},
        { OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT: 'true' },
      )).toEqual(['OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT'])
    })

    it('rejects a prebuilt app compiled without Marketing Automation when the suite enables it', () => {
      expect(findPrebuiltBuildEnvironmentMismatches(
        {},
        { OM_ENABLE_MARKETING_AUTOMATION: 'true' },
      )).toEqual(['OM_ENABLE_MARKETING_AUTOMATION'])
    })

    it('changes build cache fingerprint when OM_ENABLE_MARKETING_AUTOMATION changes', () => {
      const disabled = buildEnvironmentFingerprint({ NODE_ENV: 'production' })
      const enabled = buildEnvironmentFingerprint({
        NODE_ENV: 'production',
        OM_ENABLE_MARKETING_AUTOMATION: 'true',
      })
      expect(enabled).not.toBe(disabled)
      expect(pickBuildShapingEnvironment({ OM_ENABLE_MARKETING_AUTOMATION: 'true', UNRELATED: '1' })).toEqual({
        OM_ENABLE_MARKETING_AUTOMATION: 'true',
      })
    })

    it('does not compare the per-run NEXT_PUBLIC_APP_URL', () => {
      expect(findPrebuiltBuildEnvironmentMismatches(
        { NEXT_PUBLIC_APP_URL: '' },
        { NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:43769' },
      )).toEqual([])
    })
  })

  describe('pickBuildShapingEnvironment', () => {
    it('keeps the build-shaping keys and every NEXT_PUBLIC_* value, including the app URL', () => {
      expect(pickBuildShapingEnvironment({
        OM_INTEGRATION_TEST: 'true',
        NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
        NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:43769',
        DATABASE_URL: 'postgres://x',
        JWT_SECRET: 'not-recorded',
      })).toEqual({
        NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:43769',
        NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
        OM_INTEGRATION_TEST: 'true',
      })
    })
  })

  describe('resolvePrebuiltSourceRevision', () => {
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: tempDirectory, encoding: 'utf8' })
      if (result.status !== 0) throw new Error(`[internal] git ${args.join(' ')} failed: ${result.stderr}`)
      return result.stdout.trim()
    }

    it('returns null outside a git checkout', () => {
      expect(resolvePrebuiltSourceRevision(tempDirectory)).toBeNull()
    })

    it('pins the commit and lists uncommitted tracked changes, ignoring untracked files', async () => {
      git('init', '-q')
      await writeArtifact('src/page.ts', 'export const version = 1\n')
      git('add', '.')
      git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init')
      const commit = git('rev-parse', 'HEAD')
      expect(resolvePrebuiltSourceRevision(tempDirectory)).toEqual({ commit, changedFiles: [] })

      await writeArtifact('app-build.tar.gz', 'untracked')
      expect(resolvePrebuiltSourceRevision(tempDirectory)).toEqual({ commit, changedFiles: [] })

      await writeArtifact('src/page.ts', 'export const version = 2\n')
      expect(resolvePrebuiltSourceRevision(tempDirectory)).toEqual({ commit, changedFiles: ['src/page.ts'] })
    })
  })

  describe('build environment record', () => {
    it('refuses to record when there is no build output', async () => {
      await expect(
        writePrebuiltBuildEnvironmentRecord({
          environment: {},
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: sameSource,
        }),
      ).rejects.toThrow(/^\[internal\] No Next\.js build output \(BUILD_ID\)/)
    })

    it('refuses to record when the source revision cannot be determined', async () => {
      await writeArtifact('.next/BUILD_ID')
      await expect(
        writePrebuiltBuildEnvironmentRecord({
          environment: {},
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: () => null,
        }),
      ).rejects.toThrow(/^\[internal\] Cannot determine the source revision/)
    })

    it('refuses to record a build made from uncommitted changes, since no commit describes it', async () => {
      await writeArtifact('.next/BUILD_ID')
      await expect(
        writePrebuiltBuildEnvironmentRecord({
          environment: {},
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: () => ({ commit: builtCommit, changedFiles: ['apps/mercato/src/page.tsx'] }),
        }),
      ).rejects.toThrow(/^\[internal\] Cannot record a build made from uncommitted changes \(apps\/mercato\/src\/page\.tsx\)/)
    })

    it('writes the record next to the BUILD_ID it describes and reads it back', async () => {
      await writeArtifact('.next/BUILD_ID')
      const written = await writePrebuiltBuildEnvironmentRecord({
        environment: { OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_UMES_DEVTOOLS: 'true', SECRET_TOKEN: 'x' },
        buildOutputDirectories: buildOutputDirectories(),
        resolveSourceRevision: sameSource,
      })
      expect(written.recordPath).toBe(path.join(tempDirectory, '.next', PREBUILT_BUILD_ENV_RECORD_FILE))
      expect(await readFile(written.recordPath, 'utf8')).not.toContain('SECRET_TOKEN')
      await expect(readPrebuiltBuildEnvironmentRecord(buildOutputDirectories())).resolves.toEqual({
        recordPath: written.recordPath,
        environment: { NEXT_PUBLIC_UMES_DEVTOOLS: 'true', OM_INTEGRATION_TEST: 'true' },
        source: builtSource,
      })
    })

    it('reads nothing when the build has no record', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await expect(readPrebuiltBuildEnvironmentRecord(buildOutputDirectories())).resolves.toBeNull()
    })

    it('rejects a malformed record instead of trusting it', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact(`.mercato/next/${PREBUILT_BUILD_ENV_RECORD_FILE}`, JSON.stringify({ version: 2, environment: { OM_INTEGRATION_TEST: true }, source: builtSource }))
      await expect(readPrebuiltBuildEnvironmentRecord(buildOutputDirectories())).rejects.toThrow(/^\[internal\] .*not a valid build environment record/)
    })

    it('rejects a record without a source revision, such as one written before revisions were recorded', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact(`.mercato/next/${PREBUILT_BUILD_ENV_RECORD_FILE}`, JSON.stringify({ version: 1, environment: {} }))
      await expect(readPrebuiltBuildEnvironmentRecord(buildOutputDirectories())).rejects.toThrow(/^\[internal\] .*not a valid build environment record/)
    })
  })

  describe('assertPrebuiltArtifactsUsable', () => {
    const writeRecord = (environment: Record<string, string>) =>
      writeArtifact(`.mercato/next/${PREBUILT_BUILD_ENV_RECORD_FILE}`, JSON.stringify({ version: 2, environment, source: builtSource }))

    it('fails loudly with an [internal] error when artifacts are missing', async () => {
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: {},
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: sameSource,
        }),
      ).rejects.toThrow(/^\[internal\] OM_INTEGRATION_PREBUILT_ARTIFACTS is set but prebuilt artifacts are missing: Next\.js build output/)
    })

    it('fails loudly when the build did not record its environment', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true' },
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: sameSource,
        }),
      ).rejects.toThrow(/^\[internal\] .*has no om-integration-build-env\.json.*yarn mercato test record-build-env/)
    })

    it('fails loudly when the app was built with different values than the runner uses', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await writeRecord({ OM_INTEGRATION_TEST: 'true' })
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_UMES_DEVTOOLS: 'true' },
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: sameSource,
        }),
      ).rejects.toThrow(/^\[internal\] .*NEXT_PUBLIC_UMES_DEVTOOLS \(built "", runner "true"\)/)
    })

    it('fails loudly when the app was built from an older commit than the checkout', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await writeRecord({ OM_INTEGRATION_TEST: 'true' })
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true' },
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: () => ({ commit: 'b'.repeat(40), changedFiles: [] }),
        }),
      ).rejects.toThrow(/^\[internal\] .*built from commit a{40} and the checkout is at b{40}/)
    })

    it('only warns about uncommitted checkout changes, since an earlier test run may touch tracked files', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await writeRecord({ OM_INTEGRATION_TEST: 'true' })
      try {
        await expect(
          assertPrebuiltArtifactsUsable({
            runtimeEnvironment: { OM_INTEGRATION_TEST: 'true' },
            requirements: buildRequirements(),
            buildOutputDirectories: buildOutputDirectories(),
            resolveSourceRevision: () => ({ commit: builtCommit, changedFiles: ['packages/core/src/edited.ts'] }),
          }),
        ).resolves.toBeUndefined()
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('uncommitted changes the prebuilt app does not include: packages/core/src/edited.ts'))
      } finally {
        warn.mockRestore()
      }
    })

    it('fails loudly when the current source revision cannot be determined', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await writeRecord({ OM_INTEGRATION_TEST: 'true' })
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true' },
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: () => null,
        }),
      ).rejects.toThrow(/^\[internal\] .*current source revision cannot be determined/)
    })

    it.each(['https://other.example.com', ' '])('rejects a nonempty baked NEXT_PUBLIC_APP_URL (%j)', async (appUrl) => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await writeRecord({ OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_APP_URL: appUrl })
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:43769' },
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: sameSource,
        }),
      ).rejects.toThrow('inlined a fixed app URL: NEXT_PUBLIC_APP_URL')
    })

    it('fails loudly when NEXT_PUBLIC_UMES_DEVTOOLS was built as 1 but the runner expects true', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await writeRecord({ OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_UMES_DEVTOOLS: '1' })
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: { OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_UMES_DEVTOOLS: 'true' },
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: sameSource,
        }),
      ).rejects.toThrow(/^\[internal\] .*NEXT_PUBLIC_UMES_DEVTOOLS \(built "1", runner "true"\)/)
    })

    it('passes when artifacts exist and the recorded environment matches the runner', async () => {
      await writeArtifact('.mercato/next/BUILD_ID')
      await writeArtifact('core/dist/index.js')
      await writeRecord({ OM_INTEGRATION_TEST: 'true', NEXT_PUBLIC_UMES_DEVTOOLS: 'true' })
      await expect(
        assertPrebuiltArtifactsUsable({
          runtimeEnvironment: {
            OM_INTEGRATION_TEST: 'true',
            NEXT_PUBLIC_UMES_DEVTOOLS: 'true',
            NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:43769',
            NODE_ENV: 'production',
          },
          requirements: buildRequirements(),
          buildOutputDirectories: buildOutputDirectories(),
          resolveSourceRevision: sameSource,
        }),
      ).resolves.toBeUndefined()
    })
  })

  describe('resolveEphemeralBuildDecision', () => {
    const baseOptions = {
      logPrefix: 'test',
      forceRebuild: false,
      buildCacheTtlSeconds: 600,
      environmentFingerprint: 'fingerprint',
      buildToolEnvironment: { OM_INTEGRATION_TEST: 'true' },
      prebuiltArtifactsRequested: false,
    }
    const buildDependencies = (overrides: { cacheValid?: boolean } = {}) => ({
      assertPrebuiltArtifactsUsable: jest.fn().mockResolvedValue(undefined),
      buildSourceFingerprint: jest.fn().mockResolvedValue('source-fingerprint'),
      shouldRebuildBuildArtifacts: jest.fn().mockResolvedValue(!(overrides.cacheValid ?? false)),
    })

    beforeEach(() => {
      jest.spyOn(console, 'log').mockImplementation(() => undefined)
      jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('uses the prebuilt artifacts without fingerprinting sources or writing the build cache', async () => {
      const dependencies = buildDependencies()
      await expect(
        resolveEphemeralBuildDecision({ ...baseOptions, prebuiltArtifactsRequested: true }, dependencies),
      ).resolves.toEqual({ mode: 'prebuilt', sourceFingerprint: null, shouldPersistBuildCache: false })
      expect(dependencies.assertPrebuiltArtifactsUsable).toHaveBeenCalledWith({
        runtimeEnvironment: baseOptions.buildToolEnvironment,
      })
      expect(dependencies.buildSourceFingerprint).not.toHaveBeenCalled()
      expect(dependencies.shouldRebuildBuildArtifacts).not.toHaveBeenCalled()
    })

    it('propagates the prebuilt check failure instead of falling back to a rebuild', async () => {
      const dependencies = buildDependencies()
      dependencies.assertPrebuiltArtifactsUsable.mockRejectedValue(new Error('[internal] artifacts missing'))
      await expect(
        resolveEphemeralBuildDecision({ ...baseOptions, prebuiltArtifactsRequested: true }, dependencies),
      ).rejects.toThrow('[internal] artifacts missing')
      expect(dependencies.buildSourceFingerprint).not.toHaveBeenCalled()
    })

    it('lets --force-rebuild win over the prebuilt switch', async () => {
      const dependencies = buildDependencies({ cacheValid: true })
      await expect(
        resolveEphemeralBuildDecision({ ...baseOptions, prebuiltArtifactsRequested: true, forceRebuild: true }, dependencies),
      ).resolves.toEqual({ mode: 'rebuild', sourceFingerprint: 'source-fingerprint', shouldPersistBuildCache: true })
      expect(dependencies.assertPrebuiltArtifactsUsable).not.toHaveBeenCalled()
      expect(dependencies.shouldRebuildBuildArtifacts).not.toHaveBeenCalled()
    })

    it('reuses the runner build cache when it is valid', async () => {
      const dependencies = buildDependencies({ cacheValid: true })
      await expect(resolveEphemeralBuildDecision(baseOptions, dependencies)).resolves.toEqual({
        mode: 'cached',
        sourceFingerprint: 'source-fingerprint',
        shouldPersistBuildCache: true,
      })
      expect(dependencies.shouldRebuildBuildArtifacts).toHaveBeenCalledWith(600, 'test', {
        environmentFingerprint: 'fingerprint',
        precomputedSourceFingerprint: 'source-fingerprint',
      })
    })

    it('rebuilds without persisting the cache when the cache check fails', async () => {
      const dependencies = buildDependencies()
      dependencies.buildSourceFingerprint.mockRejectedValue(new Error('disk gone'))
      await expect(resolveEphemeralBuildDecision(baseOptions, dependencies)).resolves.toEqual({
        mode: 'rebuild',
        sourceFingerprint: null,
        shouldPersistBuildCache: false,
      })
    })
  })
})
