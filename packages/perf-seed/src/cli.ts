import messagesSeeder from './modules/messages/command'
import catalogSeeder from './modules/catalog/command'
import customersSeeder from './modules/customers/command'
import salesSeeder from './modules/sales/command'
import staffSeeder from './modules/staff/command'
import warrantyClaimsSeeder from './modules/warranty_claims/command'
import wmsSeeder from './modules/wms/command'
import ledgerSeeder from './modules/ledger/command'
import { runSeeder } from './lib/runSeeder'

const seeders = { messages: messagesSeeder, catalog: catalogSeeder, customers: customersSeeder, sales: salesSeeder, staff: staffSeeder, warranty_claims: warrantyClaimsSeeder, wms: wmsSeeder, ledger: ledgerSeeder }

const [suite, ...argv] = process.argv.slice(2)
const seeder = Object.hasOwn(seeders, suite ?? '') ? seeders[suite as keyof typeof seeders] : null

if (!seeder) {
  process.stderr.write(`Usage: yarn perf:seed <${Object.keys(seeders).join('|')}> --tenant <uuid> --org <uuid> --tier <XS|S|M|L>\n`)
  process.exit(2)
}

runSeeder(seeder, argv, `perf-seed:${suite}`).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  },
)
