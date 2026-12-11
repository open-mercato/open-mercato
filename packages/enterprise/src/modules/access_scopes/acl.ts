export const features = [
  { id: 'access_scopes.grants.view', title: 'View access scope grants', module: 'access_scopes' },
  {
    id: 'access_scopes.grants.manage',
    title: 'Manage access scope grants',
    module: 'access_scopes',
    dependsOn: ['access_scopes.grants.view'],
  },
  { id: 'access_scopes.dimensions.view', title: 'View access scope dimensions', module: 'access_scopes' },
  {
    id: 'access_scopes.dimensions.manage',
    title: 'Manage access scope dimensions',
    module: 'access_scopes',
    dependsOn: ['access_scopes.dimensions.view'],
  },
  { id: 'access_scopes.visibility.view', title: 'View record visibility policies', module: 'access_scopes' },
  {
    id: 'access_scopes.visibility.manage',
    title: 'Manage record visibility policies',
    module: 'access_scopes',
    dependsOn: ['access_scopes.visibility.view'],
  },
  { id: 'access_scopes.fields.view', title: 'View field access policies', module: 'access_scopes' },
  {
    id: 'access_scopes.fields.manage',
    title: 'Manage field access policies',
    module: 'access_scopes',
    dependsOn: ['access_scopes.fields.view'],
  },
  { id: 'access_scopes.hierarchy.view', title: 'View reporting hierarchy', module: 'access_scopes' },
  {
    id: 'access_scopes.hierarchy.manage',
    title: 'Manage reporting hierarchy',
    module: 'access_scopes',
    dependsOn: ['access_scopes.hierarchy.view'],
  },
  { id: 'access_scopes.record_assignments.manage', title: 'Manage record assignments', module: 'access_scopes' },
  {
    id: 'access_scopes.record_assignments.reassign',
    title: 'Reassign records owned by other users',
    module: 'access_scopes',
    dependsOn: ['access_scopes.record_assignments.manage'],
  },
  { id: 'access_scopes.record_shares.manage', title: 'Manage record shares', module: 'access_scopes' },
  { id: 'access_scopes.effective_access.view', title: 'View effective access', module: 'access_scopes' },
]

export default features
