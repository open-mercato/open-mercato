import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repository = fileURLToPath(new URL('../', import.meta.url))
const workspaces = [
  'cache-redis-protocol',
  'cache-provider-valkey',
  'cache-provider-redis',
  'cache-provider-keydb',
  'cache-provider-memcached',
  'cache-provider-infinispan',
  'cache-provider-ignite',
]

const results = []
for (const workspace of workspaces) {
  const started = Date.now()
  console.log(`\nVerifying ${workspace} with Testcontainers\n`)
  const result = spawnSync(
    'yarn',
    ['workspace', `@open-mercato/${workspace}`, 'test:containers'],
    { cwd: repository, timeout: 600_000, stdio: 'inherit', shell: process.platform === 'win32' },
  )
  if (result.error) console.error(result.error.message)
  results.push({
    workspace,
    result: result.status === 0 ? 'PASS' : 'FAIL',
    seconds: Math.round((Date.now() - started) / 1000),
  })
}

console.table(results)
process.exitCode = results.some(({ result }) => result === 'FAIL') ? 1 : 0
