import localPackageMetadata from '@open-mercato/storage-provider-local/package.json' with { type: 'json' }
import {
  defineStorageProviderRegistration,
  type StorageProviderRegistration,
} from '@open-mercato/shared/lib/storage/storage-driver'

/**
 * Platform storage providers available to all modules via `storageProviderService`,
 * `/api/storage-providers/*`, and Attachment Partitions.
 *
 * Local filesystem storage is registered and enabled by default for full
 * backward compatibility. Set OM_DEFAULT_STORAGE_PROVIDER=<driverKey|id> to
 * choose a different default provider for modules using `forDefault()`.
 *
 * To enable additional cloud storage providers, install the package, uncomment
 * or add its registration below, run `yarn generate`, and configure its
 * environment variables.
 *
 * OSS S3 (also activated automatically when OM_ENABLE_STORAGE_S3=true):
 *   import s3Pkg from '@open-mercato/storage-s3/package.json' with { type: 'json' }
 *   defineStorageProviderRegistration({
 *     packageMetadata: s3Pkg,
 *     load: () => import('@open-mercato/storage-s3/driver').then((mod) => mod.default),
 *     settings: (env = process.env) => ({
 *       bucket: env.STORAGE_S3_BUCKET?.trim() || undefined,
 *       region: env.STORAGE_S3_REGION?.trim() || undefined,
 *       endpoint: env.STORAGE_S3_ENDPOINT?.trim() || undefined,
 *     }),
 *   })
 *
 * Enterprise Cloud Providers (require OM_ENABLE_ENTERPRISE_MODULES=true):
 *   import r2Pkg from '@open-mercato/enterprise-storage-cloudflare-r2/package.json' with { type: 'json' }
 *   import gcsPkg from '@open-mercato/enterprise-storage-gcs/package.json' with { type: 'json' }
 *   import azurePkg from '@open-mercato/enterprise-storage-azure-blob/package.json' with { type: 'json' }
 *
 * Optional key-only retirement list (move a removed provider's driverKey/id here
 * in the same deployment change as removing its registration so historical records
 * fail closed instead of falling back):
 *   export const retiredStorageProviderKeys: readonly string[] = []
 */
export const storageProviders: readonly StorageProviderRegistration[] = [
  defineStorageProviderRegistration({
    packageMetadata: localPackageMetadata,
    load: () => import('@open-mercato/storage-provider-local').then((mod) => mod.default),
    settings: (env = process.env) => ({
      storageRoot: env.STORAGE_LOCAL_ROOT?.trim() || env.ATTACHMENTS_STORAGE_ROOT?.trim() || undefined,
    }),
  }),
]
