import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { parseEnv } from 'node:util'

const KEY_NAMES = ['TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY']

function normalizeValue(value) {
  return (value ?? '').trim().replace(/^['"]|['"]$/g, '').trim()
}

function readFileSettings(envPath) {
  try { return parseEnv(fs.readFileSync(envPath, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error }
}

export function resolveEphemeralEncryptionKeyEnv({ envPath, env = process.env, randomSource = randomBytes } = {}) {
  const fileSettings = readFileSettings(envPath)
  const configured = KEY_NAMES.some((key) => normalizeValue(env[key]) || normalizeValue(fileSettings[key]))
  if (configured) return {}
  return { TENANT_DATA_ENCRYPTION_FALLBACK_KEY: randomSource(32).toString('hex') }
}
