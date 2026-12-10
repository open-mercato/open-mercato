import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '../..')
const packagesDir = path.join(rootDir, 'packages')
const expectedRepositoryUrl = 'https://github.com/open-mercato/open-mercato'
const defaultLicense = 'MIT'
const licenseExceptions = new Map([['enterprise', 'SEE LICENSE IN LICENSE.md']])

async function readPackageJson(packageDir) {
  const packageJsonPath = path.join(packagesDir, packageDir, 'package.json')
  const contents = await readFile(packageJsonPath, 'utf8')
  return JSON.parse(contents)
}

test('publishable packages declare repository metadata required by publish-packages.sh', async () => {
  const packageDirs = await readdir(packagesDir, { withFileTypes: true })
  const failures = []

  for (const entry of packageDirs) {
    if (!entry.isDirectory()) continue

    const packageJson = await readPackageJson(entry.name)
    if (packageJson.private === true) continue

    const packagePath = `packages/${entry.name}`
    if (packageJson.repository?.url !== expectedRepositoryUrl) {
      failures.push(`${packagePath}: repository.url must be ${expectedRepositoryUrl}`)
    }

    if (packageJson.repository?.directory !== packagePath) {
      failures.push(`${packagePath}: repository.directory must be ${packagePath}`)
    }
  }

  assert.deepEqual(failures, [])
})

test('publishable packages declare an SPDX license consumers can classify', async () => {
  const packageDirs = await readdir(packagesDir, { withFileTypes: true })
  const failures = []

  for (const entry of packageDirs) {
    if (!entry.isDirectory()) continue

    const packageJson = await readPackageJson(entry.name)
    if (packageJson.private === true) continue

    const packagePath = `packages/${entry.name}`
    const expectedLicense = licenseExceptions.get(entry.name) ?? defaultLicense
    if (packageJson.license !== expectedLicense) {
      failures.push(`${packagePath}: license must be ${expectedLicense}, got ${packageJson.license || '(none)'}`)
    }
  }

  assert.deepEqual(failures, [])
})

// Published packages resolve `types` to the declarations the build emits into dist
// (scripts/lib/emit-declarations.mjs); consumers then type-check against .d.ts files,
// which `skipLibCheck` skips, instead of re-checking our sources. Inside the monorepo,
// tsconfig.base.json sets the `@open-mercato/source` custom condition, which must come
// first so workspace code keeps resolving sources without a build.
// packages/enterprise is maintained by the core team only (CONTRIBUTING.md § Enterprise
// Module Contributions); its manifest moves to the same shape separately.
const declarationShapeExceptions = new Set(['enterprise'])
const isDistDeclaration = (value) => typeof value === 'string' && value.startsWith('./dist/') && value.endsWith('.d.ts')

test('package exports publish declarations from dist and keep sources behind @open-mercato/source', async () => {
  const packageDirs = await readdir(packagesDir, { withFileTypes: true })
  const failures = []

  for (const entry of packageDirs) {
    if (!entry.isDirectory() || declarationShapeExceptions.has(entry.name)) continue

    const packageJson = await readPackageJson(entry.name)
    if (packageJson.types !== undefined && !isDistDeclaration(packageJson.types)) {
      failures.push(`packages/${entry.name} types: must be one ./dist/**/*.d.ts path, got ${JSON.stringify(packageJson.types)}`)
    }
    for (const field of ['exports', 'imports']) {
      for (const [subpath, target] of Object.entries(packageJson[field] ?? {})) {
        if (!target || typeof target !== 'object' || Array.isArray(target) || !('types' in target)) continue
        const label = `packages/${entry.name} ${field}["${subpath}"]`
        const { types } = target
        if (!isDistDeclaration(types)) {
          failures.push(`${label}: types must be one ./dist/**/*.d.ts path, got ${JSON.stringify(types)}`)
          continue
        }
        if (Object.keys(target)[0] !== '@open-mercato/source') {
          failures.push(`${label}: the @open-mercato/source condition must come first`)
        }
        if (typeof target.default === 'string' && target.default !== types.replace(/\.d\.ts$/, '.js')) {
          failures.push(`${label}: types ${types} does not match default ${target.default}`)
        }
      }
    }
  }

  assert.deepEqual(failures, [])
})
