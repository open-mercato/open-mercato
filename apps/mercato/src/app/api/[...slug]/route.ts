import { createApiDispatcher } from '@open-mercato/core/api/dispatcher'
import { apiRouteFacades } from '@/.mercato/generated/api-route-shards.generated'
import { bootstrap } from '@/bootstrap-api'

export {
  checkAuthorization,
  extractTenantCandidate,
  extractTenantCandidates,
  TENANT_CANDIDATE_UNREADABLE,
} from '@open-mercato/core/api/dispatcher'

export const { GET, POST, PUT, PATCH, DELETE } = createApiDispatcher({ bootstrap, apiRouteFacades })
