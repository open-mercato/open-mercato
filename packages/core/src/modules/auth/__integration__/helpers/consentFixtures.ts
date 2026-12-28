import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { installNextSubpathResolveHook } from '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import type { ConsentLogService } from '../../lib/consentLogService'

let bootstrapPromise: Promise<unknown> | null = null

function seedEnvFromAppDotEnv(keys: string[]): void {
  const envPath = path.join(resolveAppRoot(), '.env')
  let content: string
  try {
    content = readFileSync(envPath, 'utf8')
  } catch {
    return
  }
  for (const key of keys) {
    if (process.env[key]) continue
    const match = content.match(new RegExp(`^${key}=(.+)$`, 'm'))
    if (match?.[1]?.trim()) {
      process.env[key] = match[1].trim()
    }
  }
}

export async function ensureAppBootstrapped(): Promise<void> {
  if (!bootstrapPromise) {
    seedEnvFromAppDotEnv([
      'TENANT_DATA_ENCRYPTION',
      'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
      'TENANT_DATA_ENCRYPTION_KEY',
      'CONSENT_INTEGRITY_SECRET',
    ])
    installNextSubpathResolveHook()
    bootstrapPromise = bootstrapFromAppRoot(resolveAppRoot())
  }
  await bootstrapPromise
}

export async function withConsentLogService<T>(
  fn: (service: ConsentLogService) => Promise<T>,
): Promise<T> {
  await ensureAppBootstrapped()
  const { createRequestContainer } = await importFromAppRuntime<{
    createRequestContainer: () => Promise<{ resolve: <R>(key: string) => R }>
  }>('@open-mercato/shared/lib/di/container')
  const container = await createRequestContainer()
  const service = container.resolve<ConsentLogService>('consentLogService')
  return fn(service)
}

export async function cleanupConsentDataForUser(
  userId: string | null,
  subjectRefs: string[] = [],
): Promise<void> {
  if (!userId && subjectRefs.length === 0) return
  await withClient(async (client) => {
    const refs = new Set<string>(subjectRefs.filter(Boolean))
    if (userId) {
      // Collect any consent_events via subject_ref if still present, or caller-supplied refs.
      const subjectRows = await client.query<{ id: string }>(
        'select id from consent_subjects where user_id = $1',
        [userId],
      )
      if (subjectRows.rows.length > 0) {
        await client.query('delete from consent_subjects where user_id = $1', [userId])
      }
      await client.query('delete from user_consents where user_id = $1', [userId])
    }
    if (refs.size > 0) {
      await client.query('delete from consent_events where subject_ref = any($1::text[])', [Array.from(refs)])
    }
  }).catch(() => undefined)
}

export async function runMercatoCli(
  args: string[],
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const appRoot = resolveAppRoot()
  const cliScript = path.join(appRoot, 'scripts', 'mercato-cli.mjs')
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliScript, ...args], {
      cwd: appRoot,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

export function uniqueStamp(): string {
  return `${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
}
