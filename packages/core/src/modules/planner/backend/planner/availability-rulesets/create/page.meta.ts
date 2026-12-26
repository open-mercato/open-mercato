export const metadata = {
  requireAuth: true,
  requireFeatures: ['planner.manage_availability'],
  pageTitle: 'Create schedule',
  pageTitleKey: 'planner.availabilityRuleSets.form.createTitle',
  pageGroup: 'Module Configs',
  pageGroupKey: 'settings.sections.moduleConfigs',
  pageContext: 'settings' as const,
  navHidden: true,
  breadcrumb: [
    { label: 'Availability schedules', labelKey: 'planner.availabilityRuleSets.page.title', href: '/backend/planner/availability-rulesets' },
    { label: 'Create schedule', labelKey: 'planner.availabilityRuleSets.form.createTitle' },
  ],
}
