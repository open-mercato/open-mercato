/** @jest-environment node */

import { requireVendorIfPresent } from '../asnVendor'
import { WMS_VENDOR_LOOKUP } from '../integrationLabels'

const VENDOR = '33333333-3333-4333-8333-333333333333'
const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

describe('the WMS vendor boundary', () => {
  it('skips validation when no vendor was submitted', async () => {
    const resolve = jest.fn()
    await expect(requireVendorIfPresent({ resolve }, null, scope)).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('accepts the vendor reference when no lookup is installed', async () => {
    const resolve = jest.fn(() => { throw new Error('[internal] No integration') })
    await expect(requireVendorIfPresent({ resolve }, VENDOR, scope)).resolves.toBeUndefined()
    expect(resolve).toHaveBeenCalledWith(WMS_VENDOR_LOOKUP)
  })

  it('passes the original scope to the installed adapter', async () => {
    const assertVendor = jest.fn(async () => undefined)
    const resolve = jest.fn().mockReturnValue({ assertVendor })
    await requireVendorIfPresent({ resolve }, VENDOR, scope)
    expect(assertVendor).toHaveBeenCalledWith(VENDOR, scope, { resolve })
  })
})
