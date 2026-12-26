/// <reference types="jest" />
import { createConfiguredProtection } from '../index'

const original = process.env
beforeEach(() => {
  process.env = { ...original, OM_ENABLE_ENTERPRISE_MODULES: 'true', TENANT_DATA_ENCRYPTION: 'true' }
  delete process.env.OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE
  delete process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED
})
afterEach(() => { process.env = original })

it('selects tenant writes by default and rejects a disabled entitlement', () => {
  expect(createConfiguredProtection().mode).toBe('write')
  process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
  expect(createConfiguredProtection).toThrow('QUEUE_PROTECTION_UNAVAILABLE')
})

it('requires production commercial rights independently of package availability', () => {
  process.env = { ...process.env, NODE_ENV: 'production' }
  expect(createConfiguredProtection).toThrow('QUEUE_PROTECTION_UNAVAILABLE')
  process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED = 'true'
  expect(createConfiguredProtection().mode).toBe('write')
})

it('refuses contradictory and unknown modes', () => {
  process.env.TENANT_DATA_ENCRYPTION = 'false'
  expect(createConfiguredProtection().mode).toBe('off')
  for (const mode of ['write', 'unknown']) {
    process.env.OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE = mode
    expect(createConfiguredProtection).toThrow('QUEUE_PROTECTION_UNAVAILABLE')
  }
})

it.each(['off', 'compatibility'])('keeps explicit %s mode observable', mode => {
  process.env.OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE = mode
  expect(createConfiguredProtection().mode).toBe(mode)
})
