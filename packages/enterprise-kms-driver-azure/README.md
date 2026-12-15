# `@open-mercato/enterprise-kms-driver-azure`

Enterprise Azure Key Vault envelope driver (`open-mercato/azure-key-vault`) for Open Mercato tenant data encryption.

## Requirements

- Open Mercato Enterprise enabled (`OM_ENABLE_ENTERPRISE_MODULES=true`) and `encryption_keys` schema migrated.
- Pre-provisioned RSA Key Vault key (≥ 2048 bits) referenced by an explicit **versioned** key URI (`https://<vault>.vault.azure.net/keys/<name>/<version>`) whose origin is listed in `allowedVaultOrigins`.
- Production identity via Microsoft Entra Workload Identity (`WorkloadIdentityCredential`) or Managed Identity (`ManagedIdentityCredential`) — never developer CLI credentials.
- Wraps a fixed 72-byte context-bound frame (`OMDEK001 || 32-byte DEK || 32-byte SHA-256(canonicalContext)`) via remote `RSA-OAEP-256` and verifies both `keyID` and context digest on unwrap to detect cross-scope envelope swaps.

## Registration (`src/providers/kms.ts`)

```ts
import azureKvPackageMetadata from '@open-mercato/enterprise-kms-driver-azure/package.json'
import { defineKmsDriverRegistration } from '@open-mercato/shared/lib/encryption/kms-driver'

export const kmsDrivers = [
  defineKmsDriverRegistration({
    packageMetadata: azureKvPackageMetadata,
    load: () => import('@open-mercato/enterprise-kms-driver-azure').then(({ kmsDriver }) => kmsDriver),
    settings: () => ({
      keyUri: process.env.OM_AZURE_KV_KEY_URI,
      allowedVaultOrigins: process.env.OM_AZURE_KV_ALLOWED_ORIGINS?.split(',').filter(Boolean),
      allowedHistoricalKeyUris: process.env.OM_AZURE_KV_ALLOWED_HISTORICAL_URIS?.split(',').filter(Boolean),
      deploymentNamespace: process.env.OM_KMS_DEPLOYMENT_NAMESPACE,
      profileId: process.env.OM_KMS_PROFILE_ID,
      identityMode: 'chained',
      managedIdentityClientId: process.env.OM_AZURE_MANAGED_IDENTITY_CLIENT_ID,
    }),
  }),
]
```

Run `yarn generate`, rebuild, and configure every serving and key-consuming process (web, workers, scheduler, CLI) with `OM_KMS_DRIVER=open-mercato/azure-key-vault`.

## Minimal RBAC Permissions

- Runtime serving identity: `Key Vault Crypto Service Encryption User` (`Microsoft.KeyVault/vaults/keys/wrap/action`, `Microsoft.KeyVault/vaults/keys/unwrap/action`, `Microsoft.KeyVault/vaults/keys/read`) scoped to the specific Key Vault key.
- Read-only recovery identity: grant `unwrap/action` only on the historical source key URI(s).
- Enable Soft Delete + Purge Protection on the Key Vault and never grant delete/purge permissions to runtime roles.
