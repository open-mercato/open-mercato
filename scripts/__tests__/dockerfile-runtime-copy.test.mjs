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

function extractStage(dockerfile, name) {
  const marker = new RegExp(`^FROM .+ AS ${name}$`, 'm')
  const match = marker.exec(dockerfile)
  assert.ok(match, `missing ${name} image stage`)
  const rest = dockerfile.slice(match.index + match[0].length)
  return rest.split(/^FROM /m)[0]
}

test('production Dockerfile avoids duplicating the generated Next output layer', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')

  assert.match(
    dockerfile,
    /COPY --from=builder \/app\/apps\/mercato\/\.mercato\/next \.\/apps\/mercato\/\.mercato\/next/,
  )
  assert.match(
    dockerfile,
    /COPY --chown=1001:1001 --from=builder \/app\/apps\/mercato\/\.mercato\/generated \.\/apps\/mercato\/\.mercato\/generated/,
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

  const builderStage = extractStage(dockerfile, 'builder')
  const devBuildStage = extractStage(dockerfile, 'dev-build')
  const runnerStage = extractStage(dockerfile, 'runner')

  for (const [stageName, stageBody] of [
    ['builder', builderStage],
    ['dev-build', devBuildStage],
  ]) {
    assert.ok(
      stageBody.includes('COPY packages/documents/package.json ./packages/documents/'),
      `Dockerfile should copy the Documents manifest in ${stageName}`,
    )
  }

  const stageManifestsIndex = builderStage.indexOf('mkdir -p /tmp/manifests')
  const builderInstallIndex = builderStage.indexOf('RUN yarn install --immutable')
  const builderSourceCopyIndex = builderStage.indexOf('COPY packages/ ./packages/')
  assert.ok(
    stageManifestsIndex > builderInstallIndex && stageManifestsIndex < builderSourceCopyIndex,
    'builder stage should collect workspace manifests into /tmp/manifests after install and before full source copy',
  )

  const runnerManifestCopyIndex = runnerStage.indexOf('COPY --from=builder /tmp/manifests/ ./')
  const runnerFocusIndex = runnerStage.indexOf('RUN yarn workspaces focus @open-mercato/app --production')
  assert.ok(
    runnerManifestCopyIndex >= 0 && runnerManifestCopyIndex < runnerFocusIndex,
    'runner stage should copy staged workspace manifests before production focus',
  )

  const manifestCopyIndex = dockerfile.indexOf('COPY packages/shared/package.json ./packages/shared/')
  const installIndex = dockerfile.indexOf('RUN yarn install --immutable')
  const sourceCopyIndex = dockerfile.indexOf('COPY packages/ ./packages/')

  assert.ok(manifestCopyIndex >= 0, 'expected a workspace package manifest copy')
  assert.ok(installIndex > manifestCopyIndex, 'expected immutable install after manifest copies')
  assert.ok(sourceCopyIndex > installIndex, 'expected full source copy after immutable install')
  assert.doesNotMatch(dockerfile, /^RUN yarn install$/m)
})

test('production runner copies staged workspace manifests in one layer to stay well under overlay2 depth limits', async () => {
  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8')
  const recoveryToolsStage = extractStage(dockerfile, 'recovery-tools')
  const builderStage = extractStage(dockerfile, 'builder')
  const runnerStage = extractStage(dockerfile, 'runner')

  assert.match(
    builderStage,
    /find apps packages -maxdepth 2 -name package\.json/,
    'builder stage should collect all apps/* and packages/* manifests into /tmp/manifests',
  )
  assert.equal(
    (runnerStage.match(/^COPY --from=builder \/tmp\/manifests\/ \.\/$/gm) ?? []).length,
    1,
    'runner stage should copy /tmp/manifests/ in a single COPY layer',
  )
  assert.doesNotMatch(
    runnerStage,
    /^COPY --from=builder \/app\/(?:apps|packages)\/[^\s]+\/package\.json /m,
    'runner stage must not fan out per-workspace package.json COPY layers (hits overlay2 max depth)',
  )

  const layerInstructions = (stageBody) => (stageBody.match(/^(?:RUN|COPY|ADD)\b/gm) ?? []).length
  const totalRunnerLayers = layerInstructions(recoveryToolsStage) + layerInstructions(runnerStage)
  assert.ok(
    totalRunnerLayers < 50,
    `expected recovery-tools + runner layer instructions to stay < 50 for overlay2 headroom, got ${totalRunnerLayers}`,
  )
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
  const builderStage = extractStage(dockerfile, 'builder')
  const runnerStage = extractStage(dockerfile, 'runner')
  const telemetryManifestIndex = builderStage.indexOf(
    'COPY packages/telemetry/package.json ./packages/telemetry/',
  )
  const stageManifestsIndex = builderStage.indexOf('mkdir -p /tmp/manifests')
  const runnerManifestCopyIndex = runnerStage.indexOf('COPY --from=builder /tmp/manifests/ ./')
  const productionFocusIndex = runnerStage.indexOf('RUN yarn workspaces focus @open-mercato/app --production')

  assert.ok(telemetryManifestIndex >= 0, 'expected telemetry workspace manifest in builder stage')
  assert.ok(stageManifestsIndex > telemetryManifestIndex, 'expected telemetry manifest before /tmp/manifests staging')
  assert.ok(runnerManifestCopyIndex >= 0 && runnerManifestCopyIndex < productionFocusIndex, 'expected staged manifests before production focus')
})

test('Docker stages install and seed the default npm cache, queue, and rate-limit providers', async () => {
  const [dockerfile, cacheManifest, queueManifest, sharedManifest, entrypoint, ...composeFiles] = await Promise.all([
    readFile(path.join(repoRoot, 'Dockerfile'), 'utf8'),
    readFile(path.join(repoRoot, 'packages/cache/package.json'), 'utf8'),
    readFile(path.join(repoRoot, 'packages/queue/package.json'), 'utf8'),
    readFile(path.join(repoRoot, 'packages/shared/package.json'), 'utf8'),
    readFile(path.join(repoRoot, 'docker/scripts/dev-entrypoint.sh'), 'utf8'),
    readFile(path.join(repoRoot, 'docker-compose.fullapp.dev.yml'), 'utf8'),
    readFile(path.join(repoRoot, 'starters/docker/compose.fullapp.dev.yml'), 'utf8'),
  ])
  const defaultPackages = [cacheManifest, queueManifest, sharedManifest]
    .flatMap((source) => Object.keys(JSON.parse(source).dependencies))
    .filter((dependency) => /^@open-mercato\/(cache|queue|rate-limit)-provider-/.test(dependency))
    .map((dependency) => dependency.slice('@open-mercato/'.length))
  const builderStage = extractStage(dockerfile, 'builder')
  const runnerStage = extractStage(dockerfile, 'runner')
  const stageManifestsIndex = builderStage.indexOf('mkdir -p /tmp/manifests')
  const runnerManifestCopyIndex = runnerStage.indexOf('COPY --from=builder /tmp/manifests/ ./')
  const productionFocus = runnerStage.indexOf('RUN yarn workspaces focus @open-mercato/app --production')
  const seedPackages = entrypoint.match(/for pkg in ([\s\S]+?); do/)?.[1].split(/\s+/) ?? []

  assert.ok(runnerManifestCopyIndex >= 0 && runnerManifestCopyIndex < productionFocus, 'runner must copy staged workspace manifests before production focus')

  for (const packageName of defaultPackages) {
    const workspace = `packages/${packageName}`
    const manifestCopy = `COPY ${workspace}/package.json ./${workspace}/`
    const builderManifestIndex = builderStage.indexOf(manifestCopy)
    const volumeName = `pkg_${packageName.replaceAll('-', '_')}_dist`
    assert.equal(dockerfile.split(manifestCopy).length - 1, 2, `${packageName} must be registered in builder and dev-build`)
    assert.ok(builderManifestIndex >= 0 && builderManifestIndex < stageManifestsIndex, `${packageName} must be staged into /tmp/manifests for production focus`)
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
  const builderStage = extractStage(dockerfile, 'builder')
  const runnerStage = extractStage(dockerfile, 'runner')
  const stageManifestsIndex = builderStage.indexOf('mkdir -p /tmp/manifests')
  const runnerManifestCopyIndex = runnerStage.indexOf('COPY --from=builder /tmp/manifests/ ./')
  const productionFocus = runnerStage.indexOf('RUN yarn workspaces focus @open-mercato/app --production')
  assert.ok(runnerManifestCopyIndex >= 0 && runnerManifestCopyIndex < productionFocus, 'runner must copy staged manifests before production focus')

  const directories = await readdir(path.join(repoRoot, 'packages'))
  for (const packageName of directories.filter((name) => name.startsWith('enterprise-queue-') || name.startsWith('enterprise-storage-'))) {
    const workspace = `packages/${packageName}`
    const builderManifestIndex = builderStage.indexOf(`COPY ${workspace}/package.json ./${workspace}/`)
    assert.ok(builderManifestIndex >= 0 && builderManifestIndex < stageManifestsIndex, `${packageName} must be staged into /tmp/manifests for opt-in app dependencies`)
  }
  assert.ok(
    dockerfile.includes('COPY --from=dev-build /app/packages/storage-provider-local/dist /opt/prebuilt/dist/storage-provider-local'),
    'storage-provider-local must be copied into /opt/prebuilt/dist for dev volume seeding',
  )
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
