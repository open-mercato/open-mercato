import {
  computePostCallSignature,
  parseSignatureHeader,
  signPostCallPayload,
  verifyPostCallSignature,
} from '../lib/postCall/signature'
import { acceptedSecrets } from '../lib/credentials'

const BODY = JSON.stringify({ type: 'post_call_transcription', data: { conversation_id: 'conv_1' } })
const NOW = new Date('2026-12-14T12:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)

describe('post-call signature', () => {
  it('parses the ElevenLabs header format', () => {
    const header = `t=${NOW_SECONDS},v0=${'a'.repeat(64)}`
    expect(parseSignatureHeader(header)).toEqual({ timestamp: NOW_SECONDS, signatures: ['a'.repeat(64)] })
    expect(parseSignatureHeader('v0=abc')).toBeNull()
    expect(parseSignatureHeader('t=abc,v0=' + 'a'.repeat(64))).toBeNull()
    expect(parseSignatureHeader('')).toBeNull()
  })

  it('signs HMAC-SHA256 over "<t>.<raw body>" as lowercase hex', () => {
    const signature = computePostCallSignature('whsec', NOW_SECONDS, BODY)
    expect(signature).toMatch(/^[0-9a-f]{64}$/)
    expect(signPostCallPayload('whsec', BODY, NOW_SECONDS)).toBe(`t=${NOW_SECONDS},v0=${signature}`)
  })

  it('accepts a valid signature', () => {
    const result = verifyPostCallSignature({ rawBody: BODY, header: signPostCallPayload('whsec', BODY, NOW_SECONDS), secrets: ['whsec'], now: NOW })
    expect(result).toEqual({ ok: true, timestamp: NOW_SECONDS, secretIndex: 0 })
  })

  it('rejects a wrong secret and a tampered body', () => {
    const header = signPostCallPayload('other', BODY, NOW_SECONDS)
    expect(verifyPostCallSignature({ rawBody: BODY, header, secrets: ['whsec'], now: NOW })).toEqual({ ok: false, reason: 'mismatch' })
    const valid = signPostCallPayload('whsec', BODY, NOW_SECONDS)
    expect(verifyPostCallSignature({ rawBody: `${BODY} `, header: valid, secrets: ['whsec'], now: NOW })).toEqual({ ok: false, reason: 'mismatch' })
  })

  it('accepts the previous secret only inside the rotation grace window', () => {
    const header = signPostCallPayload('whsec_old', BODY, NOW_SECONDS)
    const rotatedRecently = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString()
    const withinGrace = acceptedSecrets('whsec_new', 'whsec_old', rotatedRecently, NOW)
    expect(verifyPostCallSignature({ rawBody: BODY, header, secrets: withinGrace, now: NOW })).toEqual({ ok: true, timestamp: NOW_SECONDS, secretIndex: 1 })
    const rotatedLongAgo = new Date(NOW.getTime() - 48 * 60 * 60 * 1000).toISOString()
    const expired = acceptedSecrets('whsec_new', 'whsec_old', rotatedLongAgo, NOW)
    expect(verifyPostCallSignature({ rawBody: BODY, header, secrets: expired, now: NOW })).toEqual({ ok: false, reason: 'mismatch' })
  })

  it('rejects stale and far-future timestamps', () => {
    const stale = signPostCallPayload('whsec', BODY, NOW_SECONDS - 31 * 60)
    expect(verifyPostCallSignature({ rawBody: BODY, header: stale, secrets: ['whsec'], now: NOW })).toEqual({ ok: false, reason: 'stale' })
    const future = signPostCallPayload('whsec', BODY, NOW_SECONDS + 10 * 60)
    expect(verifyPostCallSignature({ rawBody: BODY, header: future, secrets: ['whsec'], now: NOW })).toEqual({ ok: false, reason: 'future' })
    const edge = signPostCallPayload('whsec', BODY, NOW_SECONDS - 29 * 60)
    expect(verifyPostCallSignature({ rawBody: BODY, header: edge, secrets: ['whsec'], now: NOW }).ok).toBe(true)
  })

  it('reports missing headers, malformed headers and missing secrets', () => {
    expect(verifyPostCallSignature({ rawBody: BODY, header: null, secrets: ['whsec'], now: NOW })).toEqual({ ok: false, reason: 'missing' })
    expect(verifyPostCallSignature({ rawBody: BODY, header: 'garbage', secrets: ['whsec'], now: NOW })).toEqual({ ok: false, reason: 'malformed' })
    const header = signPostCallPayload('whsec', BODY, NOW_SECONDS)
    expect(verifyPostCallSignature({ rawBody: BODY, header, secrets: [], now: NOW })).toEqual({ ok: false, reason: 'no_secret' })
  })
})
