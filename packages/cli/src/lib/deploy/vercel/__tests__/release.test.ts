import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { previewReleaseEnvironment, runVercelPreviewRelease, type VercelPreviewReleaseOptions } from '../release'

function options(): VercelPreviewReleaseOptions {
  return {
    cwd: '.', expectedNeonEndpointId: 'ep-preview-a123',
    directDatabaseUrl: 'postgresql://test:secret@ep-preview-a123.eu-west-1.aws.neon.tech/app?sslmode=require',
    databaseUrl: 'postgresql://test:secret@ep-preview-a123-pooler.eu-west-1.aws.neon.tech/app?sslmode=require',
    runtimeEnv: { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'test-fixture', LOOKUP_HASH_PEPPER: 'fixture-pepper' },
  }
}

it('uses only Preview release secrets, the direct TLS connection and production-safe init settings', () => {
  const input = options()
  input.runtimeEnv = { ...input.runtimeEnv, JWT_SECRET: '[SENSITIVE]', NODE_OPTIONS: '--inspect', PGHOST: 'foreign', VERCEL_TOKEN: 'ignored', DATABASE_URL: 'foreign' }
  const env = previewReleaseEnvironment(input)
  expect(env.DATABASE_URL).toBe(input.directDatabaseUrl.replace('sslmode=require', 'sslmode=verify-full'))
  expect(env).toMatchObject({ NODE_ENV: 'production', TENANT_DATA_ENCRYPTION_FALLBACK_KEY: 'test-fixture', LOOKUP_HASH_PEPPER: 'fixture-pepper' })
  for (const name of ['JWT_SECRET', 'NODE_OPTIONS', 'PGHOST', 'VERCEL_TOKEN']) expect(env[name]).toBeUndefined()
})

it.each([
  ['different endpoint with the same database name', (input: VercelPreviewReleaseOptions) => { input.databaseUrl = input.databaseUrl.replace('ep-preview', 'ep-another') }],
  ['unconfirmed endpoint', (input: VercelPreviewReleaseOptions) => { input.expectedNeonEndpointId = 'ep-another-a123' }],
  ['different database', (input: VercelPreviewReleaseOptions) => { input.databaseUrl = input.databaseUrl.replace('/app?', '/other?') }],
  ['different role', (input: VercelPreviewReleaseOptions) => { input.directDatabaseUrl = input.directDatabaseUrl.replace('test:', 'other:') }],
  ['redirect in driver options', (input: VercelPreviewReleaseOptions) => { input.directDatabaseUrl += '&host=other.example' }],
  ['missing TLS', (input: VercelPreviewReleaseOptions) => { input.databaseUrl = input.databaseUrl.split('?')[0] }],
  ['weak TLS', (input: VercelPreviewReleaseOptions) => { input.directDatabaseUrl = input.directDatabaseUrl.replace('require', 'disable') }],
  ['masked key', (input: VercelPreviewReleaseOptions) => { input.runtimeEnv = { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '[SENSITIVE]' } }],
  ['missing keys', (input: VercelPreviewReleaseOptions) => { input.runtimeEnv = {} }],
] as const)('rejects %s without printing connection strings', (_description, change) => {
  const input = options()
  change(input)
  expect(() => previewReleaseEnvironment(input)).toThrow()
  expect(() => previewReleaseEnvironment(input)).not.toThrow(/postgresql:|test:secret/)
})

it('rejects a release directory containing local dotenv configuration', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'om-release-env-'))
  try {
    await writeFile(join(cwd, '.env.production.local'), 'DATABASE_URL=sentinel')
    await expect(runVercelPreviewRelease({ ...options(), cwd })).rejects.toThrow('dotenv')
  } finally { await rm(cwd, { force: true, recursive: true }) }
})
