import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PACKAGE_DIR = path.resolve(__dirname, '../..')
const REPO_ROOT = path.resolve(PACKAGE_DIR, '../..')
const PACKED_WORKSPACES = ['kms-driver-vault', 'search-token-provider-postgres', 'shared'] as const

const SMOKE_SCRIPT = `
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import {
  DEFAULT_SEARCH_TOKEN_PROVIDER_ID,
  defineSearchTokenProviderRegistration,
  prepareSearchTokenProvider,
  setSearchTokenProviderRegistrations,
} from '@open-mercato/shared/lib/search/tokenProvider'
import { buildSearchTokensInPredicate, findEntityIdsBySearchTokens } from '@open-mercato/shared/lib/search/tokenLookup'
import { hashSearchToken, resolveSearchTokenReadKeys } from '@open-mercato/shared/lib/search/tokenKey'

const require = createRequire(process.argv[1])

// 1. Verify @open-mercato/search is genuinely absent from the packed runtime.
let searchAbsent = false
try {
  await import('@open-mercato/search')
} catch {
  searchAbsent = true
}
assert.equal(searchAbsent, true, '@open-mercato/search must not be installed in shared-only packed runtime')

// 2. Verify packed provider package manifest invariants.
const providerPkgPath = require.resolve('@open-mercato/search-token-provider-postgres/package.json')
const providerPkg = JSON.parse(readFileSync(providerPkgPath, 'utf8'))
const omRuntimeDeps = Object.keys(providerPkg.dependencies ?? {}).filter((dep) => dep.startsWith('@open-mercato/'))
assert.deepEqual(omRuntimeDeps, [], 'provider package must have zero @open-mercato/* runtime dependencies')
assert.deepEqual(Object.keys(providerPkg.dependencies ?? {}), [], 'provider package must not pin a direct kysely copy that conflicts with MikroORM')
assert.equal(providerPkg.peerDependencies?.kysely, '>=0.29.5 <1.0.0', 'provider package must declare kysely as a peer dependency')
assert.equal(providerPkg.openMercato?.searchTokenProvider?.id, DEFAULT_SEARCH_TOKEN_PROVIDER_ID)

// 3. Verify client-safe config surface.
const searchConfig = resolveSearchConfig()
assert.equal(typeof searchConfig.enabled, 'boolean')

// 4. Default resolution without an app manifest resolves open-mercato/postgres.
const defaultProvider = await prepareSearchTokenProvider({ forceReload: true })
assert.equal(defaultProvider.id, DEFAULT_SEARCH_TOKEN_PROVIDER_ID)

// 5. Explicit registration through defineSearchTokenProviderRegistration succeeds against packed tarball.
const registration = defineSearchTokenProviderRegistration({
  packageMetadata: providerPkg,
  load: () =>
    import('@open-mercato/search-token-provider-postgres').then(
      ({ searchTokenProvider }) => searchTokenProvider,
    ),
  settings: () => ({}),
})
setSearchTokenProviderRegistrations([registration])
const registeredProvider = await prepareSearchTokenProvider({ forceReload: true })
assert.equal(registeredProvider.id, DEFAULT_SEARCH_TOKEN_PROVIDER_ID)

// 6. Exercise positive predicate compilation and direct lookup against a mock Kysely executor.
const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const recordId = '33333333-3333-4333-8333-333333333333'
const readKeys = await resolveSearchTokenReadKeys({ tenantId, domain: 'plaintext' })
assert.ok(readKeys.length > 0, 'expected at least one search-token read key')
const expectedHash = hashSearchToken('alpha', readKeys[0])

class MockConnection {
  async executeQuery(compiledQuery) {
    const text = compiledQuery.sql
    if (text.includes('pg_catalog.format_type')) {
      return { rows: [{ token_hash_type: 'bigint', has_shadow: false }] }
    }
    if (text.includes('search_token_entity_types')) {
      return { rows: [{ id: 1, name: 'customers:customer_entity' }] }
    }
    if (text.includes('search_token_fields')) {
      return { rows: [{ id: 10, name: 'display_name' }] }
    }
    if (text.includes('from "search_tokens"') || text.includes('from search_tokens')) {
      return { rows: [{ entity_id: recordId }] }
    }
    return { rows: [] }
  }
  async *streamQuery() {}
}

class MockDriver extends DummyDriver {
  async acquireConnection() {
    return new MockConnection()
  }
}

const db = new Kysely({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new MockDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const lookup = await findEntityIdsBySearchTokens({
  db,
  entityType: 'customers:customer_entity',
  query: 'alpha',
  fields: ['display_name'],
  scope: { tenantId, organizationIds: [orgId] },
  config: searchConfig,
})
assert.equal(lookup.matched, true)
assert.deepEqual(lookup.ids, [recordId])

const readContext = await registeredProvider.prepareReadContext(db, {
  entityTypes: ['customers:customer_entity'],
  fields: ['display_name'],
  tenantId,
})
const compiled = db
  .selectFrom('customer_entities')
  .select('id')
  .where((eb) =>
    buildSearchTokensInPredicate({
      eb,
      alias: 'st_packed',
      entity: 'customers:customer_entity',
      field: 'display_name',
      tokens: ['alpha'],
      legacyHashes: [expectedHash.hash],
      recordIdColumn: 'customer_entities.id',
      recordIdIsUuid: true,
      tenantId,
      organizationScope: { ids: [orgId], includeNull: false },
      applyOrganizationScope: (query, column, scope) => query.where(column, 'in', scope.ids),
      compactContext: readContext,
    }),
  )
  .compile()
assert.equal(compiled.sql.includes('search_tokens'), true)

await db.destroy()
process.stdout.write(JSON.stringify({
  ok: true,
  providerId: registeredProvider.id,
  matchedIds: lookup.ids,
  searchAbsent,
}))
`

jest.setTimeout(120_000)

describe('packed @open-mercato/search-token-provider-postgres shared-only smoke', () => {
  let workDir = ''

  afterEach(() => {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true })
      workDir = ''
    }
  })

  it('runs shared token lookup and provider preparation from packed tarballs without @open-mercato/search or an app registry', () => {
    workDir = mkdtempSync(path.join(os.tmpdir(), 'om-search-token-packed-'))
    const packDir = path.join(workDir, 'pack')
    const appDir = path.join(workDir, 'app')
    const appNodeModules = path.join(appDir, 'node_modules')
    const omScopeDir = path.join(appNodeModules, '@open-mercato')
    mkdirSync(packDir, { recursive: true })
    mkdirSync(omScopeDir, { recursive: true })

    writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'packed-shared-token-smoke', private: true, type: 'module', version: '0.0.0' }),
    )

    // Link non-@open-mercato runtime dependencies from the workspace root so the packed smoke test stays offline-safe,
    // while keeping @open-mercato/* strictly limited to the three packed tarballs.
    const rootNodeModules = path.join(REPO_ROOT, 'node_modules')
    for (const entry of readdirSync(rootNodeModules)) {
      if (entry === '@open-mercato' || entry.startsWith('.')) continue
      symlinkSync(path.join(rootNodeModules, entry), path.join(appNodeModules, entry))
    }

    for (const workspace of PACKED_WORKSPACES) {
      const workspaceDir = path.join(REPO_ROOT, 'packages', workspace)
      if (!existsSync(path.join(workspaceDir, 'dist'))) {
        execFileSync(process.execPath, ['build.mjs'], { cwd: workspaceDir, stdio: 'pipe', timeout: 120_000 })
      }
      const tarball = path.join(packDir, `${workspace}.tgz`)
      execFileSync('yarn', ['pack', '--out', tarball], { cwd: workspaceDir, stdio: 'pipe', timeout: 120_000 })
      const targetDir = path.join(omScopeDir, workspace)
      mkdirSync(targetDir, { recursive: true })
      execFileSync('tar', ['-xzf', tarball, '-C', targetDir, '--strip-components=1'], { stdio: 'pipe' })
    }

    const smokePath = path.join(appDir, 'smoke.mjs')
    writeFileSync(smokePath, SMOKE_SCRIPT, 'utf8')

    const output = execFileSync(process.execPath, [smokePath], {
      cwd: appDir,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        OM_SEARCH_ENABLED: 'true',
        OM_SEARCH_TOKEN_INSTANCE_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
    })

    expect(JSON.parse(output)).toEqual({
      ok: true,
      providerId: 'open-mercato/postgres',
      matchedIds: ['33333333-3333-4333-8333-333333333333'],
      searchAbsent: true,
    })
  })
})
