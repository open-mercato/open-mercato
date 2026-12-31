import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { requirePackageBuild } from './package-build-artifacts.js'
import { stripPrivateEnterpriseDependencies } from '../index.js'
import { isEnterpriseDistributionSelected, isPrivateEnterprisePackage } from '../setup/tools/shared.js'

const pkgRoot = fileURLToPath(new URL('../../', import.meta.url))
const distBin = path.join(pkgRoot, 'dist', 'index.js')

requirePackageBuild(pkgRoot)

const PRIVATE_REGISTRY_ENV_KEYS = [
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'YARN_NPM_AUTH_TOKEN',
  'YARN_NPM_IDENT_AUTH',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OM_REGISTRY_TOKEN',
] as const

function runCreateApp(
  targetDir: string,
  extraArgs: string[],
  envOverrides: Record<string, string | undefined> = {},
): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OM_SKIP_EXTERNAL_SKILLS: '1',
  }
  delete env.OM_ENABLE_ENTERPRISE_MODULES
  for (const key of PRIVATE_REGISTRY_ENV_KEYS) {
    delete env[key]
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }

  execFileSync(process.execPath, [distBin, targetDir, ...extraArgs], {
    cwd: pkgRoot,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function collectSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(abs))
    } else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) {
      files.push(abs)
    }
  }
  return files
}

test('isEnterpriseDistributionSelected reflects OM_ENABLE_ENTERPRISE_MODULES only', () => {
  assert.equal(isEnterpriseDistributionSelected({}), false)
  assert.equal(isEnterpriseDistributionSelected({ OM_ENABLE_ENTERPRISE_MODULES: 'false' }), false)
  assert.equal(isEnterpriseDistributionSelected({ OM_ENABLE_ENTERPRISE_MODULES: '0' }), false)
  assert.equal(isEnterpriseDistributionSelected({ OM_ENABLE_ENTERPRISE_MODULES: 'off' }), false)
  assert.equal(isEnterpriseDistributionSelected({ OM_ENABLE_ENTERPRISE_MODULES: 'true' }), true)
  assert.equal(isEnterpriseDistributionSelected({ OM_ENABLE_ENTERPRISE_MODULES: '1' }), true)
  assert.equal(isEnterpriseDistributionSelected({ OM_ENABLE_ENTERPRISE_MODULES: 'yes' }), true)
  assert.equal(isEnterpriseDistributionSelected({ OM_ENABLE_ENTERPRISE_MODULES: 'on' }), true)
})

test('stripPrivateEnterpriseDependencies removes private Enterprise packages across dependency sections', () => {
  const rendered = stripPrivateEnterpriseDependencies(JSON.stringify({
    name: 'public-app',
    dependencies: {
      '@open-mercato/core': '0.11.0',
      '@open-mercato/enterprise': '0.11.0',
      '@open-mercato/enterprise-queue-kafka': '0.11.0',
      next: '16.4.5',
    },
    devDependencies: {
      '@open-mercato/enterprise-evals': '0.11.0',
      typescript: '^6.0.3',
    },
    optionalDependencies: {
      '@open-mercato/enterprise-ocr-provider-google': '0.11.0',
      ioredis: '^6.0.0',
    },
  }, null, 2))

  const parsed = JSON.parse(rendered) as Record<string, Record<string, string>>
  assert.deepEqual(parsed.dependencies, {
    '@open-mercato/core': '0.11.0',
    next: '16.4.5',
  })
  assert.deepEqual(parsed.devDependencies, {
    typescript: '^6.0.3',
  })
  assert.deepEqual(parsed.optionalDependencies, {
    ioredis: '^6.0.0',
  })
})

for (const preset of ['classic', 'empty'] as const) {
  test(`public ${preset} scaffold omits private Enterprise dependency, agent_examples, and static Enterprise imports`, () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), `om-public-dist-${preset}-`))
    try {
      const target = path.join(parent, `public-${preset}-app`)
      runCreateApp(target, ['--preset', preset, '--agents', 'none', '--no-init-git'])

      const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
        optionalDependencies?: Record<string, string>
      }
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
        const privateDeps = Object.keys(pkg[section] ?? {}).filter((name) => isPrivateEnterprisePackage(name))
        assert.deepEqual(privateDeps, [], `${preset} public scaffold ${section} must not list private Enterprise packages`)
      }
      assert.ok(pkg.dependencies?.['@open-mercato/core'], `${preset} public scaffold must keep @open-mercato/core`)

      assert.equal(
        fs.existsSync(path.join(target, 'src', 'modules', 'agent_examples')),
        false,
        `${preset} public scaffold must not copy Enterprise-only src/modules/agent_examples`,
      )
      assert.equal(
        fs.existsSync(path.join(target, 'src', 'modules', 'example')),
        true,
        `${preset} public scaffold must preserve public src/modules/example`,
      )
      assert.equal(
        fs.existsSync(path.join(target, 'src', '__tests__', 'privacy-coverage.test.ts')),
        true,
        `${preset} public scaffold must preserve src/__tests__/privacy-coverage.test.ts`,
      )

      const instrumentation = fs.readFileSync(path.join(target, 'src', 'instrumentation.ts'), 'utf8')
      assert.equal(
        instrumentation.includes('@open-mercato/enterprise'),
        false,
        'public scaffold src/instrumentation.ts must not reference @open-mercato/enterprise',
      )
      assert.doesNotMatch(
        instrumentation,
        /webpackIgnore|turbopackIgnore|enabledModuleIds\.includes\('maintenance'\)/,
      )
      assert.match(
        instrumentation,
        /await import\('@\/\.mercato\/generated\/instrumentation-hooks\.generated'\)/,
      )

      // No active code file in a public scaffold may import from @open-mercato/enterprise*.
      for (const filePath of collectSourceFiles(path.join(target, 'src'))) {
        const content = fs.readFileSync(filePath, 'utf8')
        const withoutBlockComments = content.replace(/\/\*[\s\S]*?\*\//g, '')
        const withoutLineComments = withoutBlockComments.replace(/^\s*\/\/.*$/gm, '')
        assert.equal(
          /\b(?:import|from)\s*\(?['"]@open-mercato\/enterprise(?:[/'"]|-)/.test(withoutLineComments),
          false,
          `public scaffold file ${path.relative(target, filePath)} must not import @open-mercato/enterprise*`,
        )
      }
    } finally {
      fs.rmSync(parent, { recursive: true, force: true })
    }
  })
}

test('Enterprise scaffold preserves @open-mercato/enterprise dependency and src/modules/agent_examples', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'om-enterprise-dist-'))
  try {
    const target = path.join(parent, 'enterprise-app')
    runCreateApp(
      target,
      ['--preset', 'classic', '--agents', 'none', '--no-init-git'],
      { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    )

    const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    assert.ok(pkg.dependencies?.['@open-mercato/enterprise'], 'Enterprise scaffold must keep @open-mercato/enterprise dependency')
    assert.equal(
      fs.existsSync(path.join(target, 'src', 'modules', 'agent_examples', 'ai-agents.ts')),
      true,
      'Enterprise scaffold must preserve src/modules/agent_examples',
    )
    assert.equal(
      fs.existsSync(path.join(target, 'src', 'modules', 'agent_examples', 'lib', 'policyCheckIntegrity.ts')),
      true,
    )
    assert.equal(
      fs.existsSync(path.join(target, 'src', 'modules', 'agent_examples', 'lib', 'policyFindingConfidence.ts')),
      true,
    )
  } finally {
    fs.rmSync(parent, { recursive: true, force: true })
  }
})
