import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))

async function collectPackageManifests(relativeDir) {
  const root = path.join(repoRoot, relativeDir)
  const manifests = []

  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue

    const manifest = path.join(root, entry.name, 'package.json')
    try {
      await readFile(manifest)
      manifests.push(path.relative(repoRoot, manifest).split(path.sep).join('/'))
    } catch {
      // Not a workspace package.
    }
  }

  return manifests.sort()
}

test('production Dockerfile avoids duplicating the generated Next output layer', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')

  assert.match(
    dockerfile,
    /COPY --from=builder \/app\/apps\/mercato\/\.mercato\/next \.\/apps\/mercato\/\.mercato\/next/,
  )
  assert.match(
    dockerfile,
    /COPY --from=builder \/app\/apps\/mercato\/\.mercato\/generated \.\/apps\/mercato\/\.mercato\/generated/,
  )
  assert.doesNotMatch(
    dockerfile,
    /COPY --from=builder \/app\/apps\/mercato\/\.mercato \.\/apps\/mercato\/\.mercato/,
  )
})

test('runtime user can write generated driver manifest compilation artifacts', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')
  assert.match(dockerfile, /chown omuser:omuser \/app\/apps\/mercato\/\.mercato\/generated/)
})

test('runtime user can write the server start lock and the Next.js cache', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')
  const runner = dockerfile.slice(dockerfile.indexOf('FROM recovery-tools AS runner'))
  const createUser = runner.slice(runner.indexOf('RUN adduser'), runner.indexOf('USER omuser'))

  assert.match(createUser, /mkdir -p \/app\/apps\/mercato\/\.mercato\/next\/cache/)
  assert.match(
    createUser,
    /chown omuser:omuser \/app\/apps\/mercato\/\.mercato \/app\/apps\/mercato\/\.mercato\/next\/cache/,
  )
  assert.doesNotMatch(runner, /chown -R \S+ [^&\n]*\/apps\/mercato\/\.mercato/)
})

test('Dockerfile installs dependencies from workspace manifests before copying source files', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')
  const manifests = [
    ...(await collectPackageManifests('apps')),
    ...(await collectPackageManifests('packages')),
  ]

  for (const manifest of manifests) {
    const destination = `./${path.posix.dirname(manifest)}/`
    assert.ok(
      dockerfile.includes(`COPY ${manifest} ${destination}`),
      `Dockerfile should copy ${manifest} before the full source copy`,
    )
  }

  const documentsManifestCopies = dockerfile.match(
    /(?:COPY|COPY --from=builder) (?:\/app\/)?packages\/documents\/package\.json \.\/packages\/documents\//g,
  ) ?? []
  assert.equal(
    documentsManifestCopies.length,
    3,
    'Dockerfile should copy the Documents manifest in builder, dev, and runner stages',
  )

  const manifestCopyIndex = dockerfile.indexOf('COPY packages/shared/package.json ./packages/shared/')
  const installIndex = dockerfile.indexOf('RUN yarn install --immutable')
  const sourceCopyIndex = dockerfile.indexOf('COPY packages/ ./packages/')

  assert.ok(manifestCopyIndex >= 0, 'expected a workspace package manifest copy')
  assert.ok(installIndex > manifestCopyIndex, 'expected immutable install after manifest copies')
  assert.ok(sourceCopyIndex > installIndex, 'expected full source copy after immutable install')
  assert.doesNotMatch(dockerfile, /^RUN yarn install$/m)
})

test('production runtime image supports Chromium for Documents PDF export', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')

  assert.match(dockerfile, /PUPPETEER_EXECUTABLE_PATH=\/usr\/bin\/chromium/)
  assert.match(dockerfile, /apk add --no-cache ca-certificates chromium openssl sudo/)
})

test('production runtime Chromium install is opt-in via INSTALL_CHROMIUM build arg', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')

  assert.match(dockerfile, /ARG INSTALL_CHROMIUM=0/, 'runner stage should default INSTALL_CHROMIUM to 0')
  assert.match(
    dockerfile,
    /if \[ "\$INSTALL_CHROMIUM" = "1" \]; then[\s\S]*?apk add --no-cache ca-certificates chromium openssl sudo/,
    'chromium install should be guarded by the INSTALL_CHROMIUM build arg',
  )
  assert.match(
    dockerfile,
    /else[\s\S]*?apk add --no-cache ca-certificates openssl sudo/,
    'opting out must still install the non-chromium runtime packages',
  )
})

test('production Docker stage includes the telemetry workspace before focusing dependencies', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')
  const telemetryManifestIndex = dockerfile.indexOf(
    'COPY --from=builder /app/packages/telemetry/package.json ./packages/telemetry/',
  )
  const productionFocusIndex = dockerfile.indexOf('RUN yarn workspaces focus @open-mercato/app --production')

  assert.ok(telemetryManifestIndex >= 0, 'expected telemetry workspace manifest in the production stage')
  assert.ok(productionFocusIndex > telemetryManifestIndex, 'expected telemetry manifest before production focus')
})

test('Docker stages install and seed the default npm cache and queue providers', async () => {
  const [dockerfile, cacheManifest, queueManifest, entrypoint, ...composeFiles] = await Promise.all([
    readFile(path.join(repoRoot, 'Dockerfile'), 'utf8'),
    readFile(path.join(repoRoot, 'packages/cache/package.json'), 'utf8'),
    readFile(path.join(repoRoot, 'packages/queue/package.json'), 'utf8'),
    readFile(path.join(repoRoot, 'docker/scripts/dev-entrypoint.sh'), 'utf8'),
    readFile(path.join(repoRoot, 'docker-compose.fullapp.dev.yml'), 'utf8'),
    readFile(path.join(repoRoot, 'starters/docker/compose.fullapp.dev.yml'), 'utf8'),
  ])
  const defaultPackages = [cacheManifest, queueManifest]
    .flatMap((source) => Object.keys(JSON.parse(source).dependencies))
    .filter((dependency) => /^@open-mercato\/(cache|queue)-provider-/.test(dependency))
    .map((dependency) => dependency.slice('@open-mercato/'.length))
  const productionFocus = dockerfile.indexOf('RUN yarn workspaces focus @open-mercato/app --production')
  const seedPackages = entrypoint.match(/for pkg in ([\s\S]+?); do/)?.[1].split(/\s+/) ?? []

  for (const packageName of defaultPackages) {
    const workspace = `packages/${packageName}`
    const manifestCopy = `COPY ${workspace}/package.json ./${workspace}/`
    const productionCopy = dockerfile.indexOf(`COPY --from=builder /app/${workspace}/package.json ./${workspace}/`)
    const volumeName = `pkg_${packageName.replaceAll('-', '_')}_dist`
    assert.equal(dockerfile.split(manifestCopy).length - 1, 2, `${packageName} must be registered in builder and dev-build`)
    assert.ok(productionCopy >= 0 && productionCopy < productionFocus, `${packageName} must be registered before production focus`)
    assert.ok(dockerfile.includes(`COPY --from=dev-build /app/${workspace}/dist /opt/prebuilt/dist/${packageName}`))
    assert.ok(seedPackages.includes(packageName), `${packageName} must seed its dev dist volume`)
    for (const compose of composeFiles) {
      assert.equal(compose.split(`${volumeName}:/app/${workspace}/dist`).length - 1, 2, `${packageName} must share one dist volume between app and MCP`)
      assert.ok(compose.includes(`\n  ${volumeName}:\n`), `${packageName} must declare its dist volume`)
    }
  }
})

test('production focus can resolve optional queue driver workspace dependencies', async () => {
  const dockerfile = await readFile(path.join(repoRoot, 'Dockerfile'), 'utf8')
  const productionFocus = dockerfile.indexOf('RUN yarn workspaces focus @open-mercato/app --production')
  const directories = await readdir(path.join(repoRoot, 'packages'))
  for (const packageName of directories.filter((name) => name.startsWith('enterprise-queue-'))) {
    const workspace = `packages/${packageName}`
    const productionCopy = dockerfile.indexOf(`COPY --from=builder /app/${workspace}/package.json ./${workspace}/`)
    assert.ok(productionCopy >= 0 && productionCopy < productionFocus, `${packageName} must be available to opt-in app dependencies`)
  }
})

test('preview build stages provide the upstream guides required by package builds', async () => {
  const dockerfile = await readFile(new URL('../../docker/preview/Dockerfile', import.meta.url), 'utf8')
  const requiredGuides = new Set()
  for (const packageName of ['cli', 'create-app']) {
    const buildScript = await readFile(new URL(`../../packages/${packageName}/build.mjs`, import.meta.url), 'utf8')
    const guideLoop = buildScript.match(/for \(const file of (\[[^\]]+\])\)/)
    assert.ok(guideLoop, `${packageName} must declare its upstream guide inputs`)
    for (const guide of guideLoop[1].matchAll(/'([^']+)'/g)) requiredGuides.add(guide[1])
  }

  const stages = dockerfile.split(/^FROM /m).slice(1)
  assert.equal(stages.length, 2)
  for (const stage of stages) {
    const buildIndex = stage.search(/^RUN yarn build(?:\s|:)/m)
    assert.ok(buildIndex >= 0, 'expected a package build in each preview stage')
    const availableFiles = new Set()
    for (const copy of stage.slice(0, buildIndex).matchAll(/^COPY (.+) \.\/$/gm)) {
      for (const source of copy[1].split(/\s+/)) availableFiles.add(source)
    }
    for (const guide of requiredGuides) {
      assert.ok(availableFiles.has(guide), `${stage.split('\n')[0]} must copy ${guide} before building packages`)
      assert.ok((await readFile(path.join(repoRoot, guide))).length > 0)
    }
  }
})
