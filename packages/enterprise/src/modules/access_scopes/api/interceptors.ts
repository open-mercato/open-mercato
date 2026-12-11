import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import { createDeclaredRouteBefore, createDeclaredRouteMatcher } from '../lib/recordInterceptors'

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
]

export default interceptors
