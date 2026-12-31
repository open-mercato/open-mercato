import { validateS3StorageConfiguration } from '../lib/storage-validation'

const previousInternal = process.env.OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS

afterEach(() => {
  if (previousInternal === undefined) delete process.env.OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS
  else process.env.OM_STORAGE_S3_ALLOW_INTERNAL_ENDPOINTS = previousInternal
  delete process.env.OM_TEST_STORAGE_ACCESS_KEY_ID
  delete process.env.OM_TEST_STORAGE_SECRET_ACCESS_KEY
  delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
  delete process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
  delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
})

it.each([
  { bucket: 'example' },
  { bucket: 'example', authMode: 'ambient' },
  { bucket: 'example', authMode: 'access_keys', accessKeyId: 'test-key', secretAccessKey: 'test-secret' },
  { bucket: 'example', endpoint: 'http://storage.example.com', forcePathStyle: true },
])('accepts supported complete configuration %#', (config) => {
  expect(validateS3StorageConfiguration({ driverKey: 's3', config, stage: 'resolved' })).toBe(true)
})

it.each([
  {},
  { bucket: '' },
  { bucket: 'example', forcePathStyle: 'false' },
  { bucket: 'example', authMode: 'access_keys' },
  { bucket: 'example', accessKeyId: 'test-key' },
  { bucket: 'example', secretAccessKey: 'test-secret' },
  { bucket: 'example', authMode: 'ambient', accessKeyId: 'test-key', secretAccessKey: 'test-secret' },
  { bucket: 'example', sessionToken: 'test-session' },
  { bucket: 'example', credentialsEnvPrefix: 'OM_TEST_STORAGE' },
  { bucket: 'example', endpoint: 'https://user:secret@storage.example.com' },
  { bucket: 'example', tenantId: 'tenant', organizationId: null },
])('rejects malformed or inconsistent final configuration %#', (config) => {
  expect(validateS3StorageConfiguration({ driverKey: 's3', config, stage: 'resolved' })).toBe(false)
})

it('permits incomplete marketplace configuration only before enhancement', () => {
  expect(validateS3StorageConfiguration({ driverKey: 's3', config: {}, stage: 'configured' })).toBe(true)
  expect(validateS3StorageConfiguration({ driverKey: 's3', config: {}, stage: 'resolved' })).toBe(false)
})

it('rejects a config that replaces the operation tenant scope', () => {
  expect(validateS3StorageConfiguration({
    driverKey: 's3', stage: 'resolved',
    config: { bucket: 'example', tenantId: 'other', organizationId: 'organization' },
    scope: { tenantId: 'tenant', organizationId: 'organization' },
  })).toBe(false)
})

it('supports configured environment credentials without copying them', () => {
  process.env.OM_TEST_STORAGE_ACCESS_KEY_ID = 'test-key'
  process.env.OM_TEST_STORAGE_SECRET_ACCESS_KEY = 'test-secret'
  expect(validateS3StorageConfiguration({ driverKey: 's3', stage: 'resolved', config: {
    bucket: 'example', credentialsEnvPrefix: 'OM_TEST_STORAGE',
  } })).toBe(true)
})
<<<<<<< HEAD
=======

it('rejects unallowlisted scoped ambient auth, omitted keys, and credentialsEnvPrefix unless operator-authorized or allowlisted', () => {
  process.env.OM_TEST_STORAGE_ACCESS_KEY_ID = 'test-key'
  process.env.OM_TEST_STORAGE_SECRET_ACCESS_KEY = 'test-secret'
  const scope = { tenantId: 'tenant', organizationId: 'organization' }

  // Rejected without operator credentialSource or explicit allowlists
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: { bucket: 'example', authMode: 'ambient', ...scope },
  })).toBe(false)
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: { bucket: 'example', ...scope },
  })).toBe(false)
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: { bucket: 'example', credentialsEnvPrefix: 'OM_TEST_STORAGE', ...scope },
  })).toBe(false)

  // Accepted with explicit operator provenance
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: { bucket: 'example', ...scope, credentialSource: 'operator' },
  })).toBe(true)

  // Accepted when operator allowlists prefix/ambient + bucket
  process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES = 'OM_TEST_STORAGE'
  process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH = 'true'
  process.env.OM_STORAGE_S3_ALLOWED_BUCKETS = 'example'
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: { bucket: 'example', authMode: 'ambient', ...scope },
  })).toBe(true)
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: { bucket: 'example', credentialsEnvPrefix: 'OM_TEST_STORAGE', ...scope },
  })).toBe(true)

  // Unallowlisted bucket is still rejected
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: { bucket: 'other-bucket', credentialsEnvPrefix: 'OM_TEST_STORAGE', ...scope },
  })).toBe(false)

  // Attacker endpoint override is rejected under operator credentials unless matching operatorDefaultEndpoint
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    config: {
      bucket: 'example',
      endpoint: 'https://attacker.example.com',
      credentialsEnvPrefix: 'OM_TEST_STORAGE',
      ...scope,
    },
  })).toBe(false)

  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    scope,
    operatorDefaultEndpoint: 'https://s3-operator.example.com',
    config: {
      bucket: 'example',
      endpoint: 'https://s3-operator.example.com/',
      credentialsEnvPrefix: 'OM_TEST_STORAGE',
      ...scope,
    },
  })).toBe(true)

  // Whitespace-only direct keys fail validation
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    config: { bucket: 'example', accessKeyId: '   ', secretAccessKey: 'test-secret' },
  })).toBe(false)
})

it.each([
  { bucket: 'example', credentialSource: 'tenant_integration' },
  { bucket: 'example', credentialSource: 'tenant_integration', authMode: 'ambient' },
  { bucket: 'example', credentialSource: 'tenant_integration', credentialsEnvPrefix: 'OM_TEST_STORAGE' },
  { bucket: 'example', credentialSource: 'tenant_integration', accessKeyId: '   ', secretAccessKey: 'test-secret' },
  { bucket: 'example', credentialSource: 'tenant_integration', accessKeyId: 'test-key', secretAccessKey: '   ' },
])('rejects invalid tenant_integration configurations: %j', (config) => {
  process.env.OM_TEST_STORAGE_ACCESS_KEY_ID = 'test-key'
  process.env.OM_TEST_STORAGE_SECRET_ACCESS_KEY = 'test-secret'
  expect(validateS3StorageConfiguration({ driverKey: 's3', stage: 'resolved', config })).toBe(false)
})

it('accepts valid tenant_integration configurations with explicit nonblank keys', () => {
  expect(validateS3StorageConfiguration({
    driverKey: 's3',
    stage: 'resolved',
    config: {
      bucket: 'example',
      credentialSource: 'tenant_integration',
      authMode: 'access_keys',
      accessKeyId: 'tenant-key',
      secretAccessKey: 'tenant-secret',
    },
  })).toBe(true)
})
>>>>>>> c97ee4f9e0 (fix(storage_s3): restrict operator AWS identity and bucket overrides on partitions (#14414))
