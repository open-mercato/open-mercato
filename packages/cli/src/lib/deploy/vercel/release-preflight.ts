import { fork } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REMOTE_PREFLIGHT_TIMEOUT_MS = 600_000

/** Older standalone releases cap the parent watchdog at 60s, including every remote SQL round trip. */
export function runRemotePreflightProbe(projectDir: string, env: NodeJS.ProcessEnv, timeoutMs = REMOTE_PREFLIGHT_TIMEOUT_MS): Promise<string> {
  const script = join(projectDir, 'scripts', 'dev-encryption-preflight.mjs')
  return new Promise((resolve, reject) => {
    const child = fork(script, ['--encryption-probe', projectDir], {
      cwd: projectDir, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...env, TENANT_DATA_ENCRYPTION_DEBUG: 'off', OM_LOG_DESTINATION: 'stderr', OM_LOG_LEVEL: 'error' },
    })
    let status: string | undefined
    let expired = false
    const terminate = () => { child.kill('SIGKILL') }
    const timer = setTimeout(() => { expired = true; terminate() }, timeoutMs)
    process.once('exit', terminate)
    child.on('message', (message) => { if (typeof message === 'string') status = message })
    child.once('error', () => {
      clearTimeout(timer)
      process.removeListener('exit', terminate)
      reject(new Error('Preview encryption preflight could not start.'))
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      process.removeListener('exit', terminate)
      if (!expired && code === 0 && status) resolve(status)
      else reject(new Error('Preview encryption preflight did not complete successfully.'))
    })
  })
}

export async function assertRemoteEncryptionCompatible(projectDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const script = join(projectDir, 'scripts', 'dev-encryption-preflight.mjs')
  const preflight = await import(pathToFileURL(script).href)
  const settings = { ...env, OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS: String(REMOTE_PREFLIGHT_TIMEOUT_MS) }
  const options = { projectDir, env: settings }
  if (typeof preflight.resolvePreflightTimeoutMs === 'function') {
    await preflight.assertEncryptionCompatible(options)
  } else {
    await preflight.assertEncryptionCompatible({ ...options, runProbe: runRemotePreflightProbe })
  }
}
