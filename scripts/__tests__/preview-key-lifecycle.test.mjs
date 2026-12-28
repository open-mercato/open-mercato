import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import test from 'node:test'
import { validatePreviewEnvironment } from '../../docker/preview/preview-preflight.mjs'

function previewEnvironment() {
  return {
    JWT_SECRET: randomBytes(32).toString('hex'),
    OM_INIT_SUPERADMIN_PASSWORD: 'Preview-Super-Unique-94!',
    OM_INIT_ADMIN_PASSWORD: 'Preview-Admin-Unique-94!',
    OM_INIT_EMPLOYEE_PASSWORD: 'Preview-Staff-Unique-94!',
  }
}

test('persistent preview databases reject missing encryption keys', () => {
  const environment = { ...previewEnvironment(), DATABASE_URL: 'postgres://localhost/preview' }
  const result = validatePreviewEnvironment(environment)
  assert.equal(result.ok, false)
  for (const key of ['FORMS_ENCRYPTION_MASTER_KEY', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY']) {
    assert.ok(result.errors.some((error) => error.includes(key)))
    assert.equal(result.exports[key], undefined)
  }
})

test('persistent preview encryption survives a fresh preflight invocation', () => {
  const environment = {
    ...previewEnvironment(),
    DATABASE_URL: 'postgres://localhost/preview',
    FORMS_ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex'),
    TENANT_DATA_ENCRYPTION_FALLBACK_KEY: randomBytes(32).toString('hex'),
  }
  const first = validatePreviewEnvironment(environment)
  const second = validatePreviewEnvironment(environment)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  for (const key of ['FORMS_ENCRYPTION_MASTER_KEY', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY']) {
    const firstEnvironment = { ...environment, ...first.exports }
    const secondEnvironment = { ...environment, ...second.exports }
    const initializationVector = randomBytes(12)
    const plaintext = randomBytes(32)
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(firstEnvironment[key], 'hex'), initializationVector)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(secondEnvironment[key], 'hex'), initializationVector)
    decipher.setAuthTag(cipher.getAuthTag())
    assert.deepEqual(Buffer.concat([decipher.update(ciphertext), decipher.final()]), plaintext)
  }
})

test('disposable preview databases retain per-boot random encryption keys', () => {
  const environment = previewEnvironment()
  const first = validatePreviewEnvironment(environment)
  const second = validatePreviewEnvironment(environment)
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  for (const key of ['FORMS_ENCRYPTION_MASTER_KEY', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY']) {
    assert.match(first.exports[key], /^[0-9a-f]{64}$/)
    assert.notEqual(first.exports[key], second.exports[key])
  }
})
