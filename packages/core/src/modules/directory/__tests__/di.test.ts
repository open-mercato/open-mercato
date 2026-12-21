import { createContainer } from 'awilix'
import { register } from '../di'
import { isCurrentOrganizationBrandingLogo } from '../lib/branding-logo-access'

jest.mock('@open-mercato/core/modules/attachments', () => {
  throw new Error('[internal] Attachments are unavailable in the empty preset')
})

it('registers the organization logo checker without loading attachments', () => {
  const container = createContainer()
  register(container)
  expect(container.resolve('attachmentOrganizationBrandingLogoChecker')).toBe(isCurrentOrganizationBrandingLogo)
})
