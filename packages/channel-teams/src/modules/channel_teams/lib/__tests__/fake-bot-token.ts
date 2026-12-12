import { randomUUID } from 'node:crypto'
import { exportJWK, generateKeyPair, importJWK, SignJWT, type CryptoKey, type JWK, type JWTPayload } from 'jose'
import { BOT_FRAMEWORK_ISSUER, TEAMS_CHANNEL_ID, type BotFrameworkJwk } from '../jwt-verify'

/** A Bot Framework-shaped signing key generated at runtime; nothing here is ever committed or trusted by default. */
export type TestBotKey = { privateJwk: JWK; publicJwk: BotFrameworkJwk }

export async function createTestBotKey(): Promise<TestBotKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true })
  const kid = `om-teams-test-${randomUUID()}`
  return {
    privateJwk: { ...(await exportJWK(privateKey)), kid, alg: 'RS256' },
    publicJwk: { ...(await exportJWK(publicKey)), kid, use: 'sig', alg: 'RS256', endorsements: [TEAMS_CHANNEL_ID] },
  }
}

let defaultKey: Promise<TestBotKey> | null = null

export function getDefaultTestBotKey(): Promise<TestBotKey> {
  if (!defaultKey) defaultKey = createTestBotKey()
  return defaultKey
}

export async function getDefaultTestBotJwks(): Promise<BotFrameworkJwk[]> {
  return [{ ...(await getDefaultTestBotKey()).publicJwk }]
}

export async function signFakeBotToken(input: {
  appId: string
  serviceUrl: string
  extraClaims?: JWTPayload
  key?: TestBotKey
}): Promise<string> {
  const { privateJwk } = input.key ?? (await getDefaultTestBotKey())
  const key = (await importJWK(privateJwk, 'RS256')) as CryptoKey
  return new SignJWT({ serviceurl: input.serviceUrl, ...input.extraClaims })
    .setProtectedHeader({ alg: 'RS256', kid: privateJwk.kid as string, typ: 'JWT' })
    .setIssuer(BOT_FRAMEWORK_ISSUER)
    .setAudience(input.appId)
    .setIssuedAt()
    .setNotBefore('-1m')
    .setExpirationTime('10m')
    .sign(key)
}
