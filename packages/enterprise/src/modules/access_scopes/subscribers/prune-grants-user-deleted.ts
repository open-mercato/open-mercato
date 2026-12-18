import { handleSubjectDeleted, type SubjectDeletedContext, type SubjectDeletedPayload } from '../services/orphanGrantPruner'

export const metadata = {
  event: 'auth.user.deleted',
  persistent: true,
  id: 'access_scopes:prune-grants-user-deleted',
}

export default async function handle(payload: SubjectDeletedPayload, ctx: SubjectDeletedContext): Promise<void> {
  await handleSubjectDeleted('user', payload, ctx)
}
