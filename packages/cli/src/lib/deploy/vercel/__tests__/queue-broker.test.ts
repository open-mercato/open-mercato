import { fork } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

it.each(['PONG', 'DENIED'])('checks the registered BullMQ connection and closes it after %s', async (reply) => {
  const app = await mkdtemp(join(tmpdir(), 'om-vercel-worker-'))
  try {
    const generated = join(app, '.mercato', 'generated')
    const modulesDir = join(app, 'node_modules')
    const redisDir = join(modulesDir, 'ioredis')
    await mkdir(generated, { recursive: true })
    await mkdir(join(modulesDir, '@open-mercato'), { recursive: true })
    await mkdir(redisDir)
    const providerRoot = dirname(require.resolve('@open-mercato/queue-provider-bullmq/package.json'))
    await symlink(providerRoot, join(modulesDir, '@open-mercato', 'queue-provider-bullmq'), 'junction')
    await writeFile(join(app, 'package.json'), '{}')
    await writeFile(join(app, 'tsconfig.json'), '{}')
    await writeFile(join(generated, 'queue-providers.generated.ts'), `
      import metadata from '@open-mercato/queue-provider-bullmq/package.json' with { type: 'json' }
      export const queueProviders = [{ strategy: 'async', packageMetadata: metadata,
        load: () => import('@open-mercato/queue-provider-bullmq').then(module => module.queueDriver) }]
    `)
    await writeFile(join(redisDir, 'index.js'), `
      const { appendFileSync } = require('node:fs')
      exports.Redis = class {
        constructor(options) {
          if (options.host !== 'broker.test' || options.port !== 6380 || options.db !== 2 ||
              options.family !== 6 || options.username !== 'queue' || options.password !== 'p@ss' ||
              options.tls.rejectUnauthorized !== true || options.protocol !== 2) throw new Error('Bad options')
        }
        async connect() { appendFileSync('operations', 'connect ') }
        async ping() { appendFileSync('operations', 'ping '); return process.env.FIXTURE_REPLY }
        disconnect() { appendFileSync('operations', 'disconnect') }
      }
    `)
    const runner = join(app, 'check.mjs')
    await writeFile(runner, `
      const { checkPreviewQueueBroker } = await import(${JSON.stringify(pathToFileURL(resolve(__dirname, '../queue-broker.ts')).href)})
      await checkPreviewQueueBroker(process.cwd())
    `)
    const child = fork(runner, [], {
      cwd: app, execArgv: ['--import', require.resolve('tsx')], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: {
        DATABASE_URL: 'postgres://localhost:0/release', FIXTURE_REPLY: reply,
        QUEUE_STRATEGY: 'async', QUEUE_REDIS_URL: 'rediss://queue:p%40ss@broker.test:6380/2?family=6',
        REDIS_KEY_PREFIX: 'shop-preview', REDIS_URL: 'rediss://:other@cache.test/0',
      },
    })
    let stderr = ''
    child.stderr!.on('data', chunk => { stderr += chunk })
    const code = await new Promise<number | null>((complete, reject) => {
      child.once('error', reject)
      child.once('exit', complete)
    })
    if (reply === 'PONG') expect(stderr).toBe('')
    expect(code).toBe(reply === 'PONG' ? 0 : 1)
    expect(await readFile(join(app, 'operations'), 'utf8')).toBe('connect ping disconnect')
  } finally { await rm(app, { recursive: true, force: true }) }
}, 30_000)
