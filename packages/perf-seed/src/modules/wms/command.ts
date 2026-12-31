import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const wmsSeeder: ModuleCli = {
  command: 'wms',
  databaseAccess: 'tenant-or-maintenance',
  async run(argv) {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { runWmsPerfSeed } = await import('./lib/run')
    process.exitCode = await runWmsPerfSeed(argv, {
      createContainer: () => createRequestContainer(),
      writeLine: (line) => console.log(line),
      writeError: (line) => console.error(line),
    })
  },
}

export default wmsSeeder
