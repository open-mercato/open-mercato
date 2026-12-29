import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyHandler,
  type PrivacyRequest,
  type PrivacyScope,
} from './privacy'

type ActorStore = {
  table: string
  count: (scope: PrivacyScope, actorId: string) => Promise<number>
}

export function createActorRetentionPrivacyHandler(
  stores: readonly ActorStore[],
  { subjectKind = 'auth:user', identifierKind = 'user_id' } = {},
) {
  const countMatches = async (request: PrivacyRequest) => {
    const { scope, subject } = request
    if (!scope.tenantId || subject?.kind !== subjectKind) return []
    const counts = await Promise.all(stores.map(async ({ table, count }) => ({
      table,
      count: await count(scope, subject.id),
    })))
    return counts.filter(({ count }) => count > 0)
  }

  return {
    async findSubjects(scope, lookup) {
      if (!scope.tenantId) return []
      const subjects = getLookupValuesByKind(lookup, identifierKind)
        .filter((id) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))
        .map((id) => ({ kind: subjectKind, id }))
      const counts = await Promise.all(subjects.map((subject) => countMatches({ scope, subject, lookup })))
      return subjects.filter((_, index) => counts[index].length > 0)
    },
    async countSubject(request) {
      const counts = await countMatches(request)
      return { sections: counts.map(({ table, count }) => ({ key: table, records: count })), files: 0 }
    },
    async exportSubject() {
      return { sections: [] }
    },
    async eraseSubject(request, options) {
      const matches = await countMatches(request)
      const retained = matches.map(({ table, count }) => ({
        table,
        count,
        reason: 'other_party' as const,
        retainedUntil: null,
        subject: request.subject,
        disposition: 'retained_personal_data' as const,
        requiresRootRef: request.subject,
      }))
      const blockers = resolveEffectiveEraseMode(options, 'anonymize') === 'hard_delete' && !options.fallbackToAnonymize
        ? matches.map(({ table, count }) => ({
          table,
          count,
          reason: 'referential_integrity' as const,
          canFallbackAnonymize: true,
          subject: request.subject,
          requiresRootRef: request.subject,
        }))
        : []
      return {
        deleted: 0,
        anonymized: 0,
        retained,
        blockers,
        touched: [],
        filesToDelete: [],
        tableBreakdown: [
          ...retained.map(({ table, count, reason }) => ({ table, count, reason, action: 'retain' as const })),
          ...blockers.map(({ table, count, reason }) => ({ table, count, reason, action: 'blocked' as const })),
        ],
      }
    },
  } satisfies PrivacyHandler
}
