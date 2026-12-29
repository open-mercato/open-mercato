import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

// The CLI owns the Testcontainers dependency and the ephemeral PostgreSQL/app lifecycle.
const { GenericContainer, Wait } = createRequire(new URL('../packages/cli/package.json', import.meta.url))('testcontainers')
const token = randomUUID()
const specFilter = process.argv.slice(2).join('|') || 'TC-CRM-11514'
const vault = await new GenericContainer('hashicorp/vault:1.17')
  .withEnvironment({ VAULT_DEV_ROOT_TOKEN_ID: token })
  .withEntrypoint(['/bin/vault'])
  .withCommand(['server', '-dev', '-dev-listen-address=0.0.0.0:8200'])
  .withExposedPorts(8200)
  .withWaitStrategy(Wait.forHttp('/v1/sys/health', 8200))
  .start()

try {
  const run = spawnSync('yarn', ['test:integration:ephemeral', '--no-reuse-env', specFilter], {
    stdio: 'inherit',
    env: {
      ...process.env,
      OM_TEST_VAULT_CONTAINER: vault.getId(),
      ...(process.env.OM_KMS_DRIVER === '' ? {} : { OM_KMS_DRIVER: process.env.OM_KMS_DRIVER ?? 'open-mercato/vault' }),
      OM_KMS_DRIVER_PROBE_CACHE_MS: '1',
      TENANT_DATA_ENCRYPTION: 'yes',
      ...(process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
        ? { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY }
        : {}),
      VAULT_ADDR: `http://${vault.getHost()}:${vault.getMappedPort(8200)}`,
      VAULT_TOKEN: token,
      VAULT_KV_PATH: process.env.VAULT_KV_PATH ?? 'secret/data',
      VAULT_REQUEST_TIMEOUT_MS: '500',
      VAULT_RECOVERY_COOLDOWN_MS: '100',
    },
  })
  if (run.error) throw run.error
  process.exitCode = run.status ?? 1
} finally {
  await vault.stop()
}
