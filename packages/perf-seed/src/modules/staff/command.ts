import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const staffSeeder: ModuleCli = {
  command: 'staff',
  databaseAccess: 'tenant-or-maintenance',
  async run(argv) {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const { runStaffPerfSeed } = await import('./lib/run')
    process.exitCode = await runStaffPerfSeed(argv, {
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

export default staffSeeder
