'use strict'

const SOURCE_PROVIDER_PACKAGE = /^@open-mercato\/(?:cache-provider-(?:jsonfile|memory|redis-legacy|sqlite|kit(?:\/[a-zA-Z]+)?)|queue-provider-(?:local|bullmq|kit(?:\/[a-zA-Z-]+)?)|rate-limit-provider-(?:memory|redis)|kms-driver-vault(?:\/client)?|fulltext-meilisearch|search-token-provider-postgres|vector-store-(?:pgvector|qdrant)|scheduler-provider-(?:local|bullmq|postgres)|event-transport-provider-(?:postgres|nats))$/

// TEMPORARY (TypeScript 7 migration): redirect test-code `import ts from
// 'typescript'` to the JS-based TypeScript installed under the `typescript-js`
// npm alias. Native TS 7 is a Go compiler and no longer ships the JavaScript
// compiler API (`ts.createSourceFile`, `ts.ScriptTarget`, …) that structural
// tests rely on. Test-code requires are resolved by jest's own module runtime,
// which the ts-jest transformer's `Module._resolveFilename` patch does not
// cover — hence this jest `resolver`. Remove once tests no longer need the
// classic TS API on native TS 7.
module.exports = (request, options) => {
  if (request === 'typescript') {
    return options.defaultResolver('typescript-js', options)
  }
  if (SOURCE_PROVIDER_PACKAGE.test(request)) {
    // The host is tested from source. Use each default provider's source export
    // (the `@open-mercato/source` condition) so the same tests work before the
    // packages are built.
    return options.defaultResolver(request, { ...options, conditions: ['@open-mercato/source', ...(options.conditions ?? [])] })
  }
  return options.defaultResolver(request, options)
}
