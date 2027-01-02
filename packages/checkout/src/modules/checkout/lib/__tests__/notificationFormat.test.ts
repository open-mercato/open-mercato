import { formatCheckoutNotificationAmount, resolveCheckoutPayerDisplayName } from '../notificationFormat'

describe('checkout notification formatting helpers', () => {
  describe('resolveCheckoutPayerDisplayName', () => {
    it('combines firstName and lastName with trimmed single spaces', () => {
      expect(resolveCheckoutPayerDisplayName({
        firstName: '  Anna\r\n ',
        lastName: ' Test ',
        email: 'anna@example.test',
        customerData: null,
      })).toBe('Anna Test')
    })

    it('falls back to customerData fields and email when top-level name columns are empty', () => {
      expect(resolveCheckoutPayerDisplayName({
        firstName: null,
        lastName: null,
        email: null,
        customerData: { firstName: 'Jan', lastName: 'Kowalski' },
      })).toBe('Jan Kowalski')

      expect(resolveCheckoutPayerDisplayName({
        firstName: null,
        lastName: null,
        email: null,
        customerData: { fullName: 'Acme Corp' },
      })).toBe('Acme Corp')

      expect(resolveCheckoutPayerDisplayName({
        firstName: null,
        lastName: null,
        email: 'payer@example.test',
        customerData: {},
      })).toBe('payer@example.test')
    })

    it('returns null when no payer identity is available', () => {
      expect(resolveCheckoutPayerDisplayName(null)).toBeNull()
      expect(resolveCheckoutPayerDisplayName({
        firstName: '   ',
        lastName: null,
        email: '',
        customerData: {},
      })).toBeNull()
    })
  })

  describe('formatCheckoutNotificationAmount', () => {
    const emptyContainer = {
      resolve: () => {
        throw new Error('not registered')
      },
    }

    it('pads trailing zeros to currency decimal places', async () => {
      await expect(formatCheckoutNotificationAmount(emptyContainer, {
        amount: 15.5,
        currency: 'USD',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).resolves.toBe('15.50')

      await expect(formatCheckoutNotificationAmount(emptyContainer, {
        amount: 15,
        currency: 'EUR',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).resolves.toBe('15.00')

      await expect(formatCheckoutNotificationAmount(emptyContainer, {
        amount: 1500,
        currency: 'JPY',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).resolves.toBe('1500')

      await expect(formatCheckoutNotificationAmount(emptyContainer, {
        amount: 15.5,
        currency: 'KWD',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).resolves.toBe('15.500')
    })

    it('returns empty string when amount is missing or invalid', async () => {
      await expect(formatCheckoutNotificationAmount(emptyContainer, {
        amount: null,
        amountExact: null,
        currency: 'USD',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })).resolves.toBe('')
    })
  })
})
