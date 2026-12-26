import { handleSubjectDeleted, type SubjectDeletedContext, type SubjectDeletedPayload } from '../services/orphanGrantPruner'

export const metadata = {
  event: 'auth.role.deleted',
  persistent: true,
  id: 'access_scopes:prune-grants-role-deleted',
}

export default async function handle(payload: SubjectDeletedPayload, ctx: SubjectDeletedContext): Promise<void> {
  await handleSubjectDeleted('role', payload, ctx)
}
