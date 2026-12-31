import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const catalogSeeder: ModuleCli = {
  command: 'catalog',
  databaseAccess: 'tenant-or-maintenance',
  async run(argv) {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { runPerfSeed } = await import('./lib/run')
    const { seedCatalogUnits } = await import('@open-mercato/core/modules/catalog/lib/seeds')
    process.exitCode = await runPerfSeed(argv, {
      createContainer: () => createRequestContainer(),
      seedUnits: async (em, scope) => {
        await seedCatalogUnits(em, scope)
      },
      writeLine: (line) => {
        process.stdout.write(`${line}\n`)
      },
      writeError: (line) => {
        process.stderr.write(`${line}\n`)
      },
    })
  },
}

export default catalogSeeder
