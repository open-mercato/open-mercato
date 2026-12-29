## Adopt the packaged API dispatcher in standalone apps

After upgrading the Open Mercato packages, replace `src/app/api/[...slug]/route.ts`
once with the catch-all from the matching `create-mercato-app` template. The complete
replacement is shown below. New scaffolds already include it.

```ts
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
```

If you customized the catch-all, review the diff first and preserve your custom
behavior when adopting the binding. Run `yarn generate`, rebuild, and verify a
protected route with and without authentication.

Existing copies continue to work, but retain their own authorization and rate
limiting code until replaced. Once you switch, future dispatcher fixes arrive
with `@open-mercato/core` upgrades. No database migration is required.
