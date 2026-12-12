import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { SEPARATE_BUSINESS_PACKAGES } from './packed-kernel-modules'
import { ensureVerdaccioPublished, runCommand } from './verdaccio'

export { PACKED_KERNEL_MODULE_IDS, PACKED_KERNEL_MODULES } from './packed-kernel-modules'

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return port
}

async function verifyPackedRegistry(rootDir: string, registryUrl: string): Promise<void> {
  const coreManifest = path.join(rootDir, 'packages', 'core', 'package.json')
  const { version }: { version: string } = JSON.parse(fs.readFileSync(coreManifest, 'utf8'))
  const metadata = await fetch(
    `${registryUrl}/${encodeURIComponent('@open-mercato/core')}/${version}`,
    { signal: AbortSignal.timeout(10_000) },
  )
  if (!metadata.ok) throw new Error(`Packed Core metadata returned HTTP ${metadata.status}.`)
  const release: { dist?: { tarball?: string } } = await metadata.json()
  const tarball = release.dist?.tarball
  if (!tarball || new URL(tarball).origin !== registryUrl) {
    throw new Error('Packed Core metadata must advertise the isolated registry.')
  }
  const response = await fetch(tarball, { method: 'HEAD', signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`Packed Core tarball returned HTTP ${response.status}.`)
  console.log('Packed Core metadata and tarball are reachable on the isolated registry.')
}

export async function withPackedStandaloneRegistry(rootDir: string, callback: (registryUrl: string) => Promise<void>): Promise<void> {
  const port = await freePort()
  const registryUrl = `http://127.0.0.1:${port}`
  const stack = `om-packed-smoke-${randomBytes(5).toString('hex')}`
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COMPOSE_PROJECT_NAME: stack,
    MERCATO_STACK: stack,
    VERDACCIO_HOST: '127.0.0.1',
    VERDACCIO_PORT: String(port),
    VERDACCIO_URL: registryUrl,
    OM_VERDACCIO_PUBLIC_URL: registryUrl,
    OM_SKIP_VERDACCIO_BOOTSTRAP: '0',
    VERDACCIO_TOKEN: '',
  }
  try {
    await ensureVerdaccioPublished(rootDir, env)
    await verifyPackedRegistry(rootDir, registryUrl)
    await callback(registryUrl)
  } finally {
    const cleanup = spawnSync('docker', ['compose', '--profile', 'registry', 'down', '--volumes'], {
      cwd: rootDir,
      env,
      stdio: 'inherit',
    })
    if (cleanup.error || cleanup.status !== 0) console.error(`Could not remove the isolated registry stack '${stack}'.`)
  }
}

export function assertKernelPackages(appDir: string): void {
  const installed = SEPARATE_BUSINESS_PACKAGES.filter((name) =>
    fs.existsSync(path.join(appDir, 'node_modules', '@open-mercato', name)),
  )
  assert.deepEqual(installed, [], 'Kernel app must not install separately distributed business packages')
}

export async function assertPackedModuleRegistration(appDir: string, expected: readonly string[]): Promise<void> {
  const registry = path.join(appDir, '.mercato', 'generated', 'enabled-module-ids.generated.ts')
  const { enabledModuleIds } = await import(pathToFileURL(registry).href) as { enabledModuleIds: readonly string[] }
  const compareModuleId = (left: string, right: string) => left.localeCompare(right)
  assert.deepEqual([...enabledModuleIds].sort(compareModuleId), [...expected].sort(compareModuleId), 'Packed app must register exactly the expected modules')
  const searchTokenRegistry = path.join(appDir, '.mercato', 'generated', 'search-token-providers.generated.ts')
  assert.ok(fs.existsSync(searchTokenRegistry), 'Generated search-token-providers.generated.ts must exist in packed app')
  const searchTokenContent = fs.readFileSync(searchTokenRegistry, 'utf8')
  assert.ok(
    searchTokenContent.includes('../../src/providers/search-token'),
    'Generated search-token-providers.generated.ts must re-export src/providers/search-token',
  )
}

export async function withPackedStandaloneApp(
  appDir: string,
  env: NodeJS.ProcessEnv,
  run: (baseUrl: string, runtimeEnv: NodeJS.ProcessEnv) => void | Promise<void>,
): Promise<void> {
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const runtimeEnv = {
    ...env,
    NODE_ENV: 'production',
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    APP_URL: baseUrl,
    NEXT_PUBLIC_APP_URL: baseUrl,
    PLATFORM_PORTAL_BASE_URL: baseUrl,
  }
  runCommand('yarn', ['build'], { cwd: appDir, env: runtimeEnv })
  const child = spawn('yarn', ['start'], {
    cwd: appDir,
    env: runtimeEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  let startError: Error | undefined
  child.once('error', (error) => { startError = error })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  try {
    const deadline = Date.now() + 180_000
    let ready = false
    while (Date.now() < deadline) {
      if (startError) throw startError
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Packed standalone app exited before readiness.')
      const response = await fetch(`${baseUrl}/login`, { signal: AbortSignal.timeout(5_000) }).catch(() => null)
      if (response?.ok) {
        ready = true
        break
      }
      await delay(500)
    }
    if (!ready) throw new Error('Packed standalone app did not become ready within 180 seconds.')

    await run(baseUrl, runtimeEnv)
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const pid = process.platform === 'win32' ? child.pid : -child.pid
      try { process.kill(pid, 'SIGTERM') } catch { /* Process already exited. */ }
      const terminated = await Promise.race([closed.then(() => true), delay(5_000).then(() => false)])
      if (!terminated) {
        try { process.kill(pid, 'SIGKILL') } catch { /* Process already exited. */ }
        await closed
      }
    }
  }
}

export async function probePackedKernelApp(appDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  await withPackedStandaloneApp(appDir, env, async (baseUrl) => {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        email: env.OM_INIT_SUPERADMIN_EMAIL ?? '',
        password: env.OM_INIT_SUPERADMIN_PASSWORD ?? '',
      }),
    })
    assert.equal(login.status, 200, 'Kernel auth login must succeed')
    const data: { token?: unknown } = await login.json()
    assert.ok(typeof data.token === 'string' && data.token.length > 0, 'Login must return a token')
    const profile = await fetch(`${baseUrl}/api/auth/profile`, {
      headers: { Authorization: `Bearer ${data.token}` },
      signal: AbortSignal.timeout(10_000),
    })
    assert.equal(profile.status, 200, 'Kernel auth profile must serve authenticated requests')
    console.log('Packed kernel app built and started, and authenticated profile returned 200.')
  })
}
