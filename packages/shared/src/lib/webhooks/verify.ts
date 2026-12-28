import { timingSafeEqual, createHmac } from 'node:crypto'
import { parseWebhookSecret } from './secrets'
import type { WebhookVerificationResult } from './types'

export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 5 * 60 // 5 minutes

export function isWebhookTimestampWithinTolerance(
  timestamp: string,
  toleranceSeconds: number = WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  const normalizedTimestamp = timestamp.trim()
  if (!/^\d+$/.test(normalizedTimestamp)) {
    return false
  }

  const timestampNum = Number.parseInt(normalizedTimestamp, 10)
  return Math.abs(nowSeconds - timestampNum) <= toleranceSeconds
}

/**
 * Verify a Standard Webhooks signature against one or more secrets.
 * Returns verification result with which key matched.
 */
export function verifyWebhookSignature(
  msgId: string,
  timestamp: string,
  body: string,
  signatureHeader: string,
  secrets: string[],
  toleranceSeconds: number = WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
): WebhookVerificationResult {
  if (!isWebhookTimestampWithinTolerance(timestamp, toleranceSeconds)) {
    return { valid: false }
  }

  const signedContent = `${msgId}.${timestamp}.${body}`
  const providedSignatures = signatureHeader.split(' ')

  for (let keyIndex = 0; keyIndex < secrets.length; keyIndex++) {
    const secret = secrets[keyIndex]
    if (typeof secret !== 'string' || secret.trim().length === 0) continue

    const key = parseWebhookSecret(secret)
    if (key.length === 0) continue

    const expectedSig = createHmac('sha256', key)
      .update(signedContent)
      .digest('base64')

    for (const sig of providedSignatures) {
      const parts = sig.split(',')
      if (parts.length !== 2 || parts[0] !== 'v1') continue

      const sigBytes = Buffer.from(parts[1], 'base64')
      const expectedBytes = Buffer.from(expectedSig, 'base64')

      if (sigBytes.length !== expectedBytes.length) continue

      if (timingSafeEqual(sigBytes, expectedBytes)) {
        return { valid: true, matchedKeyIndex: keyIndex }
      }
    }
  }

  return { valid: false }
}
