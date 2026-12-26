export const metadata = {
  requireAuth: true,
  requireAnyFeatures: [
    'staff.leave_requests.send',
    'staff.my_availability.view',
    'staff.my_availability.manage',
    'staff.my_availability.unavailability',
    'staff.my_leave_requests.view',
    'staff.my_leave_requests.send',
  ],
  pageTitle: 'Create profile',
  pageTitleKey: 'staff.teamMembers.self.createTitle',
  pageGroup: 'Employees',
  pageGroupKey: 'staff.nav.group',
  navHidden: true,
  breadcrumb: [{ label: 'Create profile', labelKey: 'staff.teamMembers.self.createTitle' }],
}
