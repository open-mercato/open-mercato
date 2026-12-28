import {
  groupsForProfile,
  profileUsesComponentOverrides,
  resolveClientBootstrapProfile,
} from '../ClientBootstrap'

describe('client bootstrap route profiles', () => {
  it.each([
    ['/login', 'login'],
    ['/start', 'public'],
    ['/example', 'public'],
    ['/backend', 'backend-dashboard'],
    ['/backend/dashboard/legacy', 'backend-dashboard'],
    ['/backend/customers', 'backend'],
    ['/backend/messages/compose', 'backend-messages'],
    ['/backend/checkout/templates/template-1/preview', 'backend-checkout'],
    ['/acme/portal', 'portal'],
    ['/acme/portal/dashboard', 'portal'],
    ['/pay/invoice-123', 'checkout'],
    ['/messages/view/token-123', 'message'],
  ])('maps %s to %s', (pathname, profile) => {
    expect(resolveClientBootstrapProfile(pathname)).toBe(profile)
  })

  it('normalizes query strings and trailing slashes', () => {
    expect(resolveClientBootstrapProfile('/backend/messages/?folder=sent')).toBe('backend-messages')
    expect(resolveClientBootstrapProfile('/acme/portal/?next=dashboard')).toBe('portal')
  })

  it('registers widgets on a cold legacy dashboard visit without loading them for unrelated routes', () => {
    expect(groupsForProfile(resolveClientBootstrapProfile('/backend/dashboard/legacy/?reload=1'))).toContain('dashboard')
    expect(groupsForProfile(resolveClientBootstrapProfile('/backend/customers'))).not.toContain('dashboard')
  })

  it('limits component overrides to extensible application surfaces', () => {
    expect(profileUsesComponentOverrides('public')).toBe(false)
    expect(profileUsesComponentOverrides('login')).toBe(true)
    expect(profileUsesComponentOverrides('message')).toBe(false)
    expect(profileUsesComponentOverrides('backend')).toBe(true)
    expect(profileUsesComponentOverrides('portal')).toBe(true)
    expect(profileUsesComponentOverrides('checkout')).toBe(true)
  })

  it('loads the injection registry on the login page so auth.login:form widgets render', () => {
    expect(groupsForProfile('login')).toEqual(['translations', 'injection'])
  })

  it.each(['backend', 'backend-dashboard', 'backend-messages', 'backend-checkout'] as const)(
    'loads message client registrations for the %s profile',
    (profile) => {
      expect(groupsForProfile(profile)).toContain('messages')
    },
  )
})
