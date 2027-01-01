export const metadata = {
  requireAuth: true,
  requireFeatures: ['staff.manage_team'],
  pageTitle: 'Edit team member',
  pageTitleKey: 'staff.teamMembers.form.editTitle',
  pageGroup: 'Employees',
  pageGroupKey: 'staff.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Team members', labelKey: 'staff.teamMembers.page.title', href: '/backend/staff/team-members' },
    { label: 'Edit team member', labelKey: 'staff.teamMembers.form.editTitle' },
  ],
}
