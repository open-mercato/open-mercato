import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const dockerfile = fs.readFileSync(path.join(repositoryRoot, 'Dockerfile'), 'utf8')
const runnerStage = dockerfile.slice(dockerfile.lastIndexOf('FROM recovery-tools AS runner'))

test('CI Docker app build uses the same Node heap setting as the direct app build', () => {
  const workflow = parse(fs.readFileSync(path.join(repositoryRoot, '.github/workflows/ci.yml'), 'utf8'))
  const buildApp = workflow.jobs['docker-build'].steps.find((step) => step.with?.file === 'Dockerfile')

  assert.ok(workflow.env.OM_BUILD_NODE_OPTIONS)
  assert.equal(buildApp?.with['build-args'], 'OM_BUILD_NODE_OPTIONS=${{ env.OM_BUILD_NODE_OPTIONS }}')
})

test('production runner includes the app runtime CLI launcher', () => {
  const launcherPath = path.join(repositoryRoot, 'apps/mercato/scripts/mercato-cli.mjs')

  assert.ok(fs.existsSync(launcherPath), 'the runtime CLI launcher must exist in the app source')
  assert.match(
    runnerStage,
    /COPY --from=builder \/app\/apps\/mercato\/scripts \.\/apps\/mercato\/scripts/,
    'the production runner must copy the app scripts directory',
  )
})

test('production runner stages default UV_THREADPOOL_SIZE to 16', () => {
  const template = fs.readFileSync(path.join(repositoryRoot, 'packages/create-app/template/Dockerfile'), 'utf8')
  for (const [label, source] of [
    ['Dockerfile', dockerfile],
    ['packages/create-app/template/Dockerfile', template],
  ]) {
    const runner = stage(source, 'runner')
    assert.match(
      runner,
      /UV_THREADPOOL_SIZE=16\b/,
      `${label} runner stage must set ENV UV_THREADPOOL_SIZE=16`,
    )
  }
})

function stage(source, name) {
  const marker = new RegExp(`^FROM .+ AS ${name}$`, 'm')
  const match = marker.exec(source)
  assert.ok(match, `missing ${name} image stage`)
  const rest = source.slice(match.index + match[0].length)
  return rest.split(/^FROM /m)[0]
}

test('monorepo maintenance image is self-contained without the web-builder dependency', () => {
  const maintenance = stage(dockerfile, 'maintenance')
  assert.match(maintenance, /COPY --from=dev-build --chown=1001:1001 \/app \/app/)
  assert.doesNotMatch(maintenance, /--from=builder|yarn build|next build/)
  assert.match(maintenance, /USER 1001:1001[\s\S]*RUN --network=none node \/app\/(?:apps\/mercato\/)?scripts\/mercato-cli\.mjs entities --help/)
  assert.match(maintenance, /ENTRYPOINT \["\/usr\/local\/bin\/om-recovery"\]/)
  assert.match(maintenance, /CMD \["node", "\/app\/packages\/enterprise\/bin\/mercato-backup\.mjs", "--help"\]/)
})

test('standalone maintenance uses generated published modules before the separate Next build', () => {
  const template = fs.readFileSync(path.join(repositoryRoot, 'packages/create-app/template/Dockerfile'), 'utf8')
  const modules = stage(template, 'module-build')
  const maintenance = stage(template, 'maintenance')
  assert.match(modules, /RUN yarn install/)
  assert.match(modules, /RUN yarn generate/)
  assert.doesNotMatch(modules, /yarn build|next build/)
  assert.match(template, /^FROM module-build AS builder$/m)
  assert.match(stage(template, 'builder'), /RUN NODE_ENV=production yarn build/)
  assert.match(maintenance, /COPY --from=module-build --chown=1001:1001 \/app \/app/)
  assert.match(maintenance, /USER 1001:1001[\s\S]*RUN --network=none node \/app\/(?:apps\/mercato\/)?scripts\/mercato-cli\.mjs entities --help/)
  assert.match(maintenance, /ENTRYPOINT \["\/usr\/local\/bin\/om-recovery"\]/)
  assert.match(maintenance, /CMD \["node", "\/app\/node_modules\/@open-mercato\/enterprise\/bin\/mercato-backup\.mjs", "--help"\]/)
})

test('web builders retain the 8 GiB Next TypeScript heap with an explicit build-argument override', () => {
  const template = fs.readFileSync(path.join(repositoryRoot, 'packages/create-app/template/Dockerfile'), 'utf8')
  for (const source of [dockerfile, template]) {
    const web = stage(source, 'builder')
    assert.match(web, /ARG OM_BUILD_NODE_OPTIONS="--max-old-space-size=8192"/)
    assert.match(web, /OM_BUILD_NODE_OPTIONS=\$\{OM_BUILD_NODE_OPTIONS\}/)
    assert.match(web, /RUN (?:NODE_ENV=production )?yarn build\b/)
    assert.doesNotMatch(web, /OM_BUILD_NODE_OPTIONS="--max-old-space-size=4096"/)
  }
  const packages = stage(dockerfile, 'dev-build')
  assert.match(packages, /OM_BUILD_NODE_OPTIONS="--max-old-space-size=4096"/)
  assert.match(packages, /RUN yarn build:packages && yarn generate && yarn build:packages/)
  assert.doesNotMatch(stage(dockerfile, 'maintenance'), /OM_BUILD_NODE_OPTIONS|next build/)
  assert.doesNotMatch(stage(template, 'module-build'), /OM_BUILD_NODE_OPTIONS|next build/)
})

for (const composePath of [
  'docker-compose.fullapp.yml',
  'docker-compose.fullapp.dev.yml',
  'starters/docker/compose.fullapp.yml',
  'starters/docker/compose.fullapp.dev.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.dev.yml',
]) {
  test(`${composePath} keeps recovery custody out of application services`, () => {
    const compose = fs.readFileSync(path.join(repositoryRoot, composePath), 'utf8')
    const services = compose.split(/^volumes:/m)[0]
    assert.doesNotMatch(services, /recovery_data|\/var\/lib\/open-mercato\/recovery/)
    assert.match(compose, /^  recovery_data:/m)
  })
}

for (const composePath of [
  'starters/docker/compose.recovery.yml',
  'packages/create-app/template/docker-compose.recovery.yml',
]) {
  test(`${composePath} preserves isolated maintenance access to persistent custody`, () => {
    const compose = fs.readFileSync(path.join(repositoryRoot, composePath), 'utf8')
    assert.match(compose, /^  maintenance:/m)
    assert.match(compose, /profiles: \[recovery\]/)
    assert.match(compose, /user: "1001:1001"/)
    assert.match(compose, /recovery_data:\/var\/lib\/open-mercato\/recovery/)
    assert.match(compose, /cap_drop: \[ALL\]/)
    assert.match(compose, /no-new-privileges:true/)
    assert.match(compose, /read_only: true/)
  })
}

test('production runner stages prepare non-root volume mount points and switch to omuser', () => {
  const template = fs.readFileSync(path.join(repositoryRoot, 'packages/create-app/template/Dockerfile'), 'utf8')
  for (const [label, source] of [
    ['Dockerfile', dockerfile],
    ['packages/create-app/template/Dockerfile', template],
  ]) {
    const runner = stage(source, 'runner')
    const userIndex = runner.indexOf('\nUSER omuser')
    assert.ok(userIndex >= 0, `${label} runner stage must switch to USER omuser`)
    const beforeUser = runner.slice(0, userIndex)
    assert.match(beforeUser, /\/tmp\/init-marker/, `${label} must pre-create /tmp/init-marker before USER omuser`)
    assert.match(beforeUser, /\/run\/mcp-shared/, `${label} must pre-create /run/mcp-shared before USER omuser`)
    assert.match(beforeUser, /\/app\/node_modules\/\.cache/, `${label} must pre-create /app/node_modules/.cache before USER omuser`)
    assert.match(beforeUser, /chown omuser:omuser \/app\/docker\/opencode\/agents \/app\/docker\/opencode\/skills/, `${label} must allow non-root generation of rendered agent outputs`)
    assert.match(beforeUser, /chown 1001:54817 \/run\/mcp-shared/, `${label} must own /run/mcp-shared by 1001:54817`)
    assert.match(beforeUser, /chmod 0750 \/run\/mcp-shared/, `${label} must restrict /run/mcp-shared to mode 0750`)
    assert.match(beforeUser, /chmod 0750 \/tmp\/init-marker/, `${label} must restrict /tmp/init-marker to mode 0750`)
  }
})

for (const composePath of [
  'starters/docker/compose.fullapp.yml',
  'docker-compose.fullapp.yml',
  'packages/create-app/template/docker-compose.fullapp.yml',
]) {
  test(`${composePath} runs production app/mcp services as non-root and wires mcp_shared group 54817`, () => {
    const doc = parse(fs.readFileSync(path.join(repositoryRoot, composePath), 'utf8'))
    const isRootUser = (user) => {
      if (user === undefined || user === null) return false
      const normalized = String(user).trim()
      return normalized === '0' || normalized === 'root' || normalized.startsWith('0:') || normalized.startsWith('root:')
    }

    for (const serviceName of ['app', 'mcp', 'documents-collab', 'encryption-preflight']) {
      const service = doc.services?.[serviceName]
      assert.ok(service, `${composePath} should define ${serviceName}`)
      assert.equal(
        isRootUser(service.user),
        false,
        `${composePath} service ${serviceName} must not override runtime user to root (got ${JSON.stringify(service.user)})`,
      )
    }

    for (const [serviceName, service] of Object.entries(doc.services ?? {})) {
      const volumes = Array.isArray(service?.volumes) ? service.volumes : []
      const mountsMcpShared = volumes.some((entry) =>
        typeof entry === 'string'
          ? entry.startsWith('mcp_shared:')
          : entry?.source === 'mcp_shared',
      )
      if (!mountsMcpShared) continue
      const groups = (service.group_add ?? []).map((group) => String(group))
      assert.ok(
        groups.includes('54817'),
        `${composePath} service ${serviceName} mounts mcp_shared and must include group_add 54817`,
      )
    }
  })
}
