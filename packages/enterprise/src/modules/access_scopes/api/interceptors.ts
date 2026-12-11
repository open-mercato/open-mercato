import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import { createDeclaredRouteBefore, createDeclaredRouteMatcher } from '../lib/recordInterceptors'
import { ACCESS_SCOPE_QUICK_FILTER_TARGETS } from '../lib/quickFilters'
import { createQuickFilterBefore } from '../services/quickFilterInterceptor'
import {
  AUDIT_ACTION_LOG_EXPORT_ROUTE,
  AUDIT_ACTION_LOG_ROUTE,
  createActionLogExportFieldBefore,
  createActionLogFieldAfter,
  createActionLogFilterFieldBefore,
  createDeclaredRouteFieldAfter,
} from '../services/fieldResponseInterceptors'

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
  {
    id: 'access_scopes.declared-routes.field-projection',
    targetRoute: '*',
    matches: createDeclaredRouteMatcher(),
    scope: 'request',
    methods: ['GET'],
    priority: 90,
    after: createDeclaredRouteFieldAfter(),
  },
  {
    id: 'access_scopes.action-logs.field-masking',
    targetRoute: AUDIT_ACTION_LOG_ROUTE,
    scope: 'request',
    methods: ['GET'],
    priority: 90,
    before: createActionLogFilterFieldBefore(),
    after: createActionLogFieldAfter(),
  },
  {
    id: 'access_scopes.action-logs.export-field-guard',
    targetRoute: AUDIT_ACTION_LOG_EXPORT_ROUTE,
    scope: 'request',
    methods: ['GET'],
    priority: 90,
    before: createActionLogExportFieldBefore(),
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
