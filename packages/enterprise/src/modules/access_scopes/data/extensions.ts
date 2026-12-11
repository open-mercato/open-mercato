import type { EntityExtension } from '@open-mercato/shared/modules/entities'

const entityExtensions: EntityExtension[] = [
  {
    base: 'auth:user_role',
    extension: 'access_scopes:access_scope_grant',
    join: { baseKey: 'id', extensionKey: 'subject_id' },
    cardinality: 'one-to-many',
    description: 'Scoped grants of a role assignment (subject_kind = role_assignment)',
  },
  {
    base: 'auth:role',
    extension: 'access_scopes:access_scope_grant',
    join: { baseKey: 'id', extensionKey: 'subject_id' },
    cardinality: 'one-to-many',
    description: 'Scope policy of a role (subject_kind = role)',
  },
  {
    base: 'auth:user',
    extension: 'access_scopes:access_scope_grant',
    join: { baseKey: 'id', extensionKey: 'subject_id' },
    cardinality: 'one-to-many',
    description: 'User scoped grants (subject_kind = user)',
  },
]

export const extensions = entityExtensions
export default entityExtensions
