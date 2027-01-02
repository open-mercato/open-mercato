import { integration as s3Integration } from '@open-mercato/storage-s3/modules/storage_s3/integration'
import { tenantS3CredentialsSchema } from '@open-mercato/storage-s3/modules/storage_s3/data/validators'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import { integrationCredentialsValidatorKey } from '../../lib/credentials-field-validation'
import { MASKED_SECRET_VALUE } from '../../lib/credentials-masking'
import { emitIntegrationsEvent } from '../../events'
import { runIntegrationMutationGuards, runIntegrationMutationGuardAfterSuccess } from '../guards'
import { PUT } from '../[id]/credentials/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async () => '22222222-2222-4222-8222-222222222222',
}))
jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/integrations/types'), getIntegration: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => `translated:${key}`,
    translate: (key: string) => `translated:${key}`,
  }),
}))
jest.mock('../../events', () => ({ emitIntegrationsEvent: jest.fn() }))
jest.mock('../guards', () => ({
  resolveUserFeatures: () => ['integrations.credentials.manage'],
  runIntegrationMutationGuards: jest.fn(), runIntegrationMutationGuardAfterSuccess: jest.fn(),
}))

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const existing = {
  accessKeyId: 'fixture-access-key',
  secretAccessKey: 'fixture-stored-secret',
  sessionToken: 'fixture-stored-session',
  region: 'eu-central-1',
  bucket: 'fixture-bucket',
  endpoint: 'https://s3.trusted.example',
  forcePathStyle: false,
}
const secretFields = ['secretAccessKey', 'sessionToken']
const save = jest.fn()
const formats = ['sentinel', 'list'] as const
const cases = ['bucket', 'region', 'endpoint'].flatMap((field) => (
  formats.map((format) => ({ field, format }))
))
const destinationMessage = 'translated:integrations.credentials.errors.destinationChanged'

function preservedCredentials(format: typeof formats[number]): Record<string, unknown> {
  const credentials: Record<string, unknown> = { ...existing }
  for (const secret of secretFields) {
    if (format === 'sentinel') credentials[secret] = MASKED_SECRET_VALUE
    else delete credentials[secret]
  }
  return credentials
}

function putCredentials(credentials: Record<string, unknown>, unchangedSecretFields?: string[]) {
  return PUT(new Request('http://localhost/api/integrations/storage_s3/credentials', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ credentials, unchangedSecretFields }),
  }), { params: { id: 'storage_s3' } })
}

describe('S3 credential route destination binding with the registered schema (#13940)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    save.mockResolvedValue(undefined)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      tenantId: scope.tenantId, orgId: scope.organizationId,
      sub: '33333333-3333-4333-8333-333333333333',
    })
    jest.mocked(getIntegration).mockReturnValue(s3Integration)
    jest.mocked(runIntegrationMutationGuards).mockResolvedValue({ ok: true })
    const validatorKey = integrationCredentialsValidatorKey('storage_s3')
    jest.mocked(createRequestContainer).mockResolvedValue({
      hasRegistration: (key: string) => key === validatorKey,
      resolve: (key: string) => {
        if (key === 'integrationCredentialsService') return {
          getSchema: () => s3Integration.credentials,
          resolve: async () => existing,
          resolveUpdatedAt: async () => null,
          save,
        }
        if (key === validatorKey) return (credentials: Record<string, unknown>) => {
          const parsed = tenantS3CredentialsSchema.safeParse(credentials)
          return parsed.success
            ? { credentials: parsed.data }
            : { errorKey: 'storage_s3.errors.explicitCredentialsRequired' }
        }
        throw new Error(`[internal] unexpected resolve(${key})`)
      },
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  })

  it.each(cases)('denies $field retargeting with $format before persistence', async ({ field, format }) => {
    const replacement = field === 'endpoint' ? 'https://other.example' : 'different-destination'
    const credentials = { ...preservedCredentials(format), [field]: replacement }
    const response = await putCredentials(credentials, format === 'list' ? secretFields : undefined)

    expect(response.status).toBe(422)
    expect(save).not.toHaveBeenCalled()
    expect(emitIntegrationsEvent).not.toHaveBeenCalled()
    expect(runIntegrationMutationGuardAfterSuccess).not.toHaveBeenCalled()
    const body = await response.text()
    expect(body).not.toContain(existing.secretAccessKey)
    expect(body).not.toContain(existing.sessionToken)
    expect(JSON.parse(body)).toEqual({
      error: destinationMessage,
      details: { fieldErrors: { secretAccessKey: destinationMessage, sessionToken: destinationMessage } },
    })
  })

  it.each(formats)('keeps stored secrets on same-destination edits with %s', async (format) => {
    const credentials = { ...preservedCredentials(format), forcePathStyle: true }
    const response = await putCredentials(credentials, format === 'list' ? secretFields : undefined)

    expect(response.status).toBe(200)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('storage_s3', { ...existing, forcePathStyle: true }, scope)
  })

  it('accepts a new destination when both stored secrets are explicitly replaced', async () => {
    const credentials = {
      ...existing, bucket: 'different-bucket', region: 'us-east-1',
      secretAccessKey: 'fixture-replacement-secret', sessionToken: 'fixture-replacement-session',
    }
    const response = await putCredentials(credentials)

    expect(response.status).toBe(200)
    expect(save).toHaveBeenCalledWith('storage_s3', credentials, scope)
  })
})
