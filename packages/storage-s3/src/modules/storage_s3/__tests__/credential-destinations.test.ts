import {
  MASKED_SECRET_VALUE,
  MaskedSecretDestinationChangedError,
  mergeMaskedSecretCredentials,
} from '@open-mercato/core/modules/integrations/lib/credentials-masking'
import { integration as s3Integration } from '../integration'

const existing = {
  accessKeyId: 'AKIAOPERATOR',
  secretAccessKey: 'stored-operator-secret',
  region: 'eu-central-1',
  bucket: 'tenant-bucket',
  endpoint: 'https://s3.trusted.example',
  forcePathStyle: false,
}

describe('real S3 integration credential destinations (issue #13940)', () => {
  it.each([
    ['bucket', 'other-tenant-bucket'],
    ['region', 'us-east-1'],
    ['endpoint', 'https://attacker.example'],
  ])('refuses a changed %s while keeping the masked secret key', (field, value) => {
    const incoming = { ...existing, secretAccessKey: MASKED_SECRET_VALUE, [field]: value }
    expect(() => mergeMaskedSecretCredentials(s3Integration.credentials, incoming, existing))
      .toThrow(MaskedSecretDestinationChangedError)
  })

  it.each(['bucket', 'region'])('refuses a changed %s while keeping a listed omitted secret key', (field) => {
    const incoming: Record<string, unknown> = { ...existing, [field]: 'changed' }
    delete incoming.secretAccessKey
    expect(() => mergeMaskedSecretCredentials(s3Integration.credentials, incoming, existing, ['secretAccessKey']))
      .toThrow(MaskedSecretDestinationChangedError)
  })

  it('preserves the stored secret for edits that keep the destination', () => {
    const incoming = { ...existing, secretAccessKey: MASKED_SECRET_VALUE, forcePathStyle: true }
    expect(mergeMaskedSecretCredentials(s3Integration.credentials, incoming, existing))
      .toEqual({ ...existing, forcePathStyle: true })
  })

  it('allows a new bucket and region when the secret key is re-entered', () => {
    const incoming = { ...existing, bucket: 'new-bucket', region: 'us-east-1', secretAccessKey: 'new-secret' }
    expect(mergeMaskedSecretCredentials(s3Integration.credentials, incoming, existing)).toEqual(incoming)
  })
})
