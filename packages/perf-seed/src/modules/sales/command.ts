import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const salesSeeder: ModuleCli = {
  command: 'sales',
  databaseAccess: 'tenant-or-maintenance',
  async run(argv) {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { runPerfSeed } = await import('./lib/run')
    process.exitCode = await runPerfSeed(argv, {
      createContainer: () => createRequestContainer(),
      writeLine: (line) => console.log(line),
      writeError: (line) => console.error(line),
    })
  },
}

export default salesSeeder
