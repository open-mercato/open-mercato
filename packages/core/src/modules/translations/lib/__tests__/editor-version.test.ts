/** @jest-environment node */

import { createHash, createHmac } from 'node:crypto'
import { translationEditorVersion } from '../editor-version'

describe('translationEditorVersion', () => {
  const originalEnv = {
    TRANSLATION_EDITOR_VERSION_SECRET: process.env.TRANSLATION_EDITOR_VERSION_SECRET,
    JWT_SECRET: process.env.JWT_SECRET,
    AUTH_SECRET: process.env.AUTH_SECRET,
  }

  const restoreEnv = () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  beforeEach(() => {
    delete process.env.TRANSLATION_EDITOR_VERSION_SECRET
    delete process.env.JWT_SECRET
    delete process.env.AUTH_SECRET
  })

  afterEach(() => {
    restoreEnv()
  })

  it('returns "absent" when row is undefined', () => {
    expect(translationEditorVersion(undefined)).toBe('absent')
  })

  it('uses keyed HMAC-SHA256 instead of unkeyed SHA-256 so hidden translations cannot be brute-forced offline', () => {
    const row = {
      id: 'row-1',
      updated_at: '2026-06-01T12:00:00.000Z',
      translations: { en: { title: 'Public', secret: 'HiddenValue' } },
    }
    const unkeyed = createHash('sha256')
      .update(JSON.stringify([row.id, row.updated_at, row.translations]))
      .digest('hex')

    const fallbackVersion = translationEditorVersion(row)
    expect(fallbackVersion).toMatch(/^[a-f0-9]{64}$/)
    expect(fallbackVersion).not.toBe(unkeyed)
    expect(translationEditorVersion(row)).toBe(fallbackVersion)
  })

  it('prioritizes TRANSLATION_EDITOR_VERSION_SECRET, then JWT_SECRET, then AUTH_SECRET', () => {
    const row = {
      id: 'row-1',
      updated_at: '2026-06-01T12:00:00.000Z',
      translations: { en: { title: 'Hello' } },
    }
    const payload = JSON.stringify([row.id, row.updated_at, row.translations])

    process.env.AUTH_SECRET = 'auth-secret'
    expect(translationEditorVersion(row)).toBe(
      createHmac('sha256', 'auth-secret').update(payload).digest('hex'),
    )

    process.env.JWT_SECRET = 'jwt-secret'
    expect(translationEditorVersion(row)).toBe(
      createHmac('sha256', 'jwt-secret').update(payload).digest('hex'),
    )

    process.env.TRANSLATION_EDITOR_VERSION_SECRET = 'editor-secret'
    expect(translationEditorVersion(row)).toBe(
      createHmac('sha256', 'editor-secret').update(payload).digest('hex'),
    )
  })

  it('canonicalizes Date and ISO string updated_at to the same version', () => {
    process.env.TRANSLATION_EDITOR_VERSION_SECRET = 'canonical-secret'
    const iso = '2026-06-01T12:00:00.000Z'
    const fromDate = translationEditorVersion({
      id: 'row-1',
      updated_at: new Date(iso),
      translations: { en: { title: 'Shoe' } },
    })
    const fromString = translationEditorVersion({
      id: 'row-1',
      updated_at: iso,
      translations: { en: { title: 'Shoe' } },
    })
    expect(fromDate).toBe(fromString)
  })

  it('changes when hidden translation fields change', () => {
    process.env.TRANSLATION_EDITOR_VERSION_SECRET = 'diff-secret'
    const v1 = translationEditorVersion({
      id: 'row-1',
      updated_at: '2026-06-01T12:00:00.000Z',
      translations: { en: { title: 'Shoe', secret: 'A' } },
    })
    const v2 = translationEditorVersion({
      id: 'row-1',
      updated_at: '2026-06-01T12:00:00.000Z',
      translations: { en: { title: 'Shoe', secret: 'B' } },
    })
    expect(v1).not.toBe(v2)
  })
})
