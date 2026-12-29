export {
  ENTERPRISE_MODULES_ENV,
  isEnterpriseStorageEnabled,
  assertEnterpriseStorageEnabled,
  parseAllowedCredentialPrefixes,
  assertCredentialsEnvPrefixAllowed,
  type AssertCredentialsEnvPrefixOptions,
} from './enterprise-gate'

export {
  trimSlashes,
  trimTrailingSlashes,
  normalizeObjectPathPrefix,
  sanitizeObjectFileName,
  buildStorageObjectKey,
  assertStorageKeyScoped,
  isStorageKeyScoped,
  assertStorageListPrefixScoped,
  filterScopedObjects,
  type StorageObjectScope,
  type ScopedStorageObjectRecord,
  type BuildStorageObjectKeyInput,
  type AssertStorageKeyScopedOptions,
  type AssertStorageListPrefixScopedOptions,
} from './key-scope'

export {
  ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV,
  isAllowInternalStorageEndpointsEnabled,
  assertStaticallySafeStorageEndpoint,
  assertSafeStorageEndpoint,
  safeStorageFetch,
  type AssertStaticStorageEndpointOptions,
  type AssertSafeStorageEndpointOptions,
  type SafeStorageFetchOptions,
  type HostLookup,
  type PinnedFetch,
  type ResolveSafeOutboundUrlResult,
} from './endpoint-safety'

export { assertSafeCustodyFile } from './custody'

export {
  toLocalPathFromStream,
  type ToLocalPathFromStreamOptions,
  type LocalTempFileResult,
} from './temp-file'

export {
  DEFAULT_SIGV4_MULTIPART_PART_SIZE_BYTES,
  DEFAULT_SIGV4_TIMEOUT_MS,
  DEFAULT_SIGV4_PRESIGN_EXPIRES_SECONDS,
  MAX_SIGV4_PRESIGN_EXPIRES_SECONDS,
  encodeRfc3986,
  buildSigV4Url,
  signSigV4Headers,
  signSigV4PresignedUrl,
  SigV4StorageClient,
  type SigV4StorageClientConfig,
  type SigV4PutObjectInput,
  type SigV4PutStreamInput,
  type SigV4ListObjectsInput,
  type SigV4ListObjectsResult,
  type SigV4MultipartUploadEntry,
  type SigV4ListMultipartUploadsResult,
  type SigV4PresignInput,
} from './sigv4-client'
