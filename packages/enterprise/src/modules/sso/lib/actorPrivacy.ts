import type { EntityManager } from '@mikro-orm/postgresql'
import type { PrivacyScope } from '@open-mercato/shared/modules/privacy'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { SsoConfig, ScimToken, SsoDomainProof } from '../data/entities'

export function createActorPrivacyHandler(em: EntityManager) {
  async function scopedActors(scope: PrivacyScope) {
    const organizationScope = scope.organizationId ? { organizationId: scope.organizationId } : {}
    const organizations = await em.find(Organization, {
      tenant: scope.tenantId,
      ...(scope.organizationId ? { id: scope.organizationId } : {}),
    }, { fields: ['id'] })
    const organizationIds = organizations.map(({ id }) => id)
    return {
      ...organizationScope,
      $or: [
        { tenantId: scope.tenantId },
        ...(organizationIds.length ? [{ tenantId: null, organizationId: { $in: organizationIds } }] : []),
      ],
    }
  }

  return createActorRetentionPrivacyHandler([
    {
      table: 'sso_configs',
      count: async (scope, actorId) => em.count(SsoConfig, {
        ...(await scopedActors(scope)),
        authorizationUserId: actorId,
      }),
    },
    {
      table: 'scim_tokens',
      count: async (scope, actorId) => em.count(ScimToken, {
        ...(await scopedActors(scope)),
        createdBy: actorId,
      }),
    },
    {
      table: 'sso_domain_proofs',
      count: async (scope, actorId) => em.count(SsoDomainProof, {
        $and: [
          await scopedActors(scope),
          { $or: [{ verifiedByUserId: actorId }, { releasedByUserId: actorId }] },
        ],
      }),
    },
  ])
}
