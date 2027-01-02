import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const customersSeeder: ModuleCli = {
  command: 'customers',
  databaseAccess: 'tenant-or-maintenance',
  async run(argv) {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { runPerfSeed } = await import('./lib/run')
    const { seedCustomerDictionaries, ensureCustomerCustomFieldDefinitions } = await import('@open-mercato/core/modules/customers/cli')
    process.exitCode = await runPerfSeed(argv, {
      createContainer: () => createRequestContainer(),
      seedDictionaries: async (em, scope) => {
        await seedCustomerDictionaries(em, scope)
        await em.flush()
      },
      ensureCustomFieldDefinitions: (em, tenantId) => ensureCustomerCustomFieldDefinitions(em, tenantId),
      writeLine: (line) => {
        process.stdout.write(`${line}\n`)
      },
      writeError: (line) => {
        process.stderr.write(`${line}\n`)
      },
    })
  },
}

export default customersSeeder
