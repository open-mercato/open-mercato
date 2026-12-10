# `@open-mercato/enterprise-kms-driver-gcp`

Enterprise Google Cloud KMS envelope driver (`open-mercato/gcp-kms`) for Open Mercato tenant data encryption.

## Requirements

- Open Mercato Enterprise enabled (`OM_ENABLE_ENTERPRISE_MODULES=true`) and `encryption_keys` schema migrated.
- Pre-provisioned symmetric `ENCRYPT_DECRYPT` `CryptoKey` resource (`projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key>`).
- Application Default Credentials (ADC) backed by an attached GKE/Cloud Run/Compute Engine service account or Workload Identity Federation — no static service-account key JSON required.
- Full CRC32C integrity verification on every `encrypt` and `decrypt` request and response per Google Cloud KMS data integrity guidelines.

## Registration (`src/providers/kms.ts`)

```ts
import gcpKmsPackageMetadata from '@open-mercato/enterprise-kms-driver-gcp/package.json'
import { defineKmsDriverRegistration } from '@open-mercato/shared/lib/encryption/kms-driver'

export const kmsDrivers = [
  defineKmsDriverRegistration({
    packageMetadata: gcpKmsPackageMetadata,
    load: () => import('@open-mercato/enterprise-kms-driver-gcp').then(({ kmsDriver }) => kmsDriver),
    settings: () => ({
      cryptoKeyName: process.env.OM_GCP_KMS_CRYPTO_KEY,
      explicitKeyVersion: process.env.OM_GCP_KMS_EXPLICIT_KEY_VERSION,
      deploymentNamespace: process.env.OM_KMS_DEPLOYMENT_NAMESPACE,
      profileId: process.env.OM_KMS_PROFILE_ID,
      allowedHistoricalCryptoKeys: process.env.OM_GCP_KMS_ALLOWED_HISTORICAL_KEYS?.split(',').filter(Boolean),
    }),
  }),
]
```

Run `yarn generate`, rebuild, and configure every serving and key-consuming process (web, workers, scheduler, CLI) with `OM_KMS_DRIVER=open-mercato/gcp-kms`.

## Minimal IAM Permissions

- Runtime serving service account: `roles/cloudkms.cryptoKeyEncrypterDecrypter` (`cloudkms.cryptoKeyVersions.useToEncrypt`, `cloudkms.cryptoKeyVersions.useToDecrypt`) scoped to the specific `CryptoKey`.
- Read-only recovery service account: `roles/cloudkms.cryptoKeyDecrypter` (`cloudkms.cryptoKeyVersions.useToDecrypt`) scoped to the source `CryptoKey`.
- Never grant `cloudkms.cryptoKeyVersions.destroy` to runtime roles; configure long `destroyScheduledDuration` retention.
