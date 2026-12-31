import type { CommandInterceptor } from '@open-mercato/shared/lib/commands/command-interceptor'
import {
  createDeclaredCommandAfter,
  createDeclaredCommandAfterUndo,
  createDeclaredCommandBefore,
  createDeclaredCommandBeforeUndo,
} from '../lib/recordInterceptors'
import { createFieldWriteBefore, createFieldWriteBeforeUndo } from '../services/fieldWrites'
import {
  createRoleDeleteGrantRestoreInterceptor,
  createUserDeleteGrantRestoreInterceptor,
} from '../services/orphanGrantPruner'

export const interceptors: CommandInterceptor[] = [
  {
    id: 'access_scopes.declared-commands.record-scope',
    targetCommand: '*',
    priority: 5,
    beforeExecute: createDeclaredCommandBefore(),
    afterExecute: createDeclaredCommandAfter(),
    beforeUndo: createDeclaredCommandBeforeUndo(),
    afterUndo: createDeclaredCommandAfterUndo(),
  },
  {
    id: 'access_scopes.declared-commands.field-writes',
    targetCommand: '*',
    priority: 6,
    beforeExecute: createFieldWriteBefore(),
    beforeUndo: createFieldWriteBeforeUndo(),
  },
  createUserDeleteGrantRestoreInterceptor(),
  createRoleDeleteGrantRestoreInterceptor(),
]

export default interceptors
