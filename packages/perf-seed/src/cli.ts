import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { runSeeder } from './lib/runSeeder.ts'

const currentDir = path.dirname(fileURLToPath(import.meta.url))

const seederModules = {
  messages: './modules/messages/command.ts',
  catalog: './modules/catalog/command.ts',
  customers: './modules/customers/command.ts',
  sales: './modules/sales/command.ts',
  staff: './modules/staff/command.ts',
  warranty_claims: './modules/warranty_claims/command.ts',
  wms: './modules/wms/command.ts',
  ledger: './modules/ledger/command.ts',
} as const

const [suite, ...argv] = process.argv.slice(2)
const relativeModule = Object.hasOwn(seederModules, suite ?? '')
  ? seederModules[suite as keyof typeof seederModules]
  : null

if (!relativeModule) {
  process.stderr.write(`Usage: yarn perf:seed <${Object.keys(seederModules).join('|')}> --tenant <uuid> --org <uuid> --tier <XS|S|M|L>\n`)
  process.exit(2)
}

const moduleUrl = pathToFileURL(path.resolve(currentDir, relativeModule)).href

// Register tsx only after runSeeder finishes bootstrapping the compiled app graph,
// so the ESM loader hook does not intercept thousands of compiled .mercato/cache files.
async function loadSeederCommand(): Promise<ModuleCli> {
  const { register } = await import('tsx/esm/api')
  register()
  const loaded = await import(moduleUrl) as { default?: ModuleCli }
  if (!loaded.default) {
    throw new Error(`Performance seeder "${suite}" did not export a default ModuleCli command.`)
  }
  return loaded.default
}

runSeeder(loadSeederCommand, argv, `perf-seed:${suite}`).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  },
)
