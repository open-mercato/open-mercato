// Usage (cwd = apps/mercato, profile env sourced): node oauth-disconnect.mjs <tenantId> <organizationId> <force:true|false>
// Separate cold process: boots the app registry, resolves the DI integrationOAuthGrantService and calls disconnect() on the
// test_oauth_grant grant of the given scope. Prints the outcome or the error code; never prints tokens.
const [tenantId, organizationId, forceArg] = process.argv.slice(2)
const force = forceArg === 'true'
const { bootstrapFromAppRoot } = await import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
await bootstrapFromAppRoot(process.cwd())
const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
const container = await createRequestContainer()
const service = container.resolve('integrationOAuthGrantService')
const descriptor = {
  integrationId: 'test_oauth_grant',
  authorizationEndpoint: 'http://127.0.0.1:9/authorize',
  tokenEndpoint: 'http://127.0.0.1:9/token',
  revocationEndpoint: 'http://127.0.0.1:9/revoke',
  defaultScopes: ['test.read', 'test.write'],
}
const owner = { integrationId: 'test_oauth_grant', tenantId, organizationId }
const started = Date.now()
try {
  const result = await service.disconnect(descriptor, owner, { expectedRevisedAt: null, force })
  console.log(JSON.stringify({ force, outcome: 'returned', result, ms: Date.now() - started }))
} catch (error) {
  console.log(JSON.stringify({ force, outcome: 'threw', name: error?.name, code: error?.code ?? error?.body?.code ?? null, status: error?.status ?? null, message: String(error?.message ?? error).slice(0, 200), stack: String(error?.stack ?? "").split("\n").slice(1, 16).map((l) => l.trim().replace(/\(?\/Users[^)]*\/(packages|node_modules)/, "(")).join(" <- "), ms: Date.now() - started }))
}
process.exit(0)
