/** @jest-environment node */
import { decryptWithAesGcm, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '@open-mercato/shared/lib/encryption/integrationCredentialsEnvelope'
import { rotateIntegrationCredentialEnvelope } from '../rotate-integration-credentials'

const previous = Buffer.alloc(32, 1).toString('base64')
const current = Buffer.alloc(32, 2).toString('base64')
const unrelated = Buffer.alloc(32, 3).toString('base64')
const fixture = '{"synthetic":9007199254740993}'

function sealCredentials(innerKey: string, outerKey: string): string {
  const credentials = encryptWithAesGcm(fixture, innerKey).value
  const wrapper = JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: credentials })
  return encryptWithAesGcm(wrapper, outerKey).value
}

test('rotates a previous-key inner blob under a current-key outer layer without rounding values', async () => {
  const input = sealCredentials(previous, current)
  await expect(rotateIntegrationCredentialEnvelope(input, current, previous)).resolves.toEqual({ kind: 'preview' })
  const getTarget = jest.fn(async () => current)
  const result = await rotateIntegrationCredentialEnvelope(input, current, previous, getTarget)
  expect(result.kind).toBe('rotated')
  if (result.kind !== 'rotated') return
  const rotated = JSON.parse(decryptWithAesGcm(result.ciphertext, current)!)
  expect(decryptWithAesGcm(rotated[ENCRYPTED_CREDENTIALS_BLOB_KEY], current)).toBe(fixture)
  expect(decryptWithAesGcm(rotated[ENCRYPTED_CREDENTIALS_BLOB_KEY], previous)).toBeNull()
  await expect(rotateIntegrationCredentialEnvelope(result.ciphertext, current, previous, getTarget)).resolves.toEqual({ kind: 'unchanged' })
  expect(getTarget).toHaveBeenCalledTimes(1)
})

test('leaves credential blobs untouched when the declared keys cannot open them', async () => {
  const getTarget = jest.fn(async () => current)
  await expect(rotateIntegrationCredentialEnvelope(sealCredentials(unrelated, previous), current, previous, getTarget))
    .resolves.toEqual({ kind: 'unreadable' })
  expect(getTarget).not.toHaveBeenCalled()
})
