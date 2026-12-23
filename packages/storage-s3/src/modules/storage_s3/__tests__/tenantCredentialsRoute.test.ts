/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ tenantId: 'tenant-1', orgId: 'org-1', sub: 'user-1' })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async () => 'org-1',
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))
jest.mock('@open-mercato/core/modules/integrations/events', () => ({ emitIntegrationsEvent: jest.fn() }))

import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { ENCRYPTION_UNAVAILABLE_CODE } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { registerIntegration, clearRegisteredIntegrations } from '@open-mercato/shared/modules/integrations/types'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { MASKED_SECRET_VALUE } from '@open-mercato/core/modules/integrations/lib/credentials-masking'
import { CredentialsEncryptionUnavailableError } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { PUT } from '@open-mercato/core/modules/integrations/api/[id]/credentials/route'
import { asValue, createContainer } from 'awilix'
import { register } from '../di'
import { integration } from '../integration'

const credentials = {
  bucket: 'tenant-bucket',
  region: 'eu-central-1',
  authMode: 'access_keys',
  accessKeyId: 'tenant-key',
  secretAccessKey: 'tenant-secret',
}
const save = jest.fn()
const resolveCredentials = jest.fn()

async function putCredentials(values: Record<string, unknown>, unchangedSecretFields?: string[], id = 'storage_s3') {
  return PUT(new Request(`http://localhost/api/integrations/${id}/credentials`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ credentials: values, unchangedSecretFields }),
  }), { params: { id } })
}

beforeEach(() => {
  jest.clearAllMocks()
  clearRegisteredIntegrations()
  registerIntegration(integration)
  registerMutationGuards([])
  resolveCredentials.mockResolvedValue(null)
  const container = createContainer()
  register(container)
  container.register({
    integrationCredentialsService: asValue({
      getSchema: () => integration.credentials,
      resolve: resolveCredentials,
      resolveUpdatedAt: async () => null,
      save,
    }),
    rbacService: asValue({ getGrantedFeatures: async () => ['integrations.credentials.manage'] }),
  })
  jest.mocked(createRequestContainer).mockResolvedValue(container)
})

afterEach(() => {
  registerMutationGuards([])
  clearRegisteredIntegrations()
})

it.each([
  {},
  { ...credentials, authMode: 'ambient' },
  { ...credentials, authMode: 'iam_role' },
  { ...credentials, accessKeyId: '' },
  { ...credentials, accessKeyId: '   ' },
  { ...credentials, secretAccessKey: '' },
  { ...credentials, secretAccessKey: '   ' },
  { bucket: 'tenant-bucket', region: 'eu-central-1', accessKeyId: 'tenant-key' },
  { bucket: 'tenant-bucket', region: 'eu-central-1', secretAccessKey: 'tenant-secret' },
  { ...credentials, credentialsEnvPrefix: 'AWS' },
  { ...credentials, pathPrefix: 'foreign/' },
  { ...credentials, tenantId: 'other-tenant' },
  { ...credentials, organizationId: 'other-org' },
  { ...credentials, credentialSource: 'operator' },
  { ...credentials, sessionToken: '   ' },
  { ...credentials, unexpected: 'injected' },
])('rejects unsafe credentials before persistence: %j', async (values) => {
  const response = await putCredentials(values)
  expect(response.status).toBe(422)
  expect(save).not.toHaveBeenCalled()
})

it('normalizes blank optional endpoint and sessionToken fields so clearing them does not fail save or runtime validation', async () => {
  const response = await putCredentials({ ...credentials, endpoint: '   ', sessionToken: '' })
  expect(response.status).toBe(200)
  expect(save).toHaveBeenCalledWith('storage_s3', credentials, { tenantId: 'tenant-1', organizationId: 'org-1' })
})

it('persists explicit tenant credentials within the authenticated scope', async () => {
  const response = await putCredentials(credentials)
  expect(response.status).toBe(200)
  expect(save).toHaveBeenCalledWith('storage_s3', credentials, { tenantId: 'tenant-1', organizationId: 'org-1' })
})

it.each(['mask', 'omitted'])('preserves a configured secret through the %s update protocol', async (protocol) => {
  resolveCredentials.mockResolvedValue(credentials)
  const { secretAccessKey: _unusedSecret, ...nonSecretValues } = credentials
  void _unusedSecret
  const response = protocol === 'mask'
    ? await putCredentials({ ...nonSecretValues, secretAccessKey: MASKED_SECRET_VALUE })
    : await putCredentials(nonSecretValues, ['secretAccessKey'])
  expect(response.status).toBe(200)
  expect(save).toHaveBeenCalledWith('storage_s3', credentials, { tenantId: 'tenant-1', organizationId: 'org-1' })
  expect(resolveCredentials).toHaveBeenCalledWith('storage_s3', { tenantId: 'tenant-1', organizationId: 'org-1' })
})

it('rejects a masked secret that has no stored value', async () => {
  const response = await putCredentials({ ...credentials, secretAccessKey: MASKED_SECRET_VALUE })
  expect(response.status).toBe(422)
  expect(save).not.toHaveBeenCalled()
})

it('requires re-entry of a preserved secret after changing endpoint with fieldErrors', async () => {
  resolveCredentials.mockResolvedValue({ ...credentials, endpoint: 'https://old.example.com' })
  const response = await putCredentials({
    ...credentials,
    endpoint: 'https://new.example.com',
    secretAccessKey: MASKED_SECRET_VALUE,
  })
  expect(response.status).toBe(422)
  await expect(response.json()).resolves.toMatchObject({
    error: 'integrations.credentials.errors.destinationChanged',
    details: {
      fieldErrors: {
        secretAccessKey: 'integrations.credentials.errors.destinationChanged',
      },
    },
  })
  expect(save).not.toHaveBeenCalled()
})

it('treats sealed-while-disabled stored credentials as empty when a masked secret is submitted', async () => {
  resolveCredentials.mockRejectedValue(new CredentialsEncryptionUnavailableError('tenant-1', 'sealed-while-disabled'))
  const response = await putCredentials({ ...credentials, secretAccessKey: MASKED_SECRET_VALUE })
  expect(response.status).toBe(422)
  expect(save).not.toHaveBeenCalled()
})

it('returns 409 CREDENTIALS_UNDECRYPTABLE when resolving existing credentials for masked preservation fails as undecryptable', async () => {
  resolveCredentials.mockRejectedValue(new CredentialsEncryptionUnavailableError('tenant-1', 'undecryptable'))
  const response = await putCredentials({ ...credentials, secretAccessKey: MASKED_SECRET_VALUE })
  expect(response.status).toBe(409)
  await expect(response.json()).resolves.toMatchObject({ code: 'CREDENTIALS_UNDECRYPTABLE' })
  expect(save).not.toHaveBeenCalled()
})

it('returns 503 ENCRYPTION_UNAVAILABLE when resolving existing credentials for masked preservation hits a key outage', async () => {
  resolveCredentials.mockRejectedValue(new CredentialsEncryptionUnavailableError('tenant-1', 'no-dek'))
  const response = await putCredentials({ ...credentials, secretAccessKey: MASKED_SECRET_VALUE })
  expect(response.status).toBe(503)
  await expect(response.json()).resolves.toMatchObject({ code: ENCRYPTION_UNAVAILABLE_CODE })
  expect(save).not.toHaveBeenCalled()
})

it('leaves other integration credential contracts alone', async () => {
  registerIntegration({ id: 'unrelated', title: 'Unrelated' })
  const response = await putCredentials({ arbitrary: 'provider-owned' }, undefined, 'unrelated')
  expect(response.status).toBe(200)
  expect(save).toHaveBeenCalledWith('unrelated', { arbitrary: 'provider-owned' }, { tenantId: 'tenant-1', organizationId: 'org-1' })
})

it('retains the masked protocol through generic guards and resolves stored secrets once for validation', async () => {
  const validate = jest.fn(async () => ({ ok: true }))
  registerMutationGuards([{
    moduleId: 'test',
    guards: [{ id: 'test.credentials', targetEntity: 'integrations.integration', operations: ['update'], validate }],
  }])
  resolveCredentials.mockResolvedValue(credentials)
  const response = await putCredentials({ ...credentials, secretAccessKey: MASKED_SECRET_VALUE })
  expect(response.status).toBe(200)
  expect(validate).toHaveBeenCalledWith(expect.objectContaining({
    mutationPayload: { credentials: { ...credentials, secretAccessKey: MASKED_SECRET_VALUE } },
  }))
  expect(resolveCredentials).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith('storage_s3', credentials, { tenantId: 'tenant-1', organizationId: 'org-1' })
})
