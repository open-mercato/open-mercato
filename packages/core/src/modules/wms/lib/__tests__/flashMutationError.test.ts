import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { flashMutationError } from '../flashMutationError'

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

describe('flashMutationError', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('names the missing WMS permission when ForbiddenError carries requiredFeatures', () => {
    const error = new ForbiddenError('Forbidden', {
      requiredFeatures: ['wms.manage_locations'],
    })

    flashMutationError(error, 'Failed to save location.', (key, fallback) => fallback ?? key)

    expect(flash).toHaveBeenCalledWith(
      "You don't have permission to manage warehouse locations.",
      'error',
    )
  })

  it('names the missing permission when raiseCrudError-shaped errors include requiredFeatures', () => {
    const error = Object.assign(new Error('Forbidden'), {
      status: 403,
      requiredFeatures: ['wms.manage_warehouses'],
    })

    flashMutationError(error, 'Failed to save warehouse.', (key, fallback) => fallback ?? key)

    expect(flash).toHaveBeenCalledWith(
      "You don't have permission to manage warehouses.",
      'error',
    )
  })

<<<<<<< HEAD
=======
  it.each([
    ['lot_required', 'wms.backend.inventory.receive.errors.lotRequired'],
    ['serial_required', 'wms.backend.inventory.receive.errors.serialRequired'],
  ])('maps the %s tracking code to its translated message', (code, key) => {
    const error = Object.assign(new Error(code), { status: 422 })
    const translate = jest.fn((translationKey: string) => `translated:${translationKey}`)

    flashMutationError(error, 'Failed to receive ASN line.', translate)

    expect(translate).toHaveBeenCalledWith(key, expect.any(String))
    expect(flash).toHaveBeenCalledWith(`translated:${key}`, 'error')
  })

  it('maps the inactive_location code to its translated message', () => {
    const error = Object.assign(new Error('inactive_location'), { status: 422 })
    const translate = jest.fn((translationKey: string) => `translated:${translationKey}`)

    flashMutationError(error, 'Failed to move inventory.', translate)

    expect(translate).toHaveBeenCalledWith('wms.errors.codes.inactiveLocation', expect.any(String))
    expect(flash).toHaveBeenCalledWith('translated:wms.errors.codes.inactiveLocation', 'error')
  })

  it('keeps an unmapped server message as-is', () => {
    flashMutationError(new Error('Quantity exceeds the open ASN line.'), 'Failed to receive ASN line.')

    expect(flash).toHaveBeenCalledWith('Quantity exceeds the open ASN line.', 'error')
  })

>>>>>>> fadaef00a2 (fix(wms): harden organization/permission scoping, location integrity guards, and stock KPI accuracy (#12771))
  it('falls back to the dialog message for a bare Forbidden toast', () => {
    flashMutationError(new ForbiddenError('Forbidden'), 'Failed to save location.')

    expect(flash).toHaveBeenCalledWith('Failed to save location.', 'error')
  })
})
