/** @jest-environment node */

const mockSend = jest.fn()
const mockDestroy = jest.fn()

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ send: mockSend, destroy: mockDestroy })),
  HeadBucketCommand: jest.fn().mockImplementation((params) => ({ _type: 'HeadBucket', ...params })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))

import { S3Client } from '@aws-sdk/client-s3'
import { s3HealthCheck } from '../lib/health'

const BASE_CREDENTIALS = {
  bucket: 'test-bucket',
  region: 'eu-central-1',
  authMode: 'access_keys',
  accessKeyId: 'AKID',
  secretAccessKey: 'SECRET',
}

beforeEach(() => {
  mockSend.mockReset()
  mockDestroy.mockReset()
  ;(S3Client as jest.Mock).mockClear()
})

describe('s3HealthCheck', () => {
  it.each([
    {},
    { authMode: 'ambient' },
    { authMode: 'iam_role' },
    { authMode: 'access_keys', accessKeyId: '', secretAccessKey: '' },
    { accessKeyId: '   ', secretAccessKey: 'tenant-secret' },
    { accessKeyId: 'tenant-key', secretAccessKey: '   ' },
    { credentialsEnvPrefix: 'AWS' },
    { ...BASE_CREDENTIALS, credentialsEnvPrefix: 'AWS' },
    { ...BASE_CREDENTIALS, authMode: 'ambient' },
    { ...BASE_CREDENTIALS, authMode: 'iam_role' },
    { ...BASE_CREDENTIALS, pathPrefix: 'injected/' },
    { ...BASE_CREDENTIALS, credentialSource: 'operator' },
  ])('does not probe AWS with unsafe tenant credentials: %j', async (credentials) => {
    const result = await s3HealthCheck.check({ bucket: 'test-bucket', region: 'eu-central-1', ...credentials })
    expect(result.status).toBe('unhealthy')
    expect(S3Client).not.toHaveBeenCalled()
    expect(mockSend).not.toHaveBeenCalled()
  })

  it('rejects completely empty credentials without probing AWS', async () => {
    const result = await s3HealthCheck.check({})
    expect(result.status).toBe('unhealthy')
    expect(S3Client).not.toHaveBeenCalled()
    expect(mockSend).not.toHaveBeenCalled()
  })

  it('uses only explicit keys and the optional session token for a healthy probe', async () => {
    mockSend.mockResolvedValueOnce({})
    const result = await s3HealthCheck.check({ ...BASE_CREDENTIALS, sessionToken: 'tenant-token' })
    expect(result.status).toBe('healthy')
    expect(S3Client).toHaveBeenCalledWith(expect.objectContaining({
      credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'tenant-token' },
    }))
    expect(mockSend).toHaveBeenCalledTimes(1)
    expect(mockDestroy).toHaveBeenCalledTimes(1)
  })

  it('destroys S3Client and returns a bounded diagnostic when the provider probe fails', async () => {
    mockSend.mockRejectedValueOnce(new Error('Request failed X-Amz-Signature=supersecret123 SecretAccessKey=mysecret'))
    const result = await s3HealthCheck.check(BASE_CREDENTIALS)
    expect(result.status).toBe('unhealthy')
    expect(result.message).not.toContain('supersecret123')
    expect(result.message).not.toContain('mysecret')
    expect(result.message).toBe('storage_s3.errors.healthProbeFailed')
    expect(result.details).toEqual({ bucket: 'test-bucket', region: 'eu-central-1' })
    expect(mockDestroy).toHaveBeenCalledTimes(1)
  })

  it('rejects link-local custom endpoints before probing the bucket', async () => {
    const result = await s3HealthCheck.check({
      ...BASE_CREDENTIALS,
      endpoint: 'http://169.254.169.254/latest/meta-data/',
    })

    expect(result.status).toBe('unhealthy')
    expect(result.message).toBe('storage_s3.errors.healthProbeFailed')
    expect(S3Client).not.toHaveBeenCalled()
    expect(mockSend).not.toHaveBeenCalled()
  })
})
