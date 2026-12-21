/** @jest-environment node */

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { reportError } from '@open-mercato/telemetry'
import { loadCustomerProfileIds } from '../../ai-tools/_citations'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/telemetry', () => ({ reportError: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  resolveAiToolScope: jest.fn(async () => ({ denyAll: false, where: { tenantId: 'tenant-1' }, tenantId: 'tenant-1', organizationId: 'org-1' })),
  isInAiToolScope: jest.fn(() => true),
}))

const CUSTOMER_ID = 'c1111111-1111-4111-8111-111111111111'

function citationContext() {
  return {
    citationCandidates: [],
    container: { resolve: () => ({}) },
  } as unknown as Parameters<typeof loadCustomerProfileIds>[0]
}

describe('customer AI citations during a key outage (D37)', () => {
  beforeEach(() => {
    jest.mocked(findWithDecryption).mockReset()
    jest.mocked(reportError).mockReset()
  })

  it('rethrows EncryptionUnavailableError instead of returning an empty profile map', async () => {
    const unavailable = new EncryptionUnavailableError()
    jest.mocked(findWithDecryption).mockRejectedValue(unavailable)

    await expect(loadCustomerProfileIds(citationContext(), 'person', [CUSTOMER_ID])).rejects.toBe(unavailable)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('still reports another error and returns an empty map', async () => {
    jest.mocked(findWithDecryption).mockRejectedValue(new Error('db down'))

    await expect(loadCustomerProfileIds(citationContext(), 'company', [CUSTOMER_ID])).resolves.toEqual(new Map())
    expect(reportError).toHaveBeenCalledTimes(1)
  })
})
