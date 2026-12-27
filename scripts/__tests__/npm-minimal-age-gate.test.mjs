import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { satisfies } from 'semver'
import test from 'node:test'
import { parse } from 'yaml'

const rootYarnrcPath = path.resolve('.yarnrc.yml')
const templateYarnrcPath = path.resolve('packages/create-app/template/.yarnrc.yml.template')
const retryScriptPath = path.resolve('scripts/ci/npm-retry-on-quarantine.sh')
const dependabotConfigPath = path.resolve('.github/dependabot.yml')
const rootPackagePath = path.resolve('package.json')
const documentsPackagePath = path.resolve('packages/documents/package.json')
const templatePackagePath = path.resolve('packages/create-app/template/package.json.template')
const collabMaterializerPath = path.resolve('packages/documents/src/modules/documents/lib/collabMaterializer.ts')
const lockfilePath = path.resolve('yarn.lock')

const AGREED_MINIMAL_AGE_GATE = '5d'
const REVIEWED_HAPPY_DOM_VERSION = '21.0.4'
const REVIEWED_TIPTAP_VERSION = '3.32.0'

const DURATION_UNIT_IN_DAYS = { m: 1 / 1440, h: 1 / 24, d: 1, w: 7 }

const COOLDOWN_DAY_KEYS = ['default-days', 'semver-major-days', 'semver-minor-days', 'semver-patch-days']
// Set independently of AGREED_MINIMAL_AGE_GATE: actions sit outside yarn's dependency graph.
const AGREED_GITHUB_ACTIONS_COOLDOWN_DAYS = 5

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8')
}

function readMinimalAgeGate(filePath) {
  return readText(filePath).match(/^npmMinimalAgeGate:\s*(\S+)$/m)?.[1]
}

function durationToDays(duration) {
  const parsed = String(duration).match(/^(\d+)([mhdw])$/)

  assert.ok(
    parsed,
    `cannot read "${duration}" as a yarn duration — teach durationToDays the new unit before changing npmMinimalAgeGate, otherwise this guard silently stops comparing`
  )

  return Number(parsed[1]) * DURATION_UNIT_IN_DAYS[parsed[2]]
}

function readDependabotEcosystem(ecosystem) {
  const config = parse(readText(dependabotConfigPath))
  const entry = config.updates?.find((update) => update['package-ecosystem'] === ecosystem)

  assert.ok(entry, `.github/dependabot.yml must keep an updates entry for the "${ecosystem}" ecosystem`)

  return entry
}

function findLockEntry(lockfile, descriptor) {
  const match = Object.entries(lockfile).find(([key]) => key.split(', ').includes(descriptor))

  assert.ok(match, `yarn.lock must contain an entry for ${descriptor}`)

  return match[1]
}

test('the monorepo and scaffolded apps quarantine third-party releases for the agreed duration', () => {
  const root = readMinimalAgeGate(rootYarnrcPath)
  const template = readMinimalAgeGate(templateYarnrcPath)

  assert.equal(
    root,
    AGREED_MINIMAL_AGE_GATE,
    '.yarnrc.yml must keep the release-age quarantine agreed in .ai/specs/briefs/2026-08-09-dependabot-cooldown-ci-gate.md — yarn defaults to 1d, which is shorter than the detection time of several known supply-chain incidents'
  )
  assert.equal(
    template,
    root,
    'packages/create-app/template/.yarnrc.yml.template must declare the same npmMinimalAgeGate as the monorepo, otherwise scaffolded apps silently fall back to yarn\'s 1d default'
  )
})

test('dependabot holds npm updates back at least as long as the yarn release-age gate', () => {
  const gateDays = durationToDays(AGREED_MINIMAL_AGE_GATE)
  const cooldown = readDependabotEcosystem('npm').cooldown

  assert.ok(
    cooldown,
    'the npm entry in .github/dependabot.yml must declare a cooldown — without one Dependabot proposes versions younger than npmMinimalAgeGate, and those PRs cannot install (`yarn install` fails with YN0016 ... quarantined until the version ages out)'
  )

  const declaredKeys = COOLDOWN_DAY_KEYS.filter((key) => cooldown[key] !== undefined)

  assert.ok(
    declaredKeys.includes('default-days'),
    'the npm cooldown must set default-days — dependabot falls back to its own 3-day default for every bump type left unspecified, which is shorter than npmMinimalAgeGate'
  )

  for (const key of declaredKeys) {
    assert.ok(
      cooldown[key] >= gateDays,
      `the npm cooldown ${key} (${cooldown[key]}) must be at least npmMinimalAgeGate from .yarnrc.yml (${AGREED_MINIMAL_AGE_GATE}); a shorter window lets dependabot open update PRs that yarn refuses to resolve`
    )
  }
})

test('dependabot applies a release-age cooldown to github actions as well', () => {
  const cooldown = readDependabotEcosystem('github-actions').cooldown

  assert.ok(
    cooldown && typeof cooldown === 'object',
    'the github-actions entry in .github/dependabot.yml must declare a cooldown — actions sit outside yarn\'s dependency graph, so this cooldown is the only release-age defence on that supply chain'
  )

  const declaredKeys = COOLDOWN_DAY_KEYS.filter((key) => cooldown[key] !== undefined)

  assert.ok(
    declaredKeys.includes('default-days'),
    `the github-actions cooldown must set default-days to at least ${AGREED_GITHUB_ACTIONS_COOLDOWN_DAYS} — actions sit outside yarn's dependency graph, so this cooldown is the only release-age defence on that supply chain`
  )

  for (const key of declaredKeys) {
    assert.ok(
      typeof cooldown[key] === 'number' &&
        Number.isFinite(cooldown[key]) &&
        cooldown[key] >= AGREED_GITHUB_ACTIONS_COOLDOWN_DAYS,
      `the github-actions cooldown ${key} (${cooldown[key]}) must be at least ${AGREED_GITHUB_ACTIONS_COOLDOWN_DAYS} days — actions sit outside yarn's dependency graph, so this cooldown is the only release-age defence on that supply chain`
    )
  }
})

test('scaffolded apps preapprove the first-party scope against yarn minimum release age', () => {
  const template = readText(templateYarnrcPath)

  assert.match(
    template,
    /^npmPreapprovedPackages:\n(?:\s+- .*\n)*\s+- "@open-mercato\/\*"$/m,
    'template/.yarnrc.yml.template must preapprove "@open-mercato/*" — yarn refuses versions younger than npmMinimalAgeGate (default 1d), and scaffolded apps pin the release they were scaffolded from'
  )

  const preapprovalIndex = template.indexOf('npmPreapprovedPackages:')
  const registryConfigIndex = template.indexOf('{{REGISTRY_CONFIG}}')

  assert.ok(
    preapprovalIndex >= 0 && registryConfigIndex > preapprovalIndex,
    'npmPreapprovedPackages must stay at the top level, before the {{REGISTRY_CONFIG}} block, so it is not parsed as part of npmScopes'
  )
})

test('the published Documents TipTap graph stays exact and resolves compatible peers', () => {
  const rootPackage = JSON.parse(readText(rootPackagePath))
  const documentsPackage = JSON.parse(readText(documentsPackagePath))
  const templatePackage = JSON.parse(readText(templatePackagePath))
  const lockfile = parse(readText(lockfilePath))
  const tiptapDependencies = Object.entries(documentsPackage.dependencies).filter(([name]) => name.startsWith('@tiptap/'))

  assert.ok(tiptapDependencies.length > 0, 'the Documents package must declare its TipTap runtime dependencies')

  for (const [name, version] of tiptapDependencies) {
    const expectedVersion = name === '@tiptap/y-tiptap' ? '3.0.7' : REVIEWED_TIPTAP_VERSION

    assert.equal(
      version,
      expectedVersion,
      `${name} must stay exactly pinned to the reviewed peer graph; ranged releases let a fresh, untested TipTap patch bypass the monorepo lockfile and fail standalone installs under npmMinimalAgeGate`
    )
  }

  assert.equal(
    rootPackage.resolutions?.['@tiptap/core'],
    undefined,
    'the root must not force one @tiptap/core version across unrelated dependency trees; an unscoped resolution corrupts Hocuspocus peer graphs that legitimately resolve another TipTap patch'
  )

  assert.equal(
    rootPackage.resolutions?.['@tiptap/starter-kit@npm:^3.19.0'],
    REVIEWED_TIPTAP_VERSION,
    'the Hocuspocus starter-kit range must use the reviewed TipTap patch while newer matching releases remain quarantined'
  )

  assert.equal(
    documentsPackage.dependencies['happy-dom'],
    REVIEWED_HAPPY_DOM_VERSION,
    'Documents must use the audited Happy DOM patch for server-side HTML conversion'
  )

  assert.equal(
    documentsPackage.dependencies['@tiptap/html'],
    undefined,
    'Documents must not reintroduce the TipTap HTML wrapper whose aged release rejects the audited Happy DOM patch'
  )
  assert.equal(
    rootPackage.resolutions?.[`@tiptap/html@npm:${REVIEWED_TIPTAP_VERSION}`],
    undefined,
    'the root must not patch third-party package metadata to hide an incompatible published peer graph'
  )
  assert.equal(
    templatePackage.resolutions?.[`@tiptap/html@npm:${REVIEWED_TIPTAP_VERSION}`],
    undefined,
    'scaffolded apps must not need a package-manager patch to install Documents'
  )

  const documentsLockEntry = Object.values(lockfile).find(
    (entry) => entry?.resolution === '@open-mercato/documents@workspace:packages/documents'
  )

  assert.ok(documentsLockEntry, 'yarn.lock must contain the Documents workspace entry')

  const happyDomDescriptor = documentsLockEntry.dependencies?.['happy-dom']

  assert.ok(happyDomDescriptor, 'the resolved Documents workspace must provide happy-dom for server-side HTML conversion')

  const happyDomLockEntry = findLockEntry(lockfile, `happy-dom@${happyDomDescriptor}`)

  assert.equal(happyDomLockEntry.version, REVIEWED_HAPPY_DOM_VERSION)
  assert.doesNotMatch(readText(collabMaterializerPath), /@tiptap\/html/)

  for (const entry of Object.values(lockfile)) {
    if (!entry?.resolution?.startsWith('@tiptap/')) continue

    for (const dependencyName of ['@tiptap/core', '@tiptap/pm']) {
      const dependencyDescriptor = entry.dependencies?.[dependencyName]
      const exactVersion = dependencyDescriptor?.match(/^npm:(\d+\.\d+\.\d+)$/)?.[1]

      if (!exactVersion) continue

      const dependencyLockEntry = findLockEntry(lockfile, `${dependencyName}@${dependencyDescriptor}`)

      assert.equal(
        dependencyLockEntry.version,
        exactVersion,
        `${entry.resolution} requires ${dependencyName}@${exactVersion}, but yarn.lock resolves ${dependencyLockEntry.version}; unscoped resolutions must not rewrite a coupled TipTap peer graph`
      )
    }

    for (const peerName of ['@tiptap/core', '@tiptap/pm']) {
      const peerRange = entry.peerDependencies?.[peerName]
      if (!peerRange || entry.version !== REVIEWED_TIPTAP_VERSION) continue

      assert.ok(
        satisfies(REVIEWED_TIPTAP_VERSION, peerRange),
        `${entry.resolution} requires ${peerName}@${peerRange}, which must accept the reviewed ${REVIEWED_TIPTAP_VERSION} graph`
      )
    }
  }
})

test('a fresh age-gated Documents consumer resolves a compatible TipTap peer graph', { timeout: 180_000 }, () => {
  const rootPackage = JSON.parse(readText(rootPackagePath))
  const documentsPackage = JSON.parse(readText(documentsPackagePath))
  const fixtureDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'documents-age-gate-consumer-'))
  const fixtureDependencies = Object.fromEntries(
    Object.entries(documentsPackage.dependencies).filter(([name]) => !name.startsWith('@open-mercato/')),
  )
  fixtureDependencies.react = rootPackage.dependencies.react
  fixtureDependencies['react-dom'] = rootPackage.dependencies['react-dom']
  fixtureDependencies['@types/react'] = documentsPackage.devDependencies['@types/react']
  fixtureDependencies['@types/react-dom'] = documentsPackage.devDependencies['@types/react-dom']

  try {
    fs.writeFileSync(path.join(fixtureDirectory, 'package.json'), `${JSON.stringify({
      name: 'documents-age-gate-consumer',
      private: true,
      packageManager: rootPackage.packageManager,
      dependencies: fixtureDependencies,
    }, null, 2)}\n`)
    fs.writeFileSync(path.join(fixtureDirectory, '.yarnrc.yml'), [
      'enableTelemetry: false',
      'nodeLinker: node-modules',
      `npmMinimalAgeGate: ${AGREED_MINIMAL_AGE_GATE}`,
      '',
    ].join('\n'))

    const install = spawnSync('yarn', ['install', '--mode=skip-build'], {
      cwd: fixtureDirectory,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: '1',
        FORCE_COLOR: '0',
        YARN_ENABLE_COLORS: '0',
        YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
        YARN_ENABLE_PROGRESS_BARS: '0',
      },
      timeout: 150_000,
    })

    assert.equal(
      install.status,
      0,
      `fresh Documents consumer install must pass the real ${AGREED_MINIMAL_AGE_GATE} Yarn resolver without preapproving third-party packages\n${install.stdout}\n${install.stderr}`,
    )

    const lockfile = parse(readText(path.join(fixtureDirectory, 'yarn.lock')))
    const fixtureLockEntry = Object.values(lockfile).find(
      (entry) => entry?.resolution === 'documents-age-gate-consumer@workspace:.',
    )

    assert.ok(fixtureLockEntry, 'the fresh consumer lockfile must contain its workspace entry')

    for (const [name, expectedVersion] of Object.entries(fixtureDependencies)) {
      if (!name.startsWith('@tiptap/')) continue

      const descriptor = fixtureLockEntry.dependencies?.[name]
      const lockEntry = findLockEntry(lockfile, `${name}@${descriptor}`)

      assert.equal(
        lockEntry.version,
        expectedVersion,
        `the fresh consumer must resolve direct ${name} at its reviewed exact version`,
      )
    }

    const peerExplanation = spawnSync('yarn', ['explain', 'peer-requirements'], {
      cwd: fixtureDirectory,
      encoding: 'utf8',
      env: {
        ...process.env,
        FORCE_COLOR: '0',
        YARN_ENABLE_COLORS: '0',
      },
      timeout: 30_000,
    })

    assert.equal(
      peerExplanation.status,
      0,
      `Yarn must be able to explain the fresh consumer peer graph\n${peerExplanation.stdout}\n${peerExplanation.stderr}`,
    )

    const coupledPeerFailures = peerExplanation.stdout
      .split('\n')
      .filter((line) => line.includes('✘') && /(?:doesn't provide|provides) @tiptap\/(?:core|pm)\b/.test(line))

    assert.deepEqual(
      coupledPeerFailures,
      [],
      `the real fresh-consumer resolution must satisfy the coupled TipTap core and ProseMirror peers:\n${coupledPeerFailures.join('\n')}`,
    )
  } finally {
    fs.rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})

test('the quarantine retry helper fails fast on yarn minimum release age gates', () => {
  const script = readText(retryScriptPath)

  assert.match(
    script,
    /grep -qE 'YN0016\.\*quarantined'/,
    'npm-retry-on-quarantine.sh must detect yarn YN0016 age-gate failures separately from npm registry quarantine'
  )
  assert.match(
    script,
    /npmPreapprovedPackages/,
    'the YN0016 branch must point at the npmPreapprovedPackages fix instead of retrying for 20 minutes'
  )

  const yn0016Index = script.indexOf("grep -qE 'YN0016")
  const genericQuarantineIndex = script.indexOf("grep -qiE 'quarantin'")

  assert.ok(
    yn0016Index >= 0 && genericQuarantineIndex > yn0016Index,
    'the YN0016 fast-fail must run before the generic quarantine retry branch'
  )
})
