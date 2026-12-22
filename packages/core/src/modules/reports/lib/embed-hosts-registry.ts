import type { ReportEmbedHostDeclaration } from '@open-mercato/shared/modules/reports/embed-hosts'
import { buildEmbedHostList, type EmbedHostSpot } from './embed-spots'

/**
 * Server-side reader of the generated report embed host registry
 * (`reports-embed-hosts.generated.ts`, collected from every module's
 * `extension-points.ts` `reportEmbedHosts`). Mirrors `datasets-registry.ts`:
 * the generated module is imported lazily and tests swap the source.
 */

let overrideDeclarations: readonly ReportEmbedHostDeclaration[] | null = null
let cachedHosts: EmbedHostSpot[] | null = null

/** Test seam: replace the declarations. Pass `null` to fall back to the generated registry. */
export function __setEmbedHostDeclarations(declarations: readonly ReportEmbedHostDeclaration[] | null): void {
  overrideDeclarations = declarations
  cachedHosts = null
}

export type ReportEmbedHostConfigEntry = { moduleId: string; hosts: readonly ReportEmbedHostDeclaration[] }

/**
 * Process-wide registry filled at bootstrap (`bootstrap-registrations.generated.ts`
 * calls `registerReportEmbedHosts`), shared on `globalThis` so in-process API
 * dispatch outside Next (AI / MCP tool runner) sees the same hosts.
 */
const REGISTRY_KEY = '__openMercatoReportEmbedHostRegistry__'

function registeredDeclarations(): readonly ReportEmbedHostDeclaration[] | null {
  return ((globalThis as Record<string, unknown>)[REGISTRY_KEY] as readonly ReportEmbedHostDeclaration[] | undefined) ?? null
}

/** Bootstrap registration of every module's `reportEmbedHosts` (generator plugin `reports.embed-hosts`). */
export function registerReportEmbedHosts(entries: readonly ReportEmbedHostConfigEntry[]): void {
  const all: ReportEmbedHostDeclaration[] = []
  for (const entry of entries ?? []) {
    if (Array.isArray(entry?.hosts)) all.push(...entry.hosts)
  }
  ;(globalThis as Record<string, unknown>)[REGISTRY_KEY] = all
  cachedHosts = null
}

/** Test seam: drop the bootstrap registration. */
export function __resetRegisteredEmbedHosts(): void {
  delete (globalThis as Record<string, unknown>)[REGISTRY_KEY]
  cachedHosts = null
}

async function loadDeclarations(): Promise<readonly ReportEmbedHostDeclaration[]> {
  if (overrideDeclarations) return overrideDeclarations
  const registered = registeredDeclarations()
  if (registered) return registered
  // Fallback for hosts that did not run the bootstrap registrations. The `@/`
  // alias resolves only inside the Next bundle, never in plain Node processes.
  const mod = (await import('@/.mercato/generated/reports-embed-hosts.generated')) as {
    allReportEmbedHosts?: ReportEmbedHostDeclaration[]
  }
  return Array.isArray(mod.allReportEmbedHosts) ? mod.allReportEmbedHosts : []
}

/** Every declared host, normalized. */
export async function listEmbedHosts(): Promise<EmbedHostSpot[]> {
  if (cachedHosts && !overrideDeclarations) return cachedHosts
  const hosts = buildEmbedHostList(await loadDeclarations())
  if (!overrideDeclarations) cachedHosts = hosts
  return hosts
}
