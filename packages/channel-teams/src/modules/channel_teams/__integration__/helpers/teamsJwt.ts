import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { APIRequestContext, APIResponse } from '@playwright/test'
import type { JWTPayload } from 'jose'
import { TEAMS_TEST_JWKS_PATH_ENV } from '../../lib/jwt-verify'
import { createTestBotKey, signFakeBotToken as signWithKey, type TestBotKey } from '../../lib/__tests__/fake-bot-token'

function writeAtomically(target: string, content: string, createOnly: boolean): boolean {
  const temp = `${target}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, content, { mode: 0o600 })
  try {
    if (!createOnly) {
      fs.renameSync(temp, target)
      return true
    }
    fs.linkSync(temp, target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

let harnessKey: Promise<TestBotKey> | null = null

/**
 * The per-environment signing key. The runner points the app at a PUBLIC JWKS file
 * (`OM_CHANNEL_TEAMS_TEST_JWKS_PATH`, inside the queue dir it wipes on every fresh start); the first spec
 * worker generates the key pair, every worker reuses it, and only the public half is written where the app reads.
 */
async function loadHarnessKey(): Promise<TestBotKey> {
  const jwksPath = process.env[TEAMS_TEST_JWKS_PATH_ENV]?.trim()
  if (!jwksPath) throw new Error(`[internal] ${TEAMS_TEST_JWKS_PATH_ENV} is not set; run under the integration runner`)
  const privatePath = `${jwksPath}.private.json`
  fs.mkdirSync(path.dirname(jwksPath), { recursive: true })
  writeAtomically(privatePath, JSON.stringify(await createTestBotKey()), true)
  const key = JSON.parse(fs.readFileSync(privatePath, 'utf8')) as TestBotKey
  writeAtomically(jwksPath, JSON.stringify({ keys: [key.publicJwk] }), false)
  return key
}

/** Writes the public JWKS before any request can make the app fetch it (a failed fetch cools down for 10 s). */
export function ensureHarnessKey(): Promise<TestBotKey> {
  if (!harnessKey) harnessKey = loadHarnessKey()
  return harnessKey
}

export async function signFakeBotToken(input: { appId: string; serviceUrl: string; extraClaims?: JWTPayload }): Promise<string> {
  return signWithKey({ ...input, key: await ensureHarnessKey() })
}

export const FAKE_SERVICE_URL = 'https://smba.trafficmanager.net/emea/'

export type TeamsChat = {
  aadObjectId: string
  conversationId: string
  userName: string
}

export function makeTeamsChat(sentinel?: 'fake-blocked' | 'fake-throttle-once'): TeamsChat {
  const id = randomUUID()
  return {
    aadObjectId: id,
    conversationId: `a:qa-${sentinel ? `${sentinel}-` : ''}${id}`,
    userName: `QA Teams ${id.slice(0, 8)}`,
  }
}

export function installActivity(chat: TeamsChat, entraTenantId: string, appId: string): Record<string, unknown> {
  return {
    type: 'installationUpdate',
    action: 'add',
    id: randomUUID(),
    channelId: 'msteams',
    serviceUrl: FAKE_SERVICE_URL,
    from: { id: `29:${chat.aadObjectId}`, name: chat.userName, aadObjectId: chat.aadObjectId },
    recipient: { id: `28:${appId}` },
    conversation: { id: chat.conversationId, conversationType: 'personal', tenantId: entraTenantId },
    channelData: { tenant: { id: entraTenantId } },
  }
}

export async function postBotActivity(
  request: APIRequestContext,
  path: string,
  activity: Record<string, unknown>,
  authorization: string | null,
): Promise<APIResponse> {
  return request.post(path, {
    headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
    data: JSON.stringify(activity),
  })
}
