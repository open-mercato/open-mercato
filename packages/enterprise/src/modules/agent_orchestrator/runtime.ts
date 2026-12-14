import { setTimeout as delay } from 'node:timers/promises'
import type { ModuleRuntime } from '@open-mercato/shared/modules/runtime'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { sweepProcessStarts } from './lib/processes/startPublication'

const logger = createLogger('agent_orchestrator').child({ component: 'process-start-reconciler' })

export const runtime: ModuleRuntime = {
  roles: ['worker'],
  async start({ signal }) {
    const reconcile = async () => {
      while (!signal.aborted) {
        try {
          await runInOwnedRequestScope(async () => sweepProcessStarts(await createRequestContainer(), signal))
        } catch (error) {
          logger.warn('Unable to scan for pending process starts', { err: error })
          getTelemetryRuntime()?.reportError(error, {
            module: 'agent_orchestrator',
            code: 'agent_orchestrator.process_start_sweep_failed',
          })
        }
        try {
          await delay(5_000, undefined, { signal })
        } catch (error) {
          if (!signal.aborted) throw error
        }
      }
    }
    const running = reconcile()
    return { stop: () => running }
  },
}

export default runtime
