import packageMetadata from '@open-mercato/kms-driver-vault/package.json'
import { defineKmsDriverRegistration } from '@open-mercato/shared/lib/encryption/kms-driver'

// KMS drivers that supply tenant data encryption keys. Registration is static and
// side-effect free: nothing below is loaded unless OM_KMS_DRIVER selects it.
//
// Existing deployments keep working unchanged: with OM_KMS_DRIVER unset, the
// TENANT_DATA_ENCRYPTION and VAULT_* settings select Vault, the derived fallback
// key or no encryption exactly as before. Set OM_KMS_DRIVER=open-mercato/vault to
// select the packaged Vault driver explicitly; a Vault outage then fails protected
// writes instead of falling back to another key.
//
// To add another driver, install its npm package as a direct dependency, append
// its documented registration below, run `yarn generate`, and set the same
// OM_KMS_DRIVER value on the web app, workers, scheduler and CLI.
export const kmsDrivers = [
  defineKmsDriverRegistration({
    packageMetadata,
    load: () => import('@open-mercato/kms-driver-vault').then(({ kmsDriver }) => kmsDriver),
    settings: () => ({
      vaultAddr: process.env.VAULT_ADDR,
      vaultToken: process.env.VAULT_TOKEN,
      vaultTokenFile: process.env.VAULT_TOKEN_FILE,
      mountPath: process.env.VAULT_KV_PATH,
      requestTimeoutMs: process.env.VAULT_REQUEST_TIMEOUT_MS,
      recoveryCooldownMs: process.env.VAULT_RECOVERY_COOLDOWN_MS,
      dekCacheTtlMs: process.env.VAULT_DEK_CACHE_TTL_MS,
    }),
  }),
]
