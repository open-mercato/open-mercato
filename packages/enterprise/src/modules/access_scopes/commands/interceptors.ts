import type { CommandInterceptor } from '@open-mercato/shared/lib/commands/command-interceptor'
import { createDeclaredCommandBefore } from '../lib/recordInterceptors'

export const interceptors: CommandInterceptor[] = [
  {
    id: 'access_scopes.declared-commands.record-scope',
    targetCommand: '*',
    priority: 5,
    beforeExecute: createDeclaredCommandBefore(),
  },
]

export default interceptors
