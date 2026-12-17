import { writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createStandaloneCommandRunner } from '../../lib/standalone-command.mjs'
import { createStandaloneCleanup, registerStandaloneCleanup } from '../../lib/standalone-local-cleanup.mjs'

const [mode, markerPath] = process.argv.slice(2)
if (mode === 'child') {
  console.log('READY')
  await delay(2500)
  writeFileSync(markerPath, 'finished')
} else {
  const runner = createStandaloneCommandRunner()
  const cleanup = createStandaloneCleanup({ stopCommand: runner.stop, stopServer: async () => {}, stopDatabase: () => {} })
  registerStandaloneCleanup(cleanup)
  try {
    await runner.run(process.execPath, [process.argv[1], 'child', markerPath])
  } catch (error) {
    await cleanup()
    throw error
  }
}
