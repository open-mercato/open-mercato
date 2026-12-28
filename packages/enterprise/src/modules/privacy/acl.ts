export const features = [
  {
    id: 'privacy.requests.view',
    title: 'View privacy requests',
    module: 'privacy',
  },
  {
    id: 'privacy.requests.intake',
    title: 'Record privacy requests',
    module: 'privacy',
    dependsOn: ['privacy.requests.view'],
  },
  {
    id: 'privacy.requests.review',
    title: 'Verify subjects and close privacy requests',
    module: 'privacy',
    dependsOn: ['privacy.requests.view'],
  },
  {
    id: 'privacy.requests.evidence.view',
    title: 'View restricted privacy request intake evidence',
    module: 'privacy',
    dependsOn: ['privacy.requests.view'],
  },
  {
    id: 'privacy.requests.execute',
    title: 'Confirm and queue Data Exit actions from privacy requests',
    module: 'privacy',
    dependsOn: ['privacy.requests.view'],
  },
  {
    id: 'privacy.retention.manage',
    title: 'Manage tenant data retention settings and runs',
    module: 'privacy',
  },
  {
    id: 'privacy.retention.schedule',
    title: 'Register installation-wide data retention schedule',
    module: 'privacy',
  },
  {
    id: 'privacy.tenant_purge',
    title: 'Preview and purge soft-deleted tenants',
    module: 'privacy',
  },
  {
    id: 'portal.privacy_requests.submit',
    title: 'Submit personal-data removal requests in customer portal',
    module: 'privacy',
  },
]

export default features
