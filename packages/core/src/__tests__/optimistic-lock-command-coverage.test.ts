import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { assertGuardAllowlist } from '../../../../scripts/lib/guard-allowlist.cjs'

/**
 * Command-layer optimistic-lock coverage guard (record_locks decision map).
 *
 * Scans EVERY workspace package for direct `enforceCommandOptimisticLock(` call
 * sites and asserts each file is either:
 *   (a) migrated to the async DI-aware seam `enforceCommandOptimisticLockWithGuards`
 *       (so the optional enterprise `record_locks` guard is awaited — i.e. the
 *       site's record_locks decision is "enabled"), OR
 *   (b) present in the explicit COMMAND_GUARD_ALLOWLIST below with a concrete
 *       record_locks decision (OSS-only / exempt, or "migrated in Part B").
 *
 * Phase 6b parts A and B migrated every "enabled" command site (core AND the
 * `checkout` / `webhooks` packages) to the async seam, so those files dropped
 * out of this scan naturally. What remains in the allowlist is, by construction,
 * only the intentional OSS-only / exempt sites.
 *
 * A NEW direct `enforceCommandOptimisticLock(` site that is neither migrated nor
 * allowlisted fails this test — it must carry a record_locks decision.
 */

// Repo-relative paths (POSIX separators) → concrete record_locks decision. Every
// "enabled" site was migrated to `enforceCommandOptimisticLockWithGuards` and
// therefore no longer appears here. The entries below are intentional OSS-only /
// exempt sites (the OSS `updated_at` floor still runs via the synchronous helper).
const COMMAND_GUARD_CEILING = 37
const COMMAND_GUARD_ALLOWLIST: Record<string, { reason: string; issue?: string }> = {
  // OSS-only / exempt — record_locks intentionally not engaged; the OSS floor
  // (synchronous `enforceCommandOptimisticLock`) still guards concurrent edits.
  'packages/core/src/modules/auth/api/sidebar/preferences/route.ts': {
    reason: 'OSS-only / exempt — sidebar preferences are a per-user (and per-role variant) single-owner preference, not a shared collaborative-edit surface; the OSS floor covers the same-user/admin two-tab race.',
  },
  'packages/core/src/modules/perspectives/services/perspectiveService.ts': {
    reason: 'OSS-only / exempt — saveUserPerspective mutates a perspective filtered by the calling user (strictly per-owner personal views, never cross-user); it is a pure em+cache lib service with no awilix request container to drive the enterprise guard. OSS floor retained.',
  },
  // OSS-only — sites added on `develop` after the Phase 6b record_locks migration
  // (they ship without this branch's guard, so develop CI did not flag them). The
  // synchronous OSS `updated_at` floor guards concurrent edits on each. They are
  // admin/config surfaces, not collaborative merge-dialog targets; promoting any
  // to the enterprise `enforceCommandOptimisticLockWithGuards` seam is a follow-up.
  'packages/core/src/modules/customer_accounts/api/admin/roles/[id]/acl.ts': {
    reason: 'OSS-only — portal-customer role ACL admin edit; OSS floor guards the concurrent admin two-tab race. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/directory/api/organization-branding/route.ts': {
    reason: 'OSS-only — organization branding is single-owner admin config (directory.organization); OSS floor guards concurrent edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/entities/api/encryption.ts': {
    reason: 'OSS-only — per-entity encryption-map admin config; OSS floor guards concurrent edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/entities/api/definitions.batch.ts': {
    reason: 'OSS-only — entity field-definition batch save is an admin schema-config surface (issue #3152) guarded by an aggregate updated_at version, not a per-row record; the OSS floor guards the two-tab schema-edit race. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/entities/api/definitions.ts': {
    reason: 'OSS-only — deleting a field definition checks the admin schema aggregate version used by batch save, so a stale draft cannot delete a field after another part of the schema changed. The existing per-definition mutation guard still runs.',
  },
  'packages/core/src/modules/integrations/api/[id]/credentials/route.ts': {
    reason: 'OSS-only — integration credentials are single-admin config keyed by bundle id (integrations.integration); OSS floor guards concurrent admin edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/integrations/api/[id]/state/route.ts': {
    reason: 'OSS-only — integration enable/disable is a single-admin toggle (integrations.integration); OSS floor guards concurrent admin edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/integrations/api/[id]/version/route.ts': {
    reason: 'OSS-only — integration version admin endpoint (integrations.integration); OSS floor guards concurrent admin edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/planner/commands/availability-date-specific.ts': {
    reason: 'OSS-only — date-specific availability rule edit; OSS floor guards concurrent edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/currencies/api/fetch-configs/route.ts': {
    reason: 'OSS-only — currency fetch-config admin settings added on develop; OSS floor guards concurrent admin edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/configs/api/date-locale/route.ts': {
    reason: 'OSS-only — tenant date/locale settings (configs.date_locale) are a single module_configs row edited by admins; the OSS floor guards the two-tab admin race. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/feature_toggles/commands/global.ts': {
    reason: 'OSS-only — global feature-toggle command (feature_toggles.global), instance-level admin config added on develop; OSS floor guards concurrent edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/planner/commands/availability-weekly.ts': {
    reason: 'OSS-only — weekly availability rule-set edit (sibling of the allowlisted availability-date-specific site) added on develop; OSS floor guards concurrent edits. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/messages/api/[id]/route.ts': {
    reason: 'OSS-only — draft update/send (PATCH) + delete (DELETE) of messages.message enforce the synchronous OSS updated_at floor in the hand-written route (no makeCrudRoute decorator); the 409 surfaces on the shared conflict banner (#3260). Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/workflows/api/tasks/[id]/reassign/route.ts': {
    reason: 'OSS-only — task reassignment is an administrative one-shot move of ownership (workflows.user_task), gated on `workflows.tasks.reassign` and already refused for a terminal task; `UserTask` is not in the curated editable-entity list and the coverage guard only matches PUT/PATCH/DELETE, so the synchronous OSS floor is what makes the stale-modal race a structured 409 at all. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/messages/commands/actions.ts': {
    reason: 'OSS-only — message action execute (messages.message) enforces the synchronous OSS updated_at floor before the terminal-action claim; the action also has its own actionTaken idempotency guard. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/messages/commands/messages.ts': {
    reason: 'OSS-only — draft update repeats the route’s updated_at check against the row locked for the write. Enterprise record_locks migration deferred with the route.',
    issue: '#12237',
  },
  // agent_orchestrator (enterprise) — terminal one-shot state transitions, not
  // collaborative merge-dialog edit surfaces; the synchronous updated_at floor
  // guards the stale-modal race on each. Promoting them to the
  // enforceCommandOptimisticLockWithGuards seam is a follow-up.
  'packages/enterprise/src/modules/agent_orchestrator/commands/corrections.ts': {
    reason: 'Exempt — evalCases.approve is a one-shot draft→approved transition guarded on updated_at (re-approve is idempotent, non-draft rejects with 409); the sync floor covers the stale-modal race. record_locks seam migration deferred.',
    issue: '#12237',
  },
  'packages/enterprise/src/modules/agent_orchestrator/commands/dispose.ts': {
    reason: 'Exempt — proposal dispose guards the HUMAN dispose path on updated_at only (the auto/threshold path holds no client token and cannot race a stale modal); pending→terminal is a one-shot transition with an idempotent same-verdict re-dispose. record_locks seam migration deferred.',
    issue: '#12237',
  },
  'packages/enterprise/src/modules/agent_orchestrator/commands/grants.ts': {
    reason: 'Exempt — delegation-grant revoke guards updated_at against the caller-supplied expectedUpdatedAt (re-revoke is idempotent, gone-record maps to structured 409); a one-shot revocation, not a collaborative edit surface. record_locks seam migration deferred.',
    issue: '#12237',
  },
  'packages/enterprise/src/modules/agent_orchestrator/commands/traceCapture.ts': {
    reason: 'Exempt — trace capture policy update writes one tenant-scoped module_configs row guarded on its updated_at; a single-admin settings form, not a collaborative merge-dialog target, so the sync floor covers the stale-form race. record_locks seam migration deferred.',
    issue: '#12237',
  },
  'packages/enterprise/src/modules/agent_orchestrator/commands/otelExport.ts': {
    reason: 'Exempt — OTel export settings update writes one tenant-scoped module_configs row guarded on its updated_at; a single-admin settings form, not a collaborative merge-dialog target, so the sync floor covers the stale-form race. record_locks seam migration deferred.',
    issue: '#12237',
  },
  'packages/enterprise/src/modules/agent_orchestrator/lib/pricing/discrepancies.ts': {
    reason: 'Exempt — a per-organization accept/dismiss/reopen decision on a price-source discrepancy, guarded on the review row (or global row) updated_at; a single-admin triage action, not a collaborative merge-dialog target, so the sync floor covers the stale-drawer race. record_locks seam migration deferred.',
    issue: '#12237',
  },
  'packages/enterprise/src/modules/agent_orchestrator/api/agents/[id]/settings/route.ts': {
    reason: 'Exempt — per-agent icon setting write guards the AgentSetting row on its own updated_at only when a row already exists (first write has nothing to conflict with); a single-admin cosmetic config surface, not a collaborative merge-dialog target, so the sync floor covers the stale-form race. record_locks seam migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/devices/api/deviceOps.ts': {
    reason: 'OSS-only — user-device rename/deactivate mutates a per-owner device row (devices.user_device), not a shared collaborative-edit surface; the OSS floor covers the same-user two-tab race. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/core/src/modules/notifications/api/types/route.ts': {
    reason: 'OSS-only — per-tenant notification-type override (notifications.settings) is single-admin tenant config edited from the Notification Delivery settings table, not a collaborative merge-dialog target; the OSS floor 409s the concurrent admin two-tab race (the PATCH replaces the whole channels array). Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/customer-groups/src/modules/customer_groups/api/customer-groups/[id]/terms/route.ts': {
    reason: 'OSS-only — commercial terms is a strict 1:1 sub-resource of a group (customer_groups:customer_group_terms) with no list/pagination use case, so it is a hand-written PUT route (no makeCrudRoute decorator) rather than a CRUD-factory route; the synchronous OSS updated_at floor guards the concurrent edit race. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/enterprise/src/modules/record_locks/api/settings/route.ts': {
    reason: 'Exempt — record-lock settings write one tenant-scoped module_configs row guarded on its updated_at inside the per-tenant save transaction. The sync floor covers stale settings saves without invoking the record-lock guard on its own configuration.',
    issue: '#3889',
  },
  // cart (Release 4) — every `/api/cart/current/*` mutating route locks the CART
  // aggregate (`resourceKind: 'cart.cart'`, §8.1), which a single buyer's own
  // token addresses, never a shared record multiple STAFF users edit through an
  // admin merge-dialog UI; the OSS `updated_at` floor already guards the real
  // concurrency case here (two tabs/devices racing on the same cart token).
  // Enterprise record_locks migration deferred.
  'packages/cart/src/modules/cart/api/current/lines/route.ts': {
    reason: 'OSS-only — cart.lines.add locks the CART aggregate, addressed by a single buyer token, not a staff collaborative-edit surface. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/cart/src/modules/cart/api/current/lines/[lineId]/route.ts': {
    reason: 'OSS-only — cart.lines.update/.remove lock the CART aggregate, addressed by a single buyer token, not a staff collaborative-edit surface. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/cart/src/modules/cart/api/current/lines/bulk/route.ts': {
    reason: 'OSS-only — cart.lines.bulkAdd locks the CART aggregate, addressed by a single buyer token, not a staff collaborative-edit surface. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/cart/src/modules/cart/api/current/promotions/route.ts': {
    reason: 'OSS-only — cart.promotions.apply locks the CART aggregate, addressed by a single buyer token, not a staff collaborative-edit surface. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/cart/src/modules/cart/api/current/promotions/[id]/route.ts': {
    reason: 'OSS-only — cart.promotions.remove locks the CART aggregate, addressed by a single buyer token, not a staff collaborative-edit surface. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/cart/src/modules/cart/api/current/merge/route.ts': {
    reason: 'OSS-only — cart.merge locks the TARGET cart aggregate, addressed by the buyer\'s own session token, not a staff collaborative-edit surface. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
  'packages/cart/src/modules/cart/api/current/undo-merge/route.ts': {
    reason: 'OSS-only — cart.mergeUndo locks the cart aggregate, addressed by the buyer\'s own session token, not a staff collaborative-edit surface. Enterprise record_locks migration deferred.',
    issue: '#12237',
  },
}

// `enforceCommandOptimisticLock(` but NOT `enforceCommandOptimisticLockWithGuards(`.
const DIRECT_HELPER_CALL = /enforceCommandOptimisticLock\s*\(/
const ASYNC_SEAM_CALL = /enforceCommandOptimisticLockWithGuards\s*\(/

// The helper definition file itself declares both symbols — never a call site.
const HELPER_DEFINITION_SUFFIX = `${sep}crud${sep}optimistic-lock-command.ts`

const packagesRoot = join(__dirname, '..', '..', '..')

function collectSourceFiles(dir: string, acc: string[]): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    const full = join(dir, name)
    let stat
    try {
      stat = statSync(full)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      if (
        name === 'node_modules'
        || name === '__tests__'
        || name === '__integration__'
        || name === 'generated'
        || name === 'dist'
      ) continue
      collectSourceFiles(full, acc)
    } else if (
      (name.endsWith('.ts') || name.endsWith('.tsx'))
      && !name.endsWith('.test.ts')
      && !name.endsWith('.test.tsx')
      && !name.endsWith('.spec.ts')
    ) {
      acc.push(full)
    }
  }
}

function toRepoRelative(full: string): string {
  // packagesRoot points at `packages/`; build a repo-relative POSIX path.
  return join('packages', relative(packagesRoot, full)).split(sep).join('/')
}

describe('optimistic-lock-command-coverage: command-layer guard', () => {
  const files: string[] = []
  collectSourceFiles(packagesRoot, files)

  const directCallSites: string[] = []
  for (const full of files) {
    if (full.endsWith(HELPER_DEFINITION_SUFFIX)) continue
    const source = readFileSync(full, 'utf8')
    if (DIRECT_HELPER_CALL.test(source)) directCallSites.push(full)
  }

  it('discovered workspace source files to scan', () => {
    expect(files.length).toBeGreaterThan(100)
  })

  it('confirms the async seam is actually adopted by migrated core command sites', () => {
    // After Phase 6b part A, the "enabled" core sites no longer call the sync
    // helper directly (they call the async seam), so this guard would be hollow
    // if the seam were never adopted. Assert several known-migrated files use it.
    const migratedSamples = [
      'packages/core/src/modules/business_rules/api/rules/route.ts',
      'packages/core/src/modules/dictionaries/api/[dictionaryId]/route.ts',
      'packages/core/src/modules/entities/api/records.ts',
      'packages/core/src/modules/feature_toggles/api/overrides/route.ts',
      'packages/core/src/modules/auth/api/roles/acl/route.ts',
      'packages/core/src/modules/staff/commands/job-histories.ts',
      'packages/core/src/modules/inbox_ops/api/settings/route.ts',
    ]
    const missing: string[] = []
    for (const rel of migratedSamples) {
      const full = join(packagesRoot, rel.replace(/^packages\//, ''))
      let source: string
      try {
        source = readFileSync(full, 'utf8')
      } catch {
        missing.push(`${rel} (not found)`)
        continue
      }
      if (!ASYNC_SEAM_CALL.test(source)) missing.push(rel)
      if (DIRECT_HELPER_CALL.test(source)) missing.push(`${rel} (still calls sync helper)`)
    }
    expect(missing).toEqual([])
  })

  it('every direct enforceCommandOptimisticLock site is allowlisted with a record_locks decision', () => {
    const violations: string[] = []
    for (const full of directCallSites) {
      const rel = toRepoRelative(full)
      if (rel in COMMAND_GUARD_ALLOWLIST) continue
      violations.push(rel)
    }
    expect(violations).toEqual([])
  })

  it('allowlist has no stale entries (every entry still has a direct call site)', () => {
    const liveRelPaths = new Set(directCallSites.map(toRepoRelative))
    const stale = Object.keys(COMMAND_GUARD_ALLOWLIST).filter((rel) => !liveRelPaths.has(rel))
    expect(stale).toEqual([])
  })

  it('keeps command exemptions within their ceiling and tracks deferred decisions', () => {
    assertGuardAllowlist('COMMAND_GUARD_ALLOWLIST', COMMAND_GUARD_CEILING, Object.entries(COMMAND_GUARD_ALLOWLIST))
    for (const rel of Object.keys(COMMAND_GUARD_ALLOWLIST)) {
      expect(rel).toMatch(/^packages\//)
    }
  })
})
