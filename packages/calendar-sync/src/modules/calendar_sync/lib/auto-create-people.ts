import type { EntityManager } from '@mikro-orm/postgresql'
import type { AutoCreatePeopleHandler, PersonEmailMatcherService } from './apply-normalized-event'
import { hashAttendeeEmail } from './content-hash'
import type { HubCommandRunner } from './demotion'
import { acquireAttendeeLock } from './meeting-locks'
import type { NormalizedCalendarAttendee } from './provider/types'

export function parseAttendeePersonName(
  name: string | null | undefined,
  email: string,
): { displayName: string; firstName?: string; lastName?: string } {
  const trimmed = name?.trim() ?? ''
  if (trimmed) {
    const tokens = trimmed.split(/\s+/).filter(Boolean)
    if (tokens.length >= 2) {
      const lastName = tokens[tokens.length - 1]
      const firstName = tokens.slice(0, -1).join(' ')
      return { displayName: trimmed, firstName, lastName }
    }
    return { displayName: trimmed, firstName: trimmed }
  }
  const localPart = email.split('@')[0]?.trim() || email
  return { displayName: localPart, firstName: localPart }
}

function extractCreatedPersonId(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null
  const r = result as Record<string, unknown>
  if (typeof r.entityId === 'string') return r.entityId
  if (typeof r.personId === 'string') return r.personId
  if (typeof r.id === 'string') return r.id
  return null
}

function normalizeEmailMatch(
  raw: Map<string, string> | Record<string, string> | Array<{ email: string; personId: string }> | null | undefined,
  email: string,
): string | null {
  if (!raw) return null
  const needle = email.trim().toLowerCase()
  if (raw instanceof Map) return raw.get(needle) ?? null
  if (Array.isArray(raw)) return raw.find((m) => m.email.toLowerCase() === needle)?.personId ?? null
  return raw[needle] ?? null
}

export function createAutoCreatePeopleHandler(deps: {
  em: EntityManager
  commands: HubCommandRunner
  personMatcher?: PersonEmailMatcherService | null
}): AutoCreatePeopleHandler {
  return async ({ tenantId, organizationId, providerKey, eligibleAttendees }) => {
    // Sort strictly by ascending attendee email hash so concurrent meetings never deadlock
    const ordered: Array<{ attendee: NormalizedCalendarAttendee; hash: string }> = eligibleAttendees
      .map((attendee) => ({
        attendee: { ...attendee, email: attendee.email.trim().toLowerCase() },
        hash: hashAttendeeEmail(attendee.email),
      }))
      .sort((a, b) => a.hash.localeCompare(b.hash))

    const personIds: string[] = []
    for (const { attendee, hash } of ordered) {
      const matcher = deps.personMatcher
      if (!matcher) continue
      const match = async () => normalizeEmailMatch(await matcher.matchPeopleByEmails({
        emails: [attendee.email],
        tenantId,
        organizationId,
      }), attendee.email)
      const existingId = await match()
      if (existingId) {
        personIds.push(existingId)
        continue
      }

      const nameParts = parseAttendeePersonName(attendee.name, attendee.email)
      try {
        const created = await deps.commands.execute(
          'customers.people.create',
          {
            tenantId,
            organizationId,
            displayName: nameParts.displayName,
            ...(nameParts.firstName ? { firstName: nameParts.firstName } : {}),
            lastName: nameParts.lastName ?? attendee.email.split('@')[0],
            primaryEmail: attendee.email,
            source: `calendar_sync:${providerKey}`,
            syncOrigin: 'calendar_sync',
          },
          {
            tenantId,
            organizationId,
            syncOrigin: 'calendar_sync',
            beforeTransactionalWrite: async (transaction) => {
              await acquireAttendeeLock(transaction, organizationId, hash)
              if (await match()) throw new Error('[internal] Attendee already exists')
            },
          },
        )
        const id = extractCreatedPersonId(created)
        if (id) personIds.push(id)
      } catch (error) {
        const retryId = await match()
        if (!retryId) throw error
        personIds.push(retryId)
      }
    }

    return [...new Set(personIds)]
  }
}
