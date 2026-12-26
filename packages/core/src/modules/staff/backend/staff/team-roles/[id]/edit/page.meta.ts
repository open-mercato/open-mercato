export const metadata = {
  requireAuth: true,
  requireFeatures: ['staff.manage_team'],
  pageTitle: 'Edit team role',
  pageTitleKey: 'staff.teamRoles.form.editTitle',
  pageGroup: 'Employees',
  pageGroupKey: 'staff.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Team roles', labelKey: 'staff.teamRoles.page.title', href: '/backend/staff/team-roles' },
    { label: 'Edit team role', labelKey: 'staff.teamRoles.form.editTitle' },
  ],
}
