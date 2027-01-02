import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const warrantyClaimsSeeder: ModuleCli = {
  command: 'warranty_claims',
  databaseAccess: 'tenant-or-maintenance',
  async run(argv) {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { runPerfSeed } = await import('./lib/run')
    process.exitCode = await runPerfSeed(argv, {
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

export default warrantyClaimsSeeder
