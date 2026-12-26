export const features = [
  { id: 'customers.people.merge', title: 'Merge people', module: 'customers', dependsOn: ['customers.people.manage'] },
  { id: 'customers.companies.merge', title: 'Merge companies', module: 'customers', dependsOn: ['customers.companies.manage'] },
  { id: 'customers.people.view', title: 'View people', module: 'customers' },
  {
    id: 'customers.people.manage',
    title: 'Manage people',
    module: 'customers',
    dependsOn: ['customers.people.view'],
  },
  { id: 'customers.companies.view', title: 'View companies', module: 'customers' },
  {
    id: 'customers.companies.manage',
    title: 'Manage companies',
    module: 'customers',
    dependsOn: ['customers.companies.view'],
  },
  {
    id: 'customers.deals.view',
    title: 'View deals',
    module: 'customers',
    dependsOn: ['customers.people.view'],
  },
  {
    id: 'customers.deals.manage',
    title: 'Manage deals',
    module: 'customers',
    dependsOn: ['customers.deals.view'],
  },
  {
    id: 'sales.reopen',
    title: 'Reopen CRM deals',
    module: 'customers',
    dependsOn: ['customers.deals.manage'],
  },
  { id: 'customers.activities.view', title: 'View activities', module: 'customers' },
  {
    id: 'customers.activities.manage',
    title: 'Manage activities',
    module: 'customers',
    dependsOn: ['customers.activities.view'],
  },
  { id: 'customers.settings.manage', title: 'Manage customer settings', module: 'customers' },
  { id: 'customers.pipelines.view', title: 'View pipelines', module: 'customers' },
  {
    id: 'customers.pipelines.manage',
    title: 'Manage pipelines',
    module: 'customers',
    dependsOn: ['customers.pipelines.view'],
  },
  {
    id: 'customers.widgets.todos',
    title: 'Use customer todos widget',
    module: 'customers',
    dependsOn: ['customers.activities.view'],
  },
  {
    id: 'customers.widgets.next-interactions',
    title: 'Use customer next interactions widget',
    module: 'customers',
    dependsOn: ['customers.interactions.view'],
  },
  {
    id: 'customers.widgets.new-customers',
    title: 'Use customer new customers widget',
    module: 'customers',
    dependsOn: ['customers.people.view'],
  },
  {
    id: 'customers.widgets.new-deals',
    title: 'Use customer new deals widget',
    module: 'customers',
    dependsOn: ['customers.deals.view'],
  },
  { id: 'customers.interactions.view', title: 'View interactions', module: 'customers' },
  {
    id: 'customers.interactions.manage',
    title: 'Manage interactions',
    module: 'customers',
    dependsOn: ['customers.interactions.view'],
  },
  { id: 'customers.roles.view', title: 'View entity roles', module: 'customers' },
  {
    id: 'customers.roles.manage',
    title: 'Manage entity roles',
    module: 'customers',
    dependsOn: ['customers.roles.view'],
  },
  // Email integration (2026-05-27)
  {
    id: 'customers.email.compose',
    title: 'Compose / send emails from CRM',
    module: 'customers',
    dependsOn: ['customers.people.view'],
  },
  {
    id: 'customers.email.summarize',
    title: 'Generate AI email thread summaries',
    module: 'customers',
    dependsOn: ['customers.interactions.view'],
  },
  // Reserved for a future v2 admin-oversight capability. In v1 the email
  // privacy model is strict owner-only with NO admin bypass, so this feature is
  // declared but INERT — granting it does not unlock other users' private emails
  // (the visibility filter and the visibility-change gate ignore it). See
  // .ai/specs/implemented/2026-05-27-crm-email-integration.md (v1 strict owner-only).
  {
    id: 'customers.email.view_private',
    title: 'View other users\' private emails (reserved — inert in v1)',
    module: 'customers',
    dependsOn: ['customers.interactions.view'],
  },
  // Conversation sharing (2026-08-25). Lets a mailbox OWNER hand their own email
  // history with one Person to the team. This is NOT an oversight capability and
  // deliberately does not depend on `customers.email.view_private`: holding it
  // grants no access to anyone else's private email, only the ability to share
  // your own. The write route derives the share's owner from the authenticated
  // caller, so the `customers.*` wildcard admins already hold cannot escalate
  // into sharing another user's mailbox.
  {
    id: 'customers.email.share_conversation',
    title: 'Share your own email conversation with the team',
    module: 'customers',
    dependsOn: ['customers.people.view'],
  },
]

export default features
