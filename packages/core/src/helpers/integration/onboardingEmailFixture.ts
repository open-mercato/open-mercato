import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { withClient } from './dbFixtures'

const DEFAULT_CAPTURE_PATH = path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')

/** Wait for the real verification message from the synthetic onboarding test mail sink. */
export async function waitForOnboardingVerificationLink(
  recipient: string,
  capturePath = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || DEFAULT_CAPTURE_PATH,
): Promise<URL> {
  let verificationLink: URL | undefined
  await expect.poll(async () => {
    let captured: string
    try {
      captured = await readFile(capturePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    for (const line of captured.trim().split('\n')) {
      if (!line) continue
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
      if (!message || typeof message !== 'object' || !('to' in message) || message.to !== recipient
        || !('links' in message) || !Array.isArray(message.links)) continue
      for (const link of message.links) {
        if (typeof link !== 'string') continue
        const url = new URL(link)
        if (url.pathname === '/api/onboarding/onboarding/verify' && url.searchParams.has('token')) {
          verificationLink = url
          return true
        }
      }
    }
    return false
  }, { timeout: 30_000, message: 'Onboarding verification email should be delivered to the test mail sink' }).toBe(true)
  if (!verificationLink) throw new Error('[internal] Onboarding verification email was not captured')
  return verificationLink
}

export async function readOnboardingRequestId(email: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from onboarding_requests where email_hash = any($1::text[])',
      [lookupHashCandidates(email)],
    )
    expect(result.rowCount, 'onboarding request should exist after submitting the form').toBe(1)
    return result.rows[0].id
  })
}
