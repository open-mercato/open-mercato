import type { CommandInterceptor } from '@open-mercato/shared/lib/commands/command-interceptor'
import { createDeclaredCommandAfter, createDeclaredCommandBefore } from '../lib/recordInterceptors'
import { createFieldWriteBefore } from '../services/fieldWrites'

export const interceptors: CommandInterceptor[] = [
  {
    id: 'access_scopes.declared-commands.record-scope',
    targetCommand: '*',
    priority: 5,
    beforeExecute: createDeclaredCommandBefore(),
    afterExecute: createDeclaredCommandAfter(),
  },
  {
    id: 'access_scopes.declared-commands.field-writes',
    targetCommand: '*',
    priority: 6,
    beforeExecute: createFieldWriteBefore(),
  },
]

export default interceptors
