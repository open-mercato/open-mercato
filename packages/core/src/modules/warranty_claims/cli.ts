import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { runPerfSeed } from './lib/perfSeed/run'

const seedPerfCommand: ModuleCli = {
  databaseAccess: 'tenant-or-maintenance' as const,
  command: 'seed-perf',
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

const warrantyClaimsCliCommands: ModuleCli[] = [seedPerfCommand]

export default warrantyClaimsCliCommands
