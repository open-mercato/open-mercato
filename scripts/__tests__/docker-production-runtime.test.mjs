import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const dockerfile = fs.readFileSync(path.join(repositoryRoot, 'Dockerfile'), 'utf8')
const runnerStage = dockerfile.slice(dockerfile.lastIndexOf('FROM node:24-alpine AS runner'))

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
