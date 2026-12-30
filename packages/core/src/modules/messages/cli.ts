import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { SEED_PERF_USAGE } from './lib/perfSeed/options'
import { runPerfSeed } from './lib/perfSeed/run'

const seedPerfCommand: ModuleCli = {
  command: 'seed-perf',
  databaseAccess: 'tenant-or-maintenance',
  help: SEED_PERF_USAGE,
  async run(rest) {
    process.exitCode = await runPerfSeed(rest, {
      createContainer: () => createRequestContainer(),
      writeLine: (line) => {
        process.stdout.write(`${line}\n`)
      },
      writeError: (line) => {
        process.stderr.write(`${line}\n`)
      },
    })
  },
}

const messagesCliCommands: ModuleCli[] = [seedPerfCommand]

export default messagesCliCommands
