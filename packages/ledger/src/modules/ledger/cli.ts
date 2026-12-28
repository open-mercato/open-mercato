// Operator commands for the account-create idempotency migration and the
// reporting pilot (spec: "Approved account-create migration", "Phase 1
// reporting pilot"). CLI output is operator-facing and not localized.
//
//   mercato ledger idempotency-cutover --tenant <id> --org <id> [--off]
//   mercato ledger bump-epoch          --tenant <id> --org <id>
//   mercato ledger invalidate-reports  --tenant <id> --org <id>
//   mercato ledger sweep-idempotency
//   mercato ledger attest-base-currency --tenant <id> --org <id>
//   mercato ledger seed-perf --tenant <id> --org <id> --tier XS|S|M|L [--link-existing] [--dry-run]

import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { bumpIdempotencyEpoch, bumpReportRevision, setIdempotencyKeyRequired, type ScopeState } from './lib/scopeState'
import { sweepIdempotencyReceipts } from './lib/idempotency'
import { attestBaseCurrency } from './lib/baseCurrencyFence'
import { runPerfSeed } from './lib/perfSeed/run'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function readScope(rest: string[], usage: string): { tenantId: string; organizationId: string; args: Record<string, string | boolean> } | null {
  const args = parseModuleCliOptions(rest)
  const tenantId = String(args.tenantId ?? args.tenant ?? '')
  const organizationId = String(args.organizationId ?? args.orgId ?? args.org ?? '')
  if (!UUID_PATTERN.test(tenantId) || !UUID_PATTERN.test(organizationId)) {
    console.error(`Usage: ${usage}`)
    process.exitCode = 1
    return null
  }
  return { tenantId, organizationId, args }
}

async function withEm<T>(work: (em: EntityManager) => Promise<T>): Promise<T> {
  const container = await createRequestContainer()
  try {
    return await work(container.resolve('em') as EntityManager)
  } finally {
    await (container as { dispose?: () => Promise<void> }).dispose?.()
  }
}

type CliScope = { tenantId: string; organizationId: string }

async function findScopeError(em: EntityManager, scope: CliScope): Promise<string | null> {
  const rows = await em.execute<Array<{ tenant_id: string; deleted_at: Date | string | null }>>(
    'select tenant_id::text as tenant_id, deleted_at from organizations where id = ?',
    [scope.organizationId],
  )
  const organization = rows[0]
  if (!organization || organization.deleted_at) return `Organization ${scope.organizationId} not found`
  if (organization.tenant_id !== scope.tenantId) return `Organization ${scope.organizationId} does not belong to tenant ${scope.tenantId}`
  return null
}

async function withScopedEm<T>(scope: CliScope, work: (em: EntityManager) => Promise<T>): Promise<T | null> {
  return withEm(async (em) => {
    const error = await findScopeError(em, scope)
    if (error) {
      console.error(error)
      process.exitCode = 1
      return null
    }
    return work(em)
  })
}

const printState = (label: string, scope: { tenantId: string; organizationId: string }, state: ScopeState) =>
  console.log(JSON.stringify({ action: label, ...scope, ...state }))

const cutover: ModuleCli = {
  command: 'idempotency-cutover',
  async run(rest) {
    const parsed = readScope(rest, 'mercato ledger idempotency-cutover --tenant <tenantId> --org <organizationId> [--off]')
    if (!parsed) return
    const off = parsed.args.off === true || parseBooleanToken(String(parsed.args.off ?? '')) === true
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const state = await withScopedEm(scope, (em) => setIdempotencyKeyRequired(em, scope, !off))
    if (!state) return
    printState(off ? 'idempotency-cutover-off' : 'idempotency-cutover-on', scope, state)
  },
}

const bumpEpoch: ModuleCli = {
  command: 'bump-epoch',
  async run(rest) {
    const parsed = readScope(rest, 'mercato ledger bump-epoch --tenant <tenantId> --org <organizationId>')
    if (!parsed) return
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const state = await withScopedEm(scope, (em) => bumpIdempotencyEpoch(em, scope))
    if (!state) return
    printState('bump-epoch', scope, state)
  },
}

const invalidateReports: ModuleCli = {
  command: 'invalidate-reports',
  async run(rest) {
    const parsed = readScope(rest, 'mercato ledger invalidate-reports --tenant <tenantId> --org <organizationId>')
    if (!parsed) return
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const state = await withScopedEm(scope, (em) => bumpReportRevision(em, scope))
    if (!state) return
    printState('invalidate-reports', scope, state)
  },
}

const sweep: ModuleCli = {
  command: 'sweep-idempotency',
  async run() {
    const result = await withEm((em) => sweepIdempotencyReceipts(em))
    console.log(JSON.stringify({ action: 'sweep-idempotency', ...result }))
  },
}

// For postings that predate the base-currency fence: records the scope's
// current single base as the base its postings use. Only run it after
// independently checking that every existing posting was made in that base.
const attestBase: ModuleCli = {
  command: 'attest-base-currency',
  async run(rest) {
    const parsed = readScope(rest, 'mercato ledger attest-base-currency --tenant <tenantId> --org <organizationId>')
    if (!parsed) return
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const result = await withScopedEm(scope, (em) => attestBaseCurrency(em, scope))
    if (!result) return
    console.log(JSON.stringify({ action: 'attest-base-currency', ...scope, ...result }))
    if (!result.ok) process.exitCode = 1
  },
}

const seedPerf: ModuleCli = {
  command: 'seed-perf',
  databaseAccess: 'tenant-or-maintenance',
  async run(rest) {
    const exitCode = await runPerfSeed(rest, {
      createContainer: createRequestContainer,
      writeLine: (line) => {
        process.stdout.write(`${line}\n`)
      },
      writeError: (line) => {
        process.stderr.write(`${line}\n`)
      },
    })
    process.exitCode = exitCode
  },
}

const commands = [cutover, bumpEpoch, invalidateReports, sweep, attestBase, seedPerf]

export default commands
