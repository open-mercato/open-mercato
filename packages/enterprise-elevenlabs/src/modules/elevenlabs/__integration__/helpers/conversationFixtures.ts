import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Client } from 'pg'

/**
 * SQL fixtures for ElevenLabs conversations. Tests start conversations through the real start route
 * (`helpers/conversations.ts`); `seedConversation` is only for rows that route cannot produce, such as a
 * conversation in another organization (follows the `phone_calls` fixture precedent). Encrypted columns
 * (`context`, `last_error`) stay NULL so the decrypting read path never sees plain text. Cleanup removes
 * conversations, receipts and the linked `phone_calls` rows.
 */

type EphemeralState = { databaseUrl?: string }

function resolveDatabaseUrl(): string {
  try {
    const statePath = path.resolve(process.cwd(), '.ai/qa/ephemeral-env.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as EphemeralState
    if (state.databaseUrl) return state.databaseUrl
  } catch {
    return resolveFromEnv()
  }
  return resolveFromEnv()
}

function resolveFromEnv(): string {
  const fromEnv = process.env.DATABASE_URL?.trim()
  if (fromEnv) return fromEnv
  throw new Error('[internal] No databaseUrl in .ai/qa/ephemeral-env.json and no DATABASE_URL set')
}

async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: resolveDatabaseUrl() })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

export type SeedConversationInput = {
  tenantId: string
  organizationId: string
  bindingId: string
  remoteConversationId: string
  status?: string
  channel?: string
}

export async function seedConversation(input: SeedConversationInput): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO elevenlabs_conversations (
         tenant_id, organization_id, binding_id, remote_conversation_id, channel, status,
         invitee_kind, invitee_ref, deadline_at, requested_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'user', 'qa', now() + interval '1 hour', now(), now(), now())
       RETURNING id`,
      [
        input.tenantId,
        input.organizationId,
        input.bindingId,
        input.remoteConversationId,
        input.channel ?? 'web',
        input.status ?? 'in_progress',
      ],
    )
    return result.rows[0].id
  })
}

export async function deleteConversationFixtures(remoteConversationIds: string[], conversationIds: string[] = []): Promise<void> {
  if (remoteConversationIds.length === 0 && conversationIds.length === 0) return
  await withClient(async (client) => {
    const calls = await client.query<{ phone_call_id: string | null }>(
      'SELECT phone_call_id FROM elevenlabs_conversations WHERE remote_conversation_id = ANY($1) OR id = ANY($2::uuid[])',
      [remoteConversationIds, conversationIds],
    )
    const phoneCallIds = calls.rows.map((row) => row.phone_call_id).filter((id): id is string => !!id)
    await client.query('DELETE FROM elevenlabs_webhook_receipts WHERE remote_conversation_id = ANY($1)', [remoteConversationIds])
    await client.query('DELETE FROM elevenlabs_conversations WHERE remote_conversation_id = ANY($1) OR id = ANY($2::uuid[])', [remoteConversationIds, conversationIds])
    if (phoneCallIds.length > 0) {
      await client.query('DELETE FROM phone_call_transcript_versions WHERE phone_call_id = ANY($1)', [phoneCallIds]).catch(() => undefined)
      await client.query('DELETE FROM phone_call_participants WHERE phone_call_id = ANY($1)', [phoneCallIds]).catch(() => undefined)
      await client.query('DELETE FROM phone_calls WHERE id = ANY($1)', [phoneCallIds]).catch(() => undefined)
    }
  })
}
