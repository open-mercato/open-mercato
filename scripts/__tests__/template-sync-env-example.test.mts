import assert from 'node:assert/strict'
import { test } from 'node:test'
import { syncCommunicationChannelsEnvExample, syncSharedEnvExample } from '../template-sync.ts'

const header = '# --- Email / Communication Channels (per-user email integration) ---'
const shared = `${header}\n# Updated documentation\n# SHARED_OPTION=\n`
const appOnly = '# --- Monorepo defaults ---\nAPP_ONLY=monorepo\n\n'
const templateOnly = '# --- Standalone defaults ---\nTEMPLATE_ONLY=standalone\n\n'

test('syncs the shared environment example without replacing standalone defaults', () => {
  const stale = `${header}\n# Old documentation\n# SHARED_OPTION=\n\n`
  const trailing = '# --- Logging ---\nLOG_LEVEL=standalone-default\n'
  const source = appOnly + shared
  const expected = templateOnly + shared + '\n' + trailing

  assert.equal(syncCommunicationChannelsEnvExample(source, templateOnly + stale + trailing), expected)
  assert.equal(syncCommunicationChannelsEnvExample(source, expected), expected)
})

test('restores a missing shared section without copying monorepo defaults', () => {
  const expected = templateOnly + '\n' + shared

  assert.equal(syncCommunicationChannelsEnvExample(appOnly + shared, templateOnly), expected)
})

test('refuses to overwrite active standalone configuration inside the shared section', () => {
  const active = `${header}\nSHARED_OPTION=standalone\n`

  assert.throws(
    () => syncCommunicationChannelsEnvExample(appOnly + shared, templateOnly + active),
    /the shared Communication Channels section must contain only comments/,
  )
})

test('syncs shared optional settings and documentation outside Communication Channels', () => {
  const source = appOnly + shared + '\n# --- Attachments ---\n# New sheet limit documentation\n# OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS=31\n'
  const template = templateOnly + shared + '\n# --- Attachments ---\n# Old sheet limit documentation\n# OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS=10\n'
  const expected = templateOnly + shared + '\n# --- Attachments ---\n# New sheet limit documentation\n# OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS=31\n'

  assert.equal(syncSharedEnvExample(source, template), expected)
  assert.equal(syncSharedEnvExample(source, expected), expected)
})

test('adds a missing optional setting without replacing active standalone defaults', () => {
  const source = appOnly + shared + '\n# --- Shared limits ---\n# Maximum sheets\n# OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS=31\n# Connection timeout\n# DB_POOL_ACQUIRE_TIMEOUT=10000\n'
  const template = templateOnly + shared + '\n# --- Standalone pool ---\nDB_POOL_ACQUIRE_TIMEOUT=60000\n'
  const expected = templateOnly + shared + '\n# --- Standalone pool ---\nDB_POOL_ACQUIRE_TIMEOUT=60000\n\n# Maximum sheets\n# OM_ATTACHMENT_SPREADSHEET_MAX_SHEETS=31\n'

  assert.equal(syncSharedEnvExample(source, template), expected)
  assert.equal(syncSharedEnvExample(source, expected), expected)
})


test('preserves distinct examples when several options use the same environment key', () => {
  const options = '# --- Providers ---\n# Resend provider\n# SYSTEM_EMAIL_PROVIDER=resend\n# SES provider\n# SYSTEM_EMAIL_PROVIDER=ses\n# SMTP provider\n# SYSTEM_EMAIL_PROVIDER=smtp\n'
  const source = appOnly + shared + '\n' + options
  const expected = templateOnly + shared + '\n' + options

  assert.equal(syncSharedEnvExample(source, expected), expected)
  assert.equal(syncSharedEnvExample(source, syncSharedEnvExample(source, expected)), expected)
})

const providersHeader = '# --- Outbound system email provider examples ---'
const routingHeader = '# --- Outbound system email routing ---'
const resend = '# Resend provider\n# SYSTEM_EMAIL_PROVIDER=resend\n# RESEND_API_KEY=\n'
const ses = '# SES provider\n# SYSTEM_EMAIL_PROVIDER=ses\n# AWS_SES_REGION=eu-west-2\n'
const smtp = '# SMTP provider\n# SYSTEM_EMAIL_PROVIDER=smtp\n# SMTP_PORT=587\n'
const standaloneProvider = routingHeader + '\nSYSTEM_EMAIL_PROVIDER=standalone\n'
  + '\n# --- Standalone provider examples ---\n# Local mail catcher\n# SYSTEM_EMAIL_PROVIDER=mailcatcher\n'

test('removes a stale provider example and its settings while preserving standalone providers', () => {
  const source = appOnly + shared + '\n' + providersHeader + '\n' + resend + '#\n' + smtp + '\n' + routingHeader + '\n'
  const template = templateOnly + shared + '\n' + providersHeader + '\n' + resend + '#\n' + ses + '#\n' + smtp + '\n' + standaloneProvider
  const expected = templateOnly + shared + '\n' + providersHeader + '\n' + resend + '#\n' + smtp + '\n' + standaloneProvider

  assert.equal(syncSharedEnvExample(source, template), expected)
  assert.equal(syncSharedEnvExample(source, expected), expected)
})

test('replaces a changed provider example without duplicating it', () => {
  const renamedSes = '# Updated SES provider\n# SYSTEM_EMAIL_PROVIDER=aws-ses\n# AWS_SES_REGION=eu-west-1\n'
  const source = appOnly + shared + '\n' + providersHeader + '\n' + resend + '#\n' + renamedSes + '#\n' + smtp + '\n' + routingHeader + '\n'
  const template = templateOnly + shared + '\n' + providersHeader + '\n' + resend + '#\n' + ses + '#\n' + smtp + '\n' + standaloneProvider
  const expected = templateOnly + shared + '\n' + providersHeader + '\n' + resend + '#\n' + renamedSes + '#\n' + smtp + '\n' + standaloneProvider

  assert.equal(syncSharedEnvExample(source, template), expected)
  assert.equal(syncSharedEnvExample(source, expected), expected)
})

test('preserves standalone OpenCode guidance while synchronizing the adjacent shared setting', () => {
  const section = '\n# --- OpenCode ---\n'
  const url = '# OPENCODE_URL=http://localhost:4096\n'
  const sourceGuidance = '# Put Compose values in the repository root .env for starters/docker.\n'
  const standaloneGuidance = '# Compose reads this file at the standalone app root.\n'
  const oldTimeout = '# Old timeout example\n# OPENCODE_REQUEST_TIMEOUT_MS=10000\n'
  const newTimeout = '# New timeout example\n# OPENCODE_REQUEST_TIMEOUT_MS=30000\n'
  const source = appOnly + shared + section + sourceGuidance + url + newTimeout
  const template = templateOnly + shared + section + standaloneGuidance + url + oldTimeout
  const expected = templateOnly + shared + section + standaloneGuidance + url + newTimeout

  assert.equal(syncSharedEnvExample(source, template), expected)
  assert.equal(syncSharedEnvExample(source, expected), expected)
})
