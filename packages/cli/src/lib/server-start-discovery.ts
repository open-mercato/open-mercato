import { fork } from 'node:child_process'
import type { DevSupervisorManifest } from './dev-supervisor-manifest'

export type ServerStartServices = Pick<DevSupervisorManifest, 'workers' | 'schedulerStartStatus'>
export type ServerStartDiscovery = ServerStartServices | 'full'
const discoveryFlag = 'OM_INTERNAL_SERVER_START_DISCOVERY'

export function takeServerStartDiscoveryRequest(): boolean {
  const requested = process.send !== undefined && process.env[discoveryFlag] === '1'
  delete process.env[discoveryFlag]
  return requested
}

export async function discoverServerStartServices(
  entry: URL,
  args: string[],
): Promise<ServerStartDiscovery | 'SIGTERM' | 'SIGINT'> {
  const child = fork(entry, args, {
    env: { ...process.env, [discoveryFlag]: '1' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  let interrupted: 'SIGTERM' | 'SIGINT' | undefined
  function stop(signal: 'SIGTERM' | 'SIGINT') {
    interrupted = signal
    child.kill(signal)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  try {
    return await new Promise<ServerStartDiscovery | 'SIGTERM' | 'SIGINT'>((resolve, reject) => {
      let result: ServerStartDiscovery | undefined
      child.on('message', (message) => {
        if (typeof message === 'object' && message !== null && 'serverStartDiscovery' in message) {
          result = message.serverStartDiscovery as ServerStartDiscovery
        }
      })
      child.once('error', reject)
      child.once('close', (code, signal) => {
        if (interrupted) resolve(interrupted)
        else if (code === 0 && result !== undefined) resolve(result)
        else reject(new Error(`[internal] Server startup discovery failed (${signal ?? `exit code ${code}`}).`))
      })
    })
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
}

export function sendServerStartDiscovery(result: ServerStartDiscovery): Promise<void> {
  return new Promise((resolve, reject) => {
    process.send!({ serverStartDiscovery: result }, (error: Error | null) => error ? reject(error) : resolve())
  })
}
