// Usage: node dec.mjs "<SQL returning tenant_id plus columns>"  (needs QA_FALLBACK_KEY in env)
// For every non-null column value: reports which key opens it (vault = tenant's Vault KV key, derived = env fallback
// key derivation, none) and prints the decrypted value. Keys are never printed.
const W = '/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/17205f5d-53c3-48f8-9180-3e53662b6bf0'
const { createRequire } = await import('node:module')
const require = createRequire(W + '/packages/shared/package.json')
const pg = require('pg')
const aes = await import(W + '/packages/shared/dist/lib/encryption/aes.js')
const kms = await import(W + '/packages/shared/dist/lib/encryption/kms.js')
const sql = process.argv[2]
const client = new pg.Client({ connectionString: 'postgres://qa:qa@localhost:55481/kms3d' })
await client.connect()
const { rows } = await client.query(sql)
const derivedSvc = process.env.QA_FALLBACK_KEY ? kms.createDerivedKeyKmsService(process.env.QA_FALLBACK_KEY) : null
const vaultCache = new Map()
async function vaultKey(tenantId) {
  if (vaultCache.has(tenantId)) return vaultCache.get(tenantId)
  const res = await fetch(`http://localhost:58251/v1/secret/data/tenant_key_${tenantId}`, { headers: { 'X-Vault-Token': process.env.QA_VAULT_ROOT }, signal: AbortSignal.timeout(3000) }).catch(() => ({ ok: false }))
  const body = res.ok ? await res.json() : null
  const key = body?.data?.data?.key ?? null
  vaultCache.set(tenantId, key)
  return key
}
for (const row of rows) {
  const tenantId = row.tenant_id
  const vk = tenantId ? await vaultKey(tenantId) : null
  const dk = tenantId && derivedSvc ? (await derivedSvc.getTenantDek(tenantId))?.key ?? null : null
  const out = { tenant_id: tenantId, vaultKeyExists: Boolean(vk) }
  for (const [col, val] of Object.entries(row)) {
    if (col === 'tenant_id' || val === null || val === undefined) continue
    const s = typeof val === 'string' ? val : JSON.stringify(val)
    if (!aes.isEncryptedPayloadShape(s)) { out[col] = { stored: 'PLAINTEXT_OR_NON_ENVELOPE', value: s.slice(0, 80) }; continue }
    const byVault = vk ? aes.decryptWithAesGcm(s, vk) : null
    const byDerived = dk ? aes.decryptWithAesGcm(s, dk) : null
    const plain = byVault ?? byDerived
    let inner
    try { const parsed = plain ? JSON.parse(plain) : null; const blob = parsed?.__om_encrypted_credentials_blob_v1; if (blob) { const iv = vk ? aes.decryptWithAesGcm(blob, vk) : null; const id = dk ? aes.decryptWithAesGcm(blob, dk) : null; inner = { innerOpensWith: iv !== null ? "vault" : id !== null ? "derived" : "none", innerFields: Object.keys(JSON.parse(iv ?? id ?? "{}")) } } } catch {}
    out[col] = { stored: 'ENVELOPE', opensWith: byVault !== null ? 'vault' : byDerived !== null ? 'derived' : 'none', value: (byVault ?? byDerived ?? '').slice(0, 80), ciphertextPrefix: s.slice(0, 16) }
    if (inner) { out[col].value = "(credentials blob)"; Object.assign(out[col], inner) }
  }
  console.log(JSON.stringify(out))
}
await client.end()
