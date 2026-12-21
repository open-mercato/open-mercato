import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'security.profile.sections': [{ widgetId: 'security.injection.profile-recent-sign-ins', priority: 500 }],
  'portal:dashboard:before': [
    {
      widgetId: 'security.injection.portal-mfa-grace-notice',
      priority: 100,
    },
  ],
  'customer_accounts.portal-user.detail:sections': [
    {
      widgetId: 'security.injection.portal-user-mfa-section',
      priority: 100,
    },
  ],
  'menu:topbar:profile-dropdown': [
    {
      widgetId: 'security.injection.profile-dropdown-security-item',
      priority: 500,
    },
  ],
}

export default injectionTable
