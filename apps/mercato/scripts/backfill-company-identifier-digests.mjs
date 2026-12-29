import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'

let stage = 'arguments'
try {
  const { values } = parseArgs({
    options: {
      tenant: { type: 'string', multiple: true },
      org: { type: 'string', multiple: true },
      apply: { type: 'boolean', default: false },
    },
  })
  const scopeId = z.tuple([z.uuid().toLowerCase()])
  const [tenantId] = scopeId.parse(values.tenant)
  const [organizationId] = scopeId.parse(values.org)
  const { apply } = values

  stage = 'bootstrap'
  const { installNextSubpathResolveHook } = await import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
  installNextSubpathResolveHook()
  const envFile = new URL('../.env', import.meta.url)
  if (existsSync(envFile)) process.loadEnvFile(envFile)
  const { bootstrapFromAppRoot } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
  await bootstrapFromAppRoot(fileURLToPath(new URL('..', import.meta.url)))

  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const { runInOwnedRequestScope } = await import('@open-mercato/shared/lib/di/request-scope')
  const { validateDeclaredDatabaseBinding } = await import('@open-mercato/shared/lib/db/declarations')
  const { runWithFreshDatabaseExecutionContext } = await import('@open-mercato/shared/lib/db/runtime')
  const { backfillCompanyIdentifierDigests } = await import('@open-mercato/core/modules/customers/lib/backfillCompanyIdentifiers')
  const { flushBeforeExit } = await import('@open-mercato/cli/lib/flush-before-exit')

  stage = 'scope'
  const operation = 'customers.backfill-company-identifier-digests'
  const context = { kind: 'tenant', tenantId, source: 'cli', operation }
  const valid = await runWithFreshDatabaseExecutionContext(
    { kind: 'identity', tenantId, source: 'identity', operation },
    () => validateDeclaredDatabaseBinding({ context, organization: { id: organizationId } }, { requireValidator: true }),
  )
  if (!valid) throw new Error('[internal] Invalid company identifier maintenance scope')

  stage = apply ? 'apply' : 'preview'
  const result = await runWithFreshDatabaseExecutionContext(context, () => runInOwnedRequestScope(async () => {
    const container = await createRequestContainer()
    return container.resolve('em').fork().transactional(
      (em) => backfillCompanyIdentifierDigests({ em, container, tenantId, organizationId }, { apply }),
      { readOnly: !apply },
    )
  }))
  process.stdout.write(`${JSON.stringify({ apply, ...result })}\n`)
  await flushBeforeExit()
  process.exit(0)
} catch {
  process.stderr.write(`${JSON.stringify({ error: 'company_identifier_digest_backfill_failed', stage })}\n`)
  process.exit(1)
}
