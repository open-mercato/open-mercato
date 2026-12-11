import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import { createDeclaredRouteBefore, createDeclaredRouteMatcher } from '../lib/recordInterceptors'
import { ACCESS_SCOPE_QUICK_FILTER_TARGETS } from '../lib/quickFilters'
import { createQuickFilterBefore } from '../services/quickFilterInterceptor'

export const interceptors: ApiInterceptor[] = [
  {
    id: 'access_scopes.declared-routes.record-read',
    targetRoute: '*',
    matches: createDeclaredRouteMatcher(),
    scope: 'request',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    priority: 90,
    before: createDeclaredRouteBefore(),
  },
  ...ACCESS_SCOPE_QUICK_FILTER_TARGETS.map((target): ApiInterceptor => ({
    id: `access_scopes.quick-filter.${target.tableId}`,
    targetRoute: target.routePath,
    methods: ['GET'],
    priority: 80,
    before: createQuickFilterBefore(target),
  })),
]

export default interceptors
