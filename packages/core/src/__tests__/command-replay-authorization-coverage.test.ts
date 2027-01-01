import { existsSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import fg from 'fast-glob'
import ts from 'typescript-js'
import { assertExemptionCount, assertGuardAllowlist } from '../../../../scripts/lib/guard-allowlist.cjs'

/**
 * TypeScript-AST CI guard for CommandHandler.replayAuthorization coverage,
 * declared ACL feature existence, and two-way route <-> command parity.
 *
 * Spec: .ai/specs/2026-12-26-audit-replay-authorization.md
 */

const repoRoot = resolve(__dirname, '../../../..')

const SOURCE_GLOB = '{apps/mercato,packages/*,packages/create-app/template}/src/**/*.{ts,tsx,mts,cts}'
const SOURCE_IGNORE = [
  '**/{__tests__,__integration__,__fixtures__,__bdd__,fixtures,migrations,generated,node_modules,dist,.mercato}/**',
  '**/*.{test,spec,generated,d}.{ts,tsx,mts,cts}',
]

const COVERAGE_CEILING = 0
const ACL_CEILING = 0
const CUSTOM_POLICY_CEILING = 8
const CORE_PARITY_ALLOWLIST_CEILING = 14
const NON_CORE_PARITY_ALLOWLIST_CEILING = 0
const MULTI_ROUTE_OR_CEILING = 25
const ROUTELESS_COMMAND_CEILING = 14
const UNRESOLVED_API_COMMAND_BUS_DISPATCH_CEILING = 17

type FeatureGroups = readonly (readonly string[])[]

type ParsedPolicy =
  | { kind: 'deny' }
  | { kind: 'custom' }
  | { kind: 'unresolved'; reason: string }
  | {
      kind: 'declarative'
      requireSuperAdmin: boolean
      tenantWide: boolean
      hasResolveScope: boolean
      features?: FeatureGroups
      selfUndoFeatures?: FeatureGroups
      undoFeatures?: FeatureGroups
      redoFeatures?: FeatureGroups
      errors: string[]
    }

type ParsedCommand = {
  id: string
  file: string
  line: number
  isExplicitFalse: boolean
  hasUndo: boolean
  hasRedo: boolean
  isUndoableCandidate: boolean
  hasAuthorizeReplay: boolean
  policy: ParsedPolicy | null
}

type RouteMethodMeta = {
  features: string[] | null
  requireAuth?: boolean
}

type MakeCrudLink = {
  file: string
  action: 'create' | 'update' | 'delete'
  commandId: string
  meta: Record<string, RouteMethodMeta>
}

type CustomSourceKind =
  | 'route'
  | 'public-route'
  | 'dynamic-route'
  | 'stricter-route'
  | 'route-helper'
  | 'non-route'
  | 'indirect-dispatcher'

type CustomSourceEntry = {
  path: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  kind: CustomSourceKind
  action?: 'create' | 'update' | 'delete'
  companionDeletePath?: string
  companionCreatePath?: string
  splitDeleteFeatures?: readonly string[]
  expectDeny?: true
}

function hasHttpRouteSource(entries: readonly CustomSourceEntry[]): boolean {
  return entries.some((entry) => entry.kind === 'route' || entry.kind === 'public-route' || entry.kind === 'dynamic-route' || entry.kind === 'stricter-route')
}

type RoutelessExpectation = {
  requiresAuthorizeReplay?: true
  policy:
    | { kind: 'deny' }
    | { kind: 'declarative'; features: FeatureGroups }
}

/**
 * Strict-delete create commands where undo unconditionally requires the delete
 * feature even on self-undo (no selfUndoFeatures override).
 */
const STRICT_DELETE_CREATE_COMMANDS = new Set([
  'auth.users.create',
  'documents.document.create',
  'documents.document.instantiate',
  'documents.document.duplicate',
])

/**
 * Bounded allowlist of undoable commands permitted to declare `{ custom: true }`
 * replayAuthorization. Every entry MUST declare an `authorizeReplay` hook.
 */
const CUSTOM_POLICY_ALLOWLIST: ReadonlyArray<[string, { reason: string }]> = [
  ['access_scopes.record_assignments.create', { reason: 'Dynamic-auth record assignment; the required features come from the record type binding and authorizeReplay enforces them on the record' }],
  ['access_scopes.record_assignments.delete', { reason: 'Dynamic-auth record assignment; the required features come from the record type binding and authorizeReplay enforces them on the record' }],
  ['auth.users.update', { reason: 'Supports both self-profile updates and admin auth.users.edit; authorizeReplay enforces target-aware access' }],
  ['planner.availability.create', { reason: 'Dynamic-auth availability write; authorizeReplay enforces assertAvailabilityWriteAccess' }],
  ['planner.availability.date-specific.replace', { reason: 'Dynamic-auth date-specific availability write; authorizeReplay enforces assertAvailabilityWriteAccess' }],
  ['planner.availability.delete', { reason: 'Dynamic-auth availability delete; authorizeReplay enforces assertAvailabilityWriteAccess' }],
  ['planner.availability.update', { reason: 'Dynamic-auth availability update; authorizeReplay enforces assertAvailabilityWriteAccess' }],
  ['planner.availability.weekly.replace', { reason: 'Dynamic-auth weekly availability write; authorizeReplay enforces assertAvailabilityWriteAccess' }],
]

const CUSTOM_POLICY_SET = new Set(CUSTOM_POLICY_ALLOWLIST.map(([commandId]) => commandId))

/**
 * Bounded allowlist of `/api/` files with genuinely dynamic `commandBus.execute(...)`
 * calls whose command ID cannot be statically resolved from AST.
 */
const UNRESOLVED_API_COMMAND_BUS_DISPATCH_ALLOWLIST: ReadonlyArray<[string, { reason: string; expectedCalls?: number }]> = [
  [
    'apps/mercato/src/modules/example/api/command-recovery-fixture/route.ts',
    {
      reason: 'QA command-recovery fixture dynamically dispatches fixture command IDs; undoable command is registered in CUSTOM_ROUTE_SOURCE_INVENTORY',
      expectedCalls: 2,
    },
  ],
  [
    'packages/core/src/modules/audit_logs/api/audit-logs/actions/redo/route.ts',
    {
      reason: 'Audit log redo endpoint dynamically replays log.commandId through the commandBus replay authorization gate',
    },
  ],
  [
    'packages/core/src/modules/business_rules/api/write.ts',
    {
      reason: 'Shared business_rules write helper taking commandId parameter; all 9 concrete routes are parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/core/src/modules/messages/api/[id]/conversation/archive/route.ts',
    {
      reason: 'Shared helper runConversationArchiveMutation dispatches non-undoable messages.conversation.{archive,unarchive}_for_actor via commandId parameter',
    },
  ],
  [
    'packages/core/src/modules/messages/api/[id]/conversation/read/route.ts',
    {
      reason: 'Shared helper runConversationReadMutation dispatches non-undoable messages.conversation.mark_{read,unread}_for_actor via commandId parameter',
    },
  ],
  [
    'packages/core/src/modules/staff/api/timesheets/tags/entry-assignments/route.ts',
    {
      reason: 'Shared helper dispatches staff.timesheets.tags.{assign,unassign}_entry via commandId parameter; both commands are parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/core/src/modules/staff/api/timesheets/tags/task-assignments/route.ts',
    {
      reason: 'Shared helper dispatches staff.timesheets.tags.{assign,unassign}_task via commandId parameter; both commands are parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/core/src/modules/wms/api/inventory/helpers.ts',
    {
      reason: 'Shared WMS inventory action helper taking options.commandId for non-undoable inventory adjustment commands',
    },
  ],
  [
    'packages/create-app/template/src/modules/example/api/command-recovery-fixture/route.ts',
    {
      reason: 'Create-app template mirror of example/api/command-recovery-fixture/route.ts dynamically dispatching fixture command IDs',
      expectedCalls: 2,
    },
  ],
  [
    'packages/documents/src/modules/documents/api/[id]/archive/route.ts',
    {
      reason: 'Shared helper runDocumentLifecycleRoute dispatches documents.document.{archive,unarchive} via commandId parameter; both routes are parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/documents/src/modules/documents/api/[id]/favorite/route.ts',
    {
      reason: 'Shared helper runFavoriteToggle dispatches non-undoable documents.favorite.{create,delete} via commandId parameter',
    },
  ],
  [
    'packages/documents/src/modules/documents/api/[id]/watch/route.ts',
    {
      reason: 'Shared helper runWatchToggle dispatches non-undoable documents.watch.{create,delete} via commandId parameter',
    },
  ],
  [
    'packages/enterprise/src/modules/access_scopes/api/field-policies/route.ts',
    {
      reason: 'Shared helper dispatches access_scopes.field_policies.{update,delete} via commandId parameter; every command is parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/enterprise/src/modules/access_scopes/api/record-assignments/route.ts',
    {
      reason: 'Shared helper dispatches access_scopes.record_assignments.{create,delete} via commandId parameter; every command is parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/enterprise/src/modules/access_scopes/api/record-shares/route.ts',
    {
      reason: 'Shared helper dispatches access_scopes.record_shares.{create,update,delete} via commandId parameter; every command is parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/enterprise/src/modules/access_scopes/api/reporting-lines/route.ts',
    {
      reason: 'Shared helper dispatches access_scopes.reporting_lines.{set,clear} via commandId parameter; every command is parity-checked in CUSTOM_ROUTE_SOURCE_INVENTORY',
    },
  ],
  [
    'packages/enterprise/src/modules/security/api/sudo/_shared.ts',
    {
      reason: 'Shared helper executeSudoConfigMutation dispatches non-undoable security.sudo.config.{create,update,delete} (all declaring { deny: true }) via commandId parameter',
    },
  ],
]

/**
 * Bounded allowlist of undoable commands permitted to declare OR-of-ANDs feature
 * requirements. Every entry MUST declare an `authorizeReplay` hook enforcing the
 * narrower per-record / per-source rule, and every declared OR branch MUST be
 * explicitly pinned in `allowedGroups`.
 */
const MULTI_ROUTE_OR_ALLOWLIST: ReadonlyArray<[string, { reason: string; allowedGroups: FeatureGroups }]> = [
  [
    'customers.activities.create',
    {
      reason: 'Deprecated bridge reusing customers.interactions authorizeReplay to restrict customers.activities.manage to adapter:activity records',
      allowedGroups: [['customers.interactions.manage'], ['customers.activities.manage']],
    },
  ],
  [
    'customers.activities.delete',
    {
      reason: 'Deprecated bridge reusing customers.interactions authorizeReplay to restrict customers.activities.manage to adapter:activity records',
      allowedGroups: [['customers.interactions.manage'], ['customers.activities.manage']],
    },
  ],
  [
    'customers.activities.update',
    {
      reason: 'Deprecated bridge reusing customers.interactions authorizeReplay to restrict customers.activities.manage to adapter:activity records',
      allowedGroups: [['customers.interactions.manage'], ['customers.activities.manage']],
    },
  ],
  [
    'customers.interactions.create',
    {
      reason: 'Multi-route (interactions/todos/activities/inbox-actions); authorizeReplay restricts activities.manage & inbox_ops.replies.send to matching source/author',
      allowedGroups: [['customers.interactions.manage'], ['customers.activities.manage'], ['inbox_ops.replies.send']],
    },
  ],
  [
    'customers.interactions.delete',
    {
      reason: 'Multi-route (interactions/todos/activities); authorizeReplay restricts activities.manage to adapter:activity non-task records',
      allowedGroups: [['customers.interactions.manage'], ['customers.activities.manage']],
    },
  ],
  [
    'customers.interactions.update',
    {
      reason: 'Multi-route (interactions/todos/activities/visibility); authorizeReplay restricts activities.manage to adapter:activity and email.compose to author visibility-only edits',
      allowedGroups: [['customers.interactions.manage'], ['customers.activities.manage'], ['customers.email.compose']],
    },
  ],
  [
    'customers.labels.assign',
    {
      reason: 'Target-kind dependent (company vs person); authorizeReplay resolves live CustomerEntity.kind and enforces matching manage feature + label ownership',
      allowedGroups: [['customers.companies.manage'], ['customers.people.manage']],
    },
  ],
  [
    'customers.labels.unassign',
    {
      reason: 'Target-kind dependent (company vs person); authorizeReplay resolves live CustomerEntity.kind and enforces matching manage feature + label ownership',
      allowedGroups: [['customers.companies.manage'], ['customers.people.manage']],
    },
  ],
  [
    'devices.user_devices.deactivate',
    {
      reason: 'Self-service (devices.manage) vs admin (devices.admin); authorizeReplay requires devices.admin for non-self targets',
      allowedGroups: [['devices.manage'], ['devices.admin']],
    },
  ],
  [
    'devices.user_devices.register',
    {
      reason: 'Self-service (devices.manage) vs admin (devices.admin); authorizeReplay requires devices.admin for non-self targets',
      allowedGroups: [['devices.manage'], ['devices.admin']],
    },
  ],
  [
    'devices.user_devices.update',
    {
      reason: 'Self-service (devices.manage) vs admin (devices.admin); authorizeReplay requires devices.admin for non-self targets',
      allowedGroups: [['devices.manage'], ['devices.admin']],
    },
  ],
  [
    'sales.document-addresses.create',
    {
      reason: 'Target documentKind dependent (order vs quote); authorizeReplay enforces matching sales.{orders,quotes}.manage',
      allowedGroups: [['sales.orders.manage'], ['sales.quotes.manage']],
    },
  ],
  [
    'sales.document-addresses.delete',
    {
      reason: 'Target documentKind dependent (order vs quote); authorizeReplay enforces matching sales.{orders,quotes}.manage',
      allowedGroups: [['sales.orders.manage'], ['sales.quotes.manage']],
    },
  ],
  [
    'sales.document-addresses.update',
    {
      reason: 'Target documentKind dependent (order vs quote); authorizeReplay enforces matching sales.{orders,quotes}.manage',
      allowedGroups: [['sales.orders.manage'], ['sales.quotes.manage']],
    },
  ],
  [
    'sales.notes.create',
    {
      reason: 'Target contextType dependent (order/quote/invoice/credit_memo); authorizeReplay enforces matching sales.<kind>.manage',
      allowedGroups: [
        ['sales.orders.manage'],
        ['sales.quotes.manage'],
        ['sales.invoices.manage'],
        ['sales.credit_memos.manage'],
      ],
    },
  ],
  [
    'sales.notes.delete',
    {
      reason: 'Target contextType dependent (order/quote/invoice/credit_memo); authorizeReplay enforces matching sales.<kind>.manage',
      allowedGroups: [
        ['sales.orders.manage'],
        ['sales.quotes.manage'],
        ['sales.invoices.manage'],
        ['sales.credit_memos.manage'],
      ],
    },
  ],
  [
    'sales.notes.update',
    {
      reason: 'Target contextType dependent (order/quote/invoice/credit_memo); authorizeReplay enforces matching sales.<kind>.manage',
      allowedGroups: [
        ['sales.orders.manage'],
        ['sales.quotes.manage'],
        ['sales.invoices.manage'],
        ['sales.credit_memos.manage'],
      ],
    },
  ],
  [
    'staff.leave-requests.create',
    {
      reason: 'Manager vs self-service leave request; authorizeReplay enforces staff.leave_requests.manage or own memberId',
      allowedGroups: [
        ['staff.leave_requests.manage'],
        ['staff.leave_requests.send'],
        ['staff.my_leave_requests.send'],
      ],
    },
  ],
  [
    'staff.leave-requests.delete',
    {
      reason: 'Manager vs self-service leave request; authorizeReplay enforces staff.leave_requests.manage or own memberId',
      allowedGroups: [
        ['staff.leave_requests.manage'],
        ['staff.leave_requests.send'],
        ['staff.my_leave_requests.send'],
      ],
    },
  ],
  [
    'staff.leave-requests.update',
    {
      reason: 'Manager vs self-service leave request; authorizeReplay enforces staff.leave_requests.manage or own memberId',
      allowedGroups: [
        ['staff.leave_requests.manage'],
        ['staff.leave_requests.send'],
        ['staff.my_leave_requests.send'],
      ],
    },
  ],
  [
    'staff.team-members.create',
    {
      reason: 'Multi-route (team-members + team-members/self); authorizeReplay enforces staff.manage_team or self-profile creation',
      allowedGroups: [['staff.manage_team'], ['staff.leave_requests.send']],
    },
  ],
  [
    'staff.timesheets.time_entries.create',
    {
      reason: 'Own vs all time entries; authorizeReplay enforces staff.timesheets.manage_all or owner + project access',
      allowedGroups: [['staff.timesheets.manage_own'], ['staff.timesheets.manage_all']],
    },
  ],
  [
    'staff.timesheets.time_entries.delete',
    {
      reason: 'Own vs all time entries; authorizeReplay enforces staff.timesheets.manage_all or owner + project access',
      allowedGroups: [['staff.timesheets.manage_own'], ['staff.timesheets.manage_all']],
    },
  ],
  [
    'staff.timesheets.time_entries.start_timer',
    {
      reason: 'Own vs all time entries; authorizeReplay enforces staff.timesheets.manage_all or owner + project access',
      allowedGroups: [['staff.timesheets.manage_own'], ['staff.timesheets.manage_all']],
    },
  ],
  [
    'staff.timesheets.time_entries.update',
    {
      reason: 'Own vs all time entries; authorizeReplay enforces staff.timesheets.manage_all or owner + project access',
      allowedGroups: [['staff.timesheets.manage_own'], ['staff.timesheets.manage_all']],
    },
  ],
]

const MULTI_ROUTE_OR_MAP = new Map(MULTI_ROUTE_OR_ALLOWLIST)
const MULTI_ROUTE_OR_SET = new Set(MULTI_ROUTE_OR_ALLOWLIST.map(([commandId]) => commandId))

/**
 * Bounded core makeCrudRoute parity allowlist (14 entries):
 * - 12 dynamic-auth makeCrudRoute commands whose route metadata sets { requireAuth: true } without static requireFeatures
 * - auth.users.update ({ custom: true } supporting self-profile vs PUT /api/auth/users)
 * - sales/api/order-follow-ups/route.ts -> customers.interactions.create (route adds read features beyond customers/api/interactions)
 */
const CORE_MAKE_CRUD_PARITY_ALLOWLIST: ReadonlyArray<[string, { reason: string }]> = [
  ['packages/core/src/modules/auth/api/users/route.ts::auth.users.update', { reason: 'auth.users.update uses { custom: true } to support both self-profile updates and admin auth.users.edit' }],
  ['packages/core/src/modules/planner/api/availability.ts::planner.availability.create', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces assertAvailabilityWriteAccess via { custom: true } authorizeReplay' }],
  ['packages/core/src/modules/planner/api/availability.ts::planner.availability.delete', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces assertAvailabilityWriteAccess via { custom: true } authorizeReplay' }],
  ['packages/core/src/modules/planner/api/availability.ts::planner.availability.update', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces assertAvailabilityWriteAccess via { custom: true } authorizeReplay' }],
  ['packages/core/src/modules/sales/api/document-addresses/route.ts::sales.document-addresses.create', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces target documentKind feature via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/sales/api/document-addresses/route.ts::sales.document-addresses.delete', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces target documentKind feature via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/sales/api/document-addresses/route.ts::sales.document-addresses.update', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces target documentKind feature via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/sales/api/notes/route.ts::sales.notes.create', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces target contextType feature via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/sales/api/notes/route.ts::sales.notes.delete', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces target contextType feature via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/sales/api/notes/route.ts::sales.notes.update', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces target contextType feature via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/sales/api/order-follow-ups/route.ts::customers.interactions.create', { reason: 'order-follow-ups route adds extra read features beyond customers/api/interactions; command replayAuthorization matches customers.interactions.create multi-route policy' }],
  ['packages/core/src/modules/staff/api/leave-requests.ts::staff.leave-requests.create', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces manager vs self-service via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/staff/api/leave-requests.ts::staff.leave-requests.delete', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces manager vs self-service via OR allowlist + authorizeReplay' }],
  ['packages/core/src/modules/staff/api/leave-requests.ts::staff.leave-requests.update', { reason: 'Dynamic-auth makeCrudRoute ({ requireAuth: true }); command enforces manager vs self-service via OR allowlist + authorizeReplay' }],
]

const NON_CORE_MAKE_CRUD_PARITY_ALLOWLIST: ReadonlyArray<[string, { reason: string }]> = []

const CORE_PARITY_ALLOWLIST_SET = new Set(CORE_MAKE_CRUD_PARITY_ALLOWLIST.map(([key]) => key))

/**
 * Every undoable command with no in-repo HTTP route dispatcher (deprecated bridges
 * and internal/backend-only commands). Bridge handlers that delegate directly to
 * another handler's .undo()/.redo() MUST declare authorizeReplay.
 */
const ROUTELESS_COMMAND_INVENTORY: Record<string, RoutelessExpectation> = {
  'checkout.cartTemplate.create': {
    policy: { kind: 'declarative', features: [['checkout.edit']] },
  },
  'checkout.cartTemplate.delete': {
    policy: { kind: 'declarative', features: [['checkout.edit']] },
  },
  'checkout.cartTemplate.reorder': {
    policy: { kind: 'declarative', features: [['checkout.edit']] },
  },
  'checkout.cartTemplate.update': {
    policy: { kind: 'declarative', features: [['checkout.edit']] },
  },
  'customers.activities.create': {
    requiresAuthorizeReplay: true,
    policy: { kind: 'declarative', features: [['customers.interactions.manage'], ['customers.activities.manage']] },
  },
  'customers.activities.delete': {
    requiresAuthorizeReplay: true,
    policy: { kind: 'declarative', features: [['customers.interactions.manage'], ['customers.activities.manage']] },
  },
  'customers.activities.update': {
    requiresAuthorizeReplay: true,
    policy: { kind: 'declarative', features: [['customers.interactions.manage'], ['customers.activities.manage']] },
  },
  'customers.todos.create': {
    policy: { kind: 'declarative', features: [['customers.interactions.manage']] },
  },
  'customers.todos.unlink': {
    policy: { kind: 'declarative', features: [['customers.interactions.manage']] },
  },
  'forms.form.restore': {
    policy: { kind: 'declarative', features: [['forms.design']] },
  },
  'forms.form_version.archive': {
    policy: { kind: 'declarative', features: [['forms.design']] },
  },
  'ledger_dimensions.dimensions.set': {
    policy: { kind: 'deny' },
  },
  'phone_calls.transcript.record': {
    policy: { kind: 'declarative', features: [['phone_calls.manage', 'phone_calls.transcript.view']] },
  },
  'staff.timesheets.task_statuses.reorder': {
    policy: { kind: 'declarative', features: [['staff.timesheets.projects.manage']] },
  },
}

const CUSTOM_ROUTE_SOURCE_INVENTORY: Record<string, readonly CustomSourceEntry[]> = {
  'access_scopes.field_policies.delete': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/field-policies/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'access_scopes.field_policies.update': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/field-policies/route.ts', method: 'PUT', kind: 'route' },
  ],
  'access_scopes.record_assignments.create': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/record-assignments/route.ts', method: 'POST', kind: 'dynamic-route' },
  ],
  'access_scopes.record_assignments.delete': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/record-assignments/route.ts', method: 'DELETE', kind: 'dynamic-route' },
  ],
  'access_scopes.record_shares.create': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/record-shares/route.ts', method: 'POST', kind: 'route' },
  ],
  'access_scopes.record_shares.delete': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/record-shares/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'access_scopes.record_shares.update': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/record-shares/route.ts', method: 'PUT', kind: 'route' },
  ],
  'access_scopes.reporting_caps.update': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/reporting-caps/route.ts', method: 'PUT', kind: 'route' },
  ],
  'access_scopes.reporting_lines.clear': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/reporting-lines/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'access_scopes.reporting_lines.set': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/reporting-lines/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/enterprise/src/modules/access_scopes/api/reporting-lines/route.ts', method: 'PUT', kind: 'route' },
  ],
  'access_scopes.visibility_policies.update': [
    { path: 'packages/enterprise/src/modules/access_scopes/api/visibility-policies/route.ts', method: 'PUT', kind: 'route' },
  ],
  'agent_orchestrator.agent_definition.archive': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/[agentId]/archive/route.ts', method: 'POST', kind: 'route' },
  ],
  'agent_orchestrator.agent_definition.create': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/route.ts', method: 'POST', kind: 'route' },
  ],
  'agent_orchestrator.agent_definition.delete': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/[agentId]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'agent_orchestrator.agent_definition.publish': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/[agentId]/publish/route.ts', method: 'POST', kind: 'route' },
  ],
  'agent_orchestrator.agent_definition.update': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/agent-definitions/[agentId]/route.ts', method: 'PUT', kind: 'route' },
  ],
  'agent_orchestrator.autoApprovalPolicy.update': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/auto-approval/settings/route.ts', method: 'PUT', kind: 'route' },
  ],
  'agent_orchestrator.evalSets.import': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/eval-sets/import/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/enterprise/src/modules/agent_orchestrator/cli.ts', kind: 'non-route' },
  ],
  'agent_orchestrator.otelExportSettings.update': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/otel-export/settings/route.ts', method: 'PUT', kind: 'route' },
  ],
  'agent_orchestrator.pricing.overrides.create': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/pricing/overrides/route.ts', method: 'POST', kind: 'route' },
  ],
  'agent_orchestrator.pricing.overrides.retire': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/pricing/overrides/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'agent_orchestrator.traceCapturePolicy.update': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/trace-capture/settings/route.ts', method: 'PUT', kind: 'route' },
  ],
  'agent_orchestrator.webSearchSettings.update': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/api/web-search/settings/route.ts', method: 'PUT', kind: 'route' },
  ],
  'ai_assistant.mcp_tool_policy.save': [
    { path: 'packages/ai-assistant/src/modules/ai_assistant/api/mcp-policies/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/ai-assistant/src/modules/ai_assistant/api/mcp-policies/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'auth.users.update': [
    { path: 'packages/core/src/modules/auth/api/profile/route.ts', method: 'PUT', kind: 'dynamic-route' },
  ],
  'branding_profiles.profile.reset': [
    { path: 'packages/enterprise/src/modules/branding_profiles/api/profile/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'branding_profiles.profile.save': [
    { path: 'packages/enterprise/src/modules/branding_profiles/api/profile/route.ts', method: 'PUT', kind: 'route' },
  ],
  'business_rules.rule_set_member.add': [
    { path: 'packages/core/src/modules/business_rules/api/sets/[id]/members/route.ts', method: 'POST', kind: 'route' },
  ],
  'business_rules.rule_set_member.remove': [
    { path: 'packages/core/src/modules/business_rules/api/sets/[id]/members/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'business_rules.rule_set_member.update': [
    { path: 'packages/core/src/modules/business_rules/api/sets/[id]/members/route.ts', method: 'PUT', kind: 'route' },
  ],
  'business_rules.rule_set.create': [
    { path: 'packages/core/src/modules/business_rules/api/sets/route.ts', method: 'POST', kind: 'route' },
  ],
  'business_rules.rule_set.delete': [
    { path: 'packages/core/src/modules/business_rules/api/sets/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'business_rules.rule_set.update': [
    { path: 'packages/core/src/modules/business_rules/api/sets/route.ts', method: 'PUT', kind: 'route' },
  ],
  'business_rules.rule.create': [
    { path: 'packages/core/src/modules/business_rules/api/rules/route.ts', method: 'POST', kind: 'route' },
  ],
  'business_rules.rule.delete': [
    { path: 'packages/core/src/modules/business_rules/api/rules/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'business_rules.rule.update': [
    { path: 'packages/core/src/modules/business_rules/api/rules/route.ts', method: 'PUT', kind: 'route' },
  ],
  'calendar_sync.connection.update': [
    { path: 'packages/calendar-sync/src/modules/calendar_sync/api/connections/route.ts', method: 'PUT', kind: 'route' },
  ],
  'calendar_sync.event_link.update': [
    { path: 'packages/calendar-sync/src/modules/calendar_sync/api/interactions/[interactionId]/link/route.ts', method: 'PUT', kind: 'route' },
  ],
  'calendar_sync.external_event.promote': [
    { path: 'packages/calendar-sync/src/modules/calendar_sync/api/events/[id]/promote/route.ts', method: 'POST', kind: 'route' },
  ],
  'calendar_sync.settings.update': [
    { path: 'packages/calendar-sync/src/modules/calendar_sync/api/settings/route.ts', method: 'PUT', kind: 'route' },
  ],
  'cart.lines.add': [
    { path: 'packages/cart/src/modules/cart/api/current/lines/route.ts', method: 'POST', kind: 'public-route' },
    { path: 'packages/checkout/src/modules/checkout/lib/payLinkCartSeed.ts', kind: 'indirect-dispatcher' },
  ],
  'cart.lines.bulkAdd': [
    { path: 'packages/cart/src/modules/cart/api/current/lines/bulk/route.ts', method: 'POST', kind: 'public-route' },
  ],
  'cart.lines.remove': [
    { path: 'packages/cart/src/modules/cart/api/current/lines/[lineId]/route.ts', method: 'DELETE', kind: 'public-route' },
  ],
  'cart.merge': [
    { path: 'packages/cart/src/modules/cart/api/current/merge/route.ts', method: 'POST', kind: 'public-route' },
  ],
  'catalog.categories.create': [
    { path: 'packages/core/src/modules/catalog/lib/bulkCreateCategories.ts', kind: 'non-route' },
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.categories.update': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.category_suggestions.accept': [
    { path: 'packages/core/src/modules/catalog/api/category-suggestions/[id]/accept/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/catalog/lib/aiCategorization/autoApply.ts', kind: 'non-route' },
  ],
  'catalog.category_suggestions.reject': [
    { path: 'packages/core/src/modules/catalog/api/category-suggestions/[id]/reject/route.ts', method: 'POST', kind: 'route' },
  ],
  'catalog.offers.create': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.offers.delete': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.offers.update': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.optionSchemas.create': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.optionSchemas.update': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.prices.create': [
    { path: 'packages/core/src/modules/catalog/inbox-actions.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/product-configurator/src/modules/product_configurator/lib/seeds.ts', kind: 'non-route' },
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'catalog.prices.delete': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'catalog.prices.update': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'catalog.products.create': [
    { path: 'packages/core/src/modules/catalog/inbox-actions.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/core/src/modules/catalog/lib/bulkCreateProducts.ts', kind: 'non-route' },
    { path: 'packages/product-configurator/src/modules/product_configurator/lib/seeds.ts', kind: 'non-route' },
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'catalog.products.delete': [
    { path: 'packages/core/src/modules/catalog/lib/bulkDelete.ts', kind: 'non-route' },
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/delete-imported-products.ts', kind: 'non-route' },
  ],
  'catalog.products.update': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'catalog.variants.create': [
    { path: 'packages/core/src/modules/catalog/inbox-actions.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'catalog.variants.update': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'checkout.link.create': [
    { path: 'packages/checkout/src/modules/checkout/api/links/route.ts', method: 'POST', kind: 'route', action: 'create', companionDeletePath: 'packages/checkout/src/modules/checkout/api/links/[id]/route.ts' },
  ],
  'checkout.link.delete': [
    { path: 'packages/checkout/src/modules/checkout/api/links/[id]/route.ts', method: 'DELETE', kind: 'route', action: 'delete', companionCreatePath: 'packages/checkout/src/modules/checkout/api/links/route.ts' },
  ],
  'checkout.link.update': [
    { path: 'packages/checkout/src/modules/checkout/api/links/[id]/route.ts', method: 'PUT', kind: 'route' },
  ],
  'checkout.template.create': [
    { path: 'packages/checkout/src/modules/checkout/api/templates/route.ts', method: 'POST', kind: 'route', action: 'create', companionDeletePath: 'packages/checkout/src/modules/checkout/api/templates/[id]/route.ts' },
  ],
  'checkout.template.delete': [
    { path: 'packages/checkout/src/modules/checkout/api/templates/[id]/route.ts', method: 'DELETE', kind: 'route', action: 'delete', companionCreatePath: 'packages/checkout/src/modules/checkout/api/templates/route.ts' },
  ],
  'checkout.template.update': [
    { path: 'packages/checkout/src/modules/checkout/api/templates/[id]/route.ts', method: 'PUT', kind: 'route' },
  ],
  'communication_channels.channel.admin_delete': [
    { path: 'packages/core/src/modules/communication_channels/api/delete/admin/channels/[id]/route.ts', method: 'DELETE', kind: 'stricter-route' },
  ],
  'communication_channels.channel.delete': [
    { path: 'packages/core/src/modules/communication_channels/api/delete/channels/[id]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'communication_channels.channel.disconnect': [
    { path: 'packages/core/src/modules/communication_channels/api/post/channels/[id]/disconnect/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/communication_channels/api/post/test-seed/route.ts', method: 'POST', kind: 'route' },
  ],
  'communication_channels.conversation.reassign': [
    { path: 'packages/core/src/modules/communication_channels/api/put/threads/[threadId]/assign/route.ts', method: 'PUT', kind: 'route' },
  ],
  'configs.date_locale.update': [
    { path: 'packages/core/src/modules/configs/api/date-locale/route.ts', method: 'PUT', kind: 'route' },
  ],
  'content.legal_documents.create': [
    { path: 'packages/content/src/modules/content/lib/importer.ts', kind: 'non-route' },
  ],
  'customer_groups.credit.adjust': [
    { path: 'packages/customer-groups/src/modules/customer_groups/api/customer-groups/credit-accounts/[id]/adjust/route.ts', method: 'POST', kind: 'route' },
  ],
  'customer_groups.groups.reorder': [
    { path: 'packages/customer-groups/src/modules/customer_groups/api/customer-groups/reorder/route.ts', method: 'POST', kind: 'route' },
  ],
  'customer_groups.terms.upsert': [
    { path: 'packages/customer-groups/src/modules/customer_groups/api/customer-groups/[id]/terms/route.ts', method: 'PUT', kind: 'route' },
  ],
  'customers.addresses.create': [
    { path: 'packages/core/src/modules/sync_excel/lib/adapters/customers.ts', kind: 'non-route' },
  ],
  'customers.addresses.update': [
    { path: 'packages/core/src/modules/sync_excel/lib/adapters/customers.ts', kind: 'non-route' },
  ],
  'customers.comments.create': [
    { path: 'packages/enterprise-elevenlabs/src/modules/elevenlabs/lib/postCall/subject-note.ts', kind: 'non-route' },
  ],
  'customers.companies.create': [
    { path: 'packages/core/src/modules/customers/inbox-actions.ts', kind: 'indirect-dispatcher' },
  ],
  'customers.deals.create': [
    { path: 'packages/enterprise/src/modules/agent_orchestrator/lib/seeds.ts', kind: 'non-route' },
  ],
  'customers.deals.reopen': [
    { path: 'packages/core/src/modules/customers/api/deals/reopen/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.deals.update': [
    { path: 'packages/core/src/modules/customers/lib/bulkDeals.ts', kind: 'non-route' },
  ],
  'customers.dictionaryEntries.create': [
    { path: 'packages/core/src/modules/customers/api/dictionaries/[kind]/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.dictionaryEntries.delete': [
    { path: 'packages/core/src/modules/customers/api/dictionaries/[kind]/[id]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'customers.dictionaryEntries.update': [
    { path: 'packages/core/src/modules/customers/api/dictionaries/[kind]/[id]/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'customers.dictionaryKindSettings.upsert': [
    { path: 'packages/core/src/modules/customers/api/dictionaries/kind-settings/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'customers.entityRoles.create': [
    { path: 'packages/core/src/modules/customers/api/companies/[id]/roles/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/customers/api/entity-roles-factory.ts', kind: 'route-helper' },
    { path: 'packages/core/src/modules/customers/api/people/[id]/roles/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.entityRoles.delete': [
    { path: 'packages/core/src/modules/customers/api/companies/[id]/roles/route.ts', method: 'DELETE', kind: 'route' },
    { path: 'packages/core/src/modules/customers/api/entity-roles-factory.ts', kind: 'route-helper' },
    { path: 'packages/core/src/modules/customers/api/people/[id]/roles/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'customers.entityRoles.update': [
    { path: 'packages/core/src/modules/customers/api/companies/[id]/roles/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/core/src/modules/customers/api/entity-roles-factory.ts', kind: 'route-helper' },
    { path: 'packages/core/src/modules/customers/api/people/[id]/roles/route.ts', method: 'PUT', kind: 'route' },
  ],
  'customers.interactions.cancel': [
    { path: 'packages/calendar-sync/src/modules/calendar_sync/lib/apply-normalized-event.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/customers/api/interactions/cancel/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.interactions.complete': [
    { path: 'apps/mercato/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/customers/api/interactions/complete/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/create-app/template/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
  ],
  'customers.interactions.create': [
    { path: 'apps/mercato/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'packages/calendar-sync/src/modules/calendar_sync/lib/apply-normalized-event.ts', kind: 'non-route' },
    { path: 'packages/calendar-sync/src/modules/calendar_sync/lib/promote.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/customers/api/activities/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/customers/api/todos/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/customers/inbox-actions.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/core/src/modules/customers/lib/legacyActivityBridge.ts', kind: 'non-route' },
    { path: 'packages/create-app/template/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
  ],
  'customers.interactions.delete': [
    { path: 'apps/mercato/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'packages/calendar-sync/src/modules/calendar_sync/commands/promote.ts', kind: 'non-route' },
    { path: 'packages/calendar-sync/src/modules/calendar_sync/lib/demotion.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/customers/api/activities/route.ts', method: 'DELETE', kind: 'route' },
    { path: 'packages/core/src/modules/customers/api/todos/route.ts', method: 'DELETE', kind: 'route' },
    { path: 'packages/create-app/template/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
  ],
  'customers.interactions.update': [
    { path: 'apps/mercato/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'packages/calendar-sync/src/modules/calendar_sync/lib/apply-normalized-event.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/customers/api/activities/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/core/src/modules/customers/api/interactions/[id]/visibility/route.ts', method: 'PATCH', kind: 'route' },
    { path: 'packages/core/src/modules/customers/api/todos/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/create-app/template/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
  ],
  'customers.labels.assign': [
    { path: 'packages/core/src/modules/customers/api/labels/assign/route.ts', method: 'POST', kind: 'dynamic-route' },
  ],
  'customers.labels.create': [
    { path: 'packages/core/src/modules/customers/api/labels/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.labels.unassign': [
    { path: 'packages/core/src/modules/customers/api/labels/unassign/route.ts', method: 'POST', kind: 'dynamic-route' },
  ],
  'customers.people.create': [
    { path: 'packages/calendar-sync/src/modules/calendar_sync/lib/auto-create-people.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/customers/inbox-actions.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/core/src/modules/sync_excel/lib/adapters/customers.ts', kind: 'non-route' },
  ],
  'customers.people.update': [
    { path: 'packages/core/src/modules/sync_excel/lib/adapters/customers.ts', kind: 'non-route' },
  ],
  'customers.personCompanyLinks.create': [
    { path: 'packages/core/src/modules/customers/api/people/[id]/companies/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.personCompanyLinks.delete': [
    { path: 'packages/core/src/modules/customers/api/people/[id]/companies/[linkId]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'customers.personCompanyLinks.endEmployment': [
    { path: 'packages/core/src/modules/customers/api/people/[id]/companies/[linkId]/end/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.personCompanyLinks.update': [
    { path: 'packages/core/src/modules/customers/api/people/[id]/companies/[linkId]/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'customers.settings.save_deal_status_vocabulary': [
    { path: 'packages/core/src/modules/customers/api/settings/deal-status-vocabulary/route.ts', method: 'PUT', kind: 'route' },
  ],
  'customers.tags.assign': [
    { path: 'packages/core/src/modules/customers/api/tags/assign/route.ts', method: 'POST', kind: 'route' },
  ],
  'customers.tags.unassign': [
    { path: 'packages/core/src/modules/customers/api/tags/unassign/route.ts', method: 'POST', kind: 'route' },
  ],
  'devices.user_devices.deactivate': [
    { path: 'packages/core/src/modules/devices/api/[id]/route.ts', method: 'DELETE', kind: 'route' },
    { path: 'packages/core/src/modules/devices/api/admin/devices/[id]/route.ts', method: 'DELETE', kind: 'route' },
    { path: 'packages/core/src/modules/devices/api/deviceOps.ts', kind: 'route-helper' },
    { path: 'packages/core/src/modules/push_notifications/lib/push-delivery.ts', kind: 'non-route' },
  ],
  'devices.user_devices.register': [
    { path: 'packages/core/src/modules/devices/api/admin/devices/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/devices/api/deviceOps.ts', kind: 'route-helper' },
    { path: 'packages/core/src/modules/devices/api/route.ts', method: 'POST', kind: 'route' },
  ],
  'devices.user_devices.update': [
    { path: 'packages/core/src/modules/devices/api/[id]/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/core/src/modules/devices/api/admin/devices/[id]/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/core/src/modules/devices/api/deviceOps.ts', kind: 'route-helper' },
  ],
  'dictionaries.entries.create': [
    { path: 'packages/core/src/modules/dictionaries/api/[dictionaryId]/entries/route.ts', method: 'POST', kind: 'route' },
  ],
  'dictionaries.entries.delete': [
    { path: 'packages/core/src/modules/dictionaries/api/[dictionaryId]/entries/[entryId]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'dictionaries.entries.reorder': [
    { path: 'packages/core/src/modules/dictionaries/api/[dictionaryId]/entries/reorder/route.ts', method: 'POST', kind: 'route' },
  ],
  'dictionaries.entries.set_default': [
    { path: 'packages/core/src/modules/dictionaries/api/[dictionaryId]/entries/set-default/route.ts', method: 'POST', kind: 'route' },
  ],
  'dictionaries.entries.update': [
    { path: 'packages/core/src/modules/dictionaries/api/[dictionaryId]/entries/[entryId]/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'directory.organizations.update': [
    { path: 'packages/core/src/modules/directory/api/organization-branding/route.ts', method: 'PUT', kind: 'route' },
  ],
  'documents.comment.create': [
    { path: 'packages/documents/src/modules/documents/api/[id]/comments/route.ts', method: 'POST', kind: 'route' },
  ],
  'documents.comment.resolve': [
    { path: 'packages/documents/src/modules/documents/api/[id]/comments/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'documents.document.archive': [
    { path: 'packages/documents/src/modules/documents/api/[id]/archive/route.ts', method: 'POST', kind: 'route' },
  ],
  'documents.document.create': [
    { path: 'packages/documents/src/modules/documents/api/route.ts', method: 'POST', kind: 'route', action: 'create', companionDeletePath: 'packages/documents/src/modules/documents/api/[id]/route.ts' },
  ],
  'documents.document.duplicate': [
    { path: 'packages/documents/src/modules/documents/api/[id]/duplicate/route.ts', method: 'POST', kind: 'route', action: 'create', companionDeletePath: 'packages/documents/src/modules/documents/api/[id]/route.ts' },
  ],
  'documents.document.instantiate': [
    { path: 'packages/documents/src/modules/documents/api/instantiate/route.ts', method: 'POST', kind: 'route', action: 'create', companionDeletePath: 'packages/documents/src/modules/documents/api/[id]/route.ts' },
  ],
  'documents.document.unarchive': [
    { path: 'packages/documents/src/modules/documents/api/[id]/unarchive/route.ts', method: 'POST', kind: 'route' },
  ],
  'documents.document.update': [
    { path: 'packages/documents/src/modules/documents/api/[id]/route.ts', method: 'PUT', kind: 'route' },
  ],
  'documents.folder.create': [
    { path: 'packages/documents/src/modules/documents/api/folders/route.ts', method: 'POST', kind: 'route' },
  ],
  'documents.folder.delete': [
    { path: 'packages/documents/src/modules/documents/api/folders/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'documents.folder.update': [
    { path: 'packages/documents/src/modules/documents/api/folders/route.ts', method: 'PUT', kind: 'route' },
  ],
  'documents.link.create': [
    { path: 'packages/documents/src/modules/documents/api/[id]/links/route.ts', method: 'POST', kind: 'route' },
  ],
  'documents.link.delete': [
    { path: 'packages/documents/src/modules/documents/api/[id]/links/[linkId]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'documents.share.create': [
    { path: 'packages/documents/src/modules/documents/api/[id]/shares/route.ts', method: 'POST', kind: 'route' },
  ],
  'documents.share.delete': [
    { path: 'packages/documents/src/modules/documents/api/[id]/shares/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'documents.share.update': [
    { path: 'packages/documents/src/modules/documents/api/[id]/shares/route.ts', method: 'PUT', kind: 'route' },
  ],
  'documents.template.create': [
    { path: 'packages/documents/src/modules/documents/api/templates/route.ts', method: 'POST', kind: 'route' },
  ],
  'documents.template.delete': [
    { path: 'packages/documents/src/modules/documents/api/templates/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'documents.template.update': [
    { path: 'packages/documents/src/modules/documents/api/templates/route.ts', method: 'PUT', kind: 'route' },
  ],
  'ecommerce.stores.branding.update': [
    { path: 'packages/ecommerce/src/modules/ecommerce/api/stores/[id]/branding/route.ts', method: 'PUT', kind: 'route' },
  ],
  'eudr.plots.create': [
    { path: 'packages/core/src/modules/eudr/api/plots/import/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/eudr/lib/plotImport.ts', kind: 'non-route' },
  ],
  'eudr.product_mappings.create': [
    { path: 'packages/core/src/modules/eudr/api/product-mappings/suggestions/apply/route.ts', method: 'POST', kind: 'route' },
  ],
  'example.qa_recovery.create': [
    { path: 'apps/mercato/src/modules/example/api/command-recovery-fixture/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/create-app/template/src/modules/example/api/command-recovery-fixture/route.ts', method: 'POST', kind: 'route' },
  ],
  'example.todos.create': [
    { path: 'apps/mercato/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'packages/create-app/template/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
  ],
  'example.todos.delete': [
    { path: 'apps/mercato/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'packages/create-app/template/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
  ],
  'example.todos.update': [
    { path: 'apps/mercato/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'apps/mercato/src/modules/example/lib/todoBulkComplete.ts', kind: 'non-route' },
    { path: 'packages/create-app/template/src/modules/example_customers_sync/lib/sync.ts', kind: 'non-route' },
    { path: 'packages/create-app/template/src/modules/example/lib/todoBulkComplete.ts', kind: 'non-route' },
  ],
  'feature_toggles.global.create': [
    { path: 'packages/core/src/modules/feature_toggles/cli.ts', kind: 'non-route' },
  ],
  'feature_toggles.global.delete': [
    { path: 'packages/core/src/modules/feature_toggles/cli.ts', kind: 'non-route' },
  ],
  'feature_toggles.global.update': [
    { path: 'packages/core/src/modules/feature_toggles/cli.ts', kind: 'non-route' },
  ],
  'feature_toggles.overrides.changeState': [
    { path: 'packages/core/src/modules/feature_toggles/api/overrides/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/core/src/modules/feature_toggles/cli.ts', kind: 'non-route' },
  ],
  'forms.distribution.close': [
    { path: 'packages/core/src/modules/forms/api/distributions/[distributionId]/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'forms.distribution.create': [
    { path: 'packages/core/src/modules/forms/api/[id]/distributions/route.ts', method: 'POST', kind: 'route' },
  ],
  'forms.distribution.update': [
    { path: 'packages/core/src/modules/forms/api/distributions/[distributionId]/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'forms.form_version.fork_draft': [
    { path: 'packages/core/src/modules/forms/api/[id]/versions/fork/route.ts', method: 'POST', kind: 'route' },
  ],
  'forms.form_version.publish': [
    { path: 'packages/core/src/modules/forms/api/[id]/versions/[versionId]/publish/route.ts', method: 'POST', kind: 'route' },
  ],
  'forms.form_version.update_draft': [
    { path: 'packages/core/src/modules/forms/api/[id]/versions/[versionId]/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'forms.form.archive': [
    { path: 'packages/core/src/modules/forms/api/[id]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'forms.form.create': [
    { path: 'packages/core/src/modules/forms/api/route.ts', method: 'POST', kind: 'route' },
  ],
  'forms.form.rename': [
    { path: 'packages/core/src/modules/forms/api/[id]/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'forms.invitation.create': [
    { path: 'packages/core/src/modules/forms/api/distributions/[distributionId]/invitations/route.ts', method: 'POST', kind: 'route' },
  ],
  'forms.invitation.revoke': [
    { path: 'packages/core/src/modules/forms/api/distributions/[distributionId]/invitations/[invitationId]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'forms.invitation.send': [
    { path: 'packages/core/src/modules/forms/api/distributions/[distributionId]/invitations/[invitationId]/send/route.ts', method: 'POST', kind: 'route' },
  ],
  'ledger.importDefaultChartOfAccounts': [
    { path: 'packages/ledger/src/modules/ledger/api/accounts/import-default-chart-of-accounts/route.ts', method: 'POST', kind: 'route' },
  ],
  'messages.actions.record_terminal': [
    { path: 'packages/core/src/modules/messages/api/[id]/actions/[actionId]/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/messages/commands/actions.ts', kind: 'non-route' },
  ],
  'messages.attachments.link_to_draft': [
    { path: 'packages/core/src/modules/messages/api/[id]/attachments/route.ts', method: 'POST', kind: 'route' },
  ],
  'messages.attachments.unlink_from_draft': [
    { path: 'packages/core/src/modules/messages/api/[id]/attachments/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'messages.confirmations.confirm': [
    { path: 'packages/core/src/modules/messages/api/[id]/actions/[actionId]/route.ts', method: 'POST', kind: 'route' },
  ],
  'messages.messages.compose': [
    { path: 'packages/channel-discord/src/modules/channel_discord/commands/ai-reply-proposal.ts', kind: 'non-route' },
    { path: 'packages/channel-discord/src/modules/channel_discord/lib/ai-proposal.ts', kind: 'non-route' },
    { path: 'packages/channel-discord/src/modules/channel_discord/subscribers/ai-auto-reply.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/communication_channels/api/post/send-as-user/route.ts', method: 'POST', kind: 'indirect-dispatcher' },
    { path: 'packages/core/src/modules/communication_channels/commands/ingest-inbound-message.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/communication_channels/lib/send-as-user.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/core/src/modules/customers/api/people/[id]/emails/route.ts', method: 'POST', kind: 'indirect-dispatcher' },
    { path: 'packages/core/src/modules/messages/api/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/inbox-ops/src/modules/inbox_ops/lib/messagesIntegration.ts', kind: 'non-route' },
  ],
  'messages.messages.delete_for_actor': [
    { path: 'packages/core/src/modules/messages/api/[id]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'messages.messages.forward': [
    { path: 'packages/core/src/modules/messages/api/[id]/forward/route.ts', method: 'POST', kind: 'route' },
  ],
  'messages.messages.reply': [
    { path: 'packages/core/src/modules/messages/api/[id]/reply/route.ts', method: 'POST', kind: 'route' },
  ],
  'messages.messages.resend_failed': [
    { path: 'packages/core/src/modules/messages/api/[id]/resend-failed/route.ts', method: 'POST', kind: 'stricter-route' },
  ],
  'messages.messages.update_draft': [
    { path: 'packages/core/src/modules/messages/api/[id]/route.ts', method: 'PATCH', kind: 'route' },
    { path: 'packages/core/src/modules/messages/api/route.ts', method: 'POST', kind: 'route' },
  ],
  'messages.recipients.archive': [
    { path: 'packages/core/src/modules/messages/api/[id]/archive/route.ts', method: 'PUT', kind: 'route' },
  ],
  'messages.recipients.mark_read': [
    { path: 'packages/core/src/modules/messages/api/[id]/read/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/core/src/modules/messages/api/[id]/route.ts', method: 'GET', kind: 'dynamic-route' },
  ],
  'messages.recipients.mark_unread': [
    { path: 'packages/core/src/modules/messages/api/[id]/read/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'messages.recipients.unarchive': [
    { path: 'packages/core/src/modules/messages/api/[id]/archive/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'phone_calls.transcript.record': [
    { path: 'packages/enterprise-elevenlabs/src/modules/elevenlabs/lib/postCall/finalize.ts', kind: 'indirect-dispatcher' },
  ],
  'planner.availability.date-specific.replace': [
    { path: 'packages/core/src/modules/planner/api/availability-date-specific.ts', method: 'POST', kind: 'dynamic-route' },
  ],
  'planner.availability.weekly.replace': [
    { path: 'packages/core/src/modules/planner/api/availability-weekly.ts', method: 'POST', kind: 'dynamic-route' },
  ],
  'product_configurator.models.create': [
    { path: 'packages/product-configurator/src/modules/product_configurator/lib/seeds.ts', kind: 'non-route' },
  ],
  'resources.resourceTags.assign': [
    { path: 'packages/core/src/modules/resources/api/resources/tags/assign/route.ts', method: 'POST', kind: 'route' },
  ],
  'resources.resourceTags.unassign': [
    { path: 'packages/core/src/modules/resources/api/resources/tags/unassign/route.ts', method: 'POST', kind: 'route' },
  ],
  'sales.channels.create': [
    { path: 'packages/sync-akeneo/src/modules/sync_akeneo/lib/catalog-importer.ts', kind: 'non-route' },
  ],
  'sales.credit_memos.create': [
    { path: 'packages/core/src/modules/warranty_claims/commands/claims.ts', kind: 'non-route' },
  ],
  'sales.credit_memos.delete': [
    { path: 'packages/core/src/modules/warranty_claims/commands/claims.ts', kind: 'non-route' },
  ],
  'sales.orders.create': [
    { path: 'packages/core/src/modules/sales/inbox-actions.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/core/src/modules/warranty_claims/commands/claims.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'sales.orders.delete': [
    { path: 'packages/core/src/modules/warranty_claims/commands/claims.ts', kind: 'non-route' },
  ],
  'sales.orders.lines.upsert_many': [
    { path: 'packages/core/src/modules/sales/api/order-lines/batch/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/sales/inbox-actions.ts', kind: 'indirect-dispatcher' },
  ],
  'sales.orders.update': [
    { path: 'packages/core/src/modules/sales/inbox-actions.ts', kind: 'indirect-dispatcher' },
    { path: 'packages/promotions/src/modules/promotions/subscribers/order-confirmed-usage-reinstate.ts', kind: 'non-route' },
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'sales.payments.create': [
    { path: 'packages/sync-shopify/src/modules/sync_shopify/lib/importer.ts', kind: 'non-route' },
  ],
  'sales.quotes.convert_to_order': [
    { path: 'packages/core/src/modules/sales/api/quotes/accept/route.ts', method: 'POST', kind: 'public-route' },
    { path: 'packages/core/src/modules/sales/api/quotes/convert/route.ts', method: 'POST', kind: 'route' },
  ],
  'sales.quotes.create': [
    { path: 'packages/core/src/modules/sales/inbox-actions.ts', kind: 'indirect-dispatcher' },
  ],
  'sales.returns.create': [
    { path: 'packages/core/src/modules/warranty_claims/commands/claims.ts', kind: 'non-route' },
  ],
  'sales.returns.delete': [
    { path: 'packages/core/src/modules/warranty_claims/commands/claims.ts', kind: 'non-route' },
  ],
  'sales.settings.quote_validity.save': [
    { path: 'packages/core/src/modules/sales/api/settings/quote-validity/route.ts', method: 'PUT', kind: 'route' },
  ],
  'sales.shipments.update': [
    { path: 'packages/core/src/modules/sales/inbox-actions.ts', kind: 'indirect-dispatcher' },
  ],
  'staff.leave-requests.accept': [
    { path: 'packages/core/src/modules/staff/api/leave-requests/accept/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.leave-requests.reject': [
    { path: 'packages/core/src/modules/staff/api/leave-requests/reject/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.support_tickets.create_from_portal': [
    { path: 'packages/core/src/modules/staff/api/portal/support-tickets/route.ts', method: 'POST', kind: 'public-route', expectDeny: true },
  ],
  'staff.support_tickets.portal_message': [
    { path: 'packages/core/src/modules/staff/api/portal/support-tickets/[id]/messages/route.ts', method: 'POST', kind: 'public-route', expectDeny: true },
  ],
  'staff.support.routing_rules.create_fallback_project': [
    { path: 'packages/core/src/modules/staff/api/timesheets/support-routing-rules/fallback-project/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.team-members.create': [
    { path: 'packages/core/src/modules/staff/api/team-members/self/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.team-members.tags.assign': [
    { path: 'packages/core/src/modules/staff/api/team-members/tags/assign/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.team-members.tags.unassign': [
    { path: 'packages/core/src/modules/staff/api/team-members/tags/unassign/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.tags.assign_entry': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tags/entry-assignments/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/staff/commands/timesheets-entries.ts', kind: 'non-route' },
  ],
  'staff.timesheets.tags.assign_task': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tags/task-assignments/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.tags.unassign_entry': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tags/entry-assignments/route.ts', method: 'DELETE', kind: 'route' },
    { path: 'packages/core/src/modules/staff/commands/timesheets-entries.ts', kind: 'non-route' },
  ],
  'staff.timesheets.tags.unassign_task': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tags/task-assignments/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'staff.timesheets.task_comments.create': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tasks/[id]/comments/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.task_comments.delete': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tasks/[id]/comments/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'staff.timesheets.task_comments.update': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tasks/[id]/comments/route.ts', method: 'PUT', kind: 'route' },
  ],
  'staff.timesheets.tasks.claim': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tasks/[id]/claim/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.tasks.release': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tasks/[id]/release/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.tasks.status_change': [
    { path: 'packages/core/src/modules/staff/api/timesheets/tasks/[id]/status/route.ts', method: 'PATCH', kind: 'route' },
  ],
  'staff.timesheets.time_entries.create': [
    { path: 'packages/core/src/modules/staff/commands/timesheets-entries.ts', kind: 'non-route' },
  ],
  'staff.timesheets.time_entries.start_timer': [
    { path: 'packages/core/src/modules/staff/api/timesheets/time-entries/start-timer/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.time_entries.start_timer_existing': [
    { path: 'packages/core/src/modules/staff/api/timesheets/time-entries/[id]/timer-start/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.time_entries.stop_timer': [
    { path: 'packages/core/src/modules/staff/api/timesheets/time-entries/[id]/timer-stop/route.ts', method: 'POST', kind: 'route' },
  ],
  'staff.timesheets.time_projects.change_currency': [
    { path: 'packages/core/src/modules/staff/api/timesheets/time-projects/[id]/change-currency/route.ts', method: 'POST', kind: 'route' },
  ],
  'translations.translation.delete': [
    { path: 'packages/core/src/modules/translations/api/[entityType]/[entityId]/route.ts', method: 'DELETE', kind: 'route' },
  ],
  'translations.translation.save': [
    { path: 'packages/core/src/modules/translations/api/[entityType]/[entityId]/route.ts', method: 'PUT', kind: 'route' },
  ],
  'warranty_claims.claim_line.receive': [
    { path: 'packages/core/src/modules/warranty_claims/api/receiving/route.ts', method: 'POST', kind: 'route' },
  ],
  'warranty_claims.claim_line.release_quarantine': [
    { path: 'packages/core/src/modules/warranty_claims/api/receiving/route.ts', method: 'POST', kind: 'route' },
  ],
  'warranty_claims.claim_line.set_assessment': [
    { path: 'packages/core/src/modules/warranty_claims/api/ai/assess/route.ts', method: 'POST', kind: 'route' },
  ],
  'warranty_claims.claim.create': [
    { path: 'packages/core/src/modules/warranty_claims/api/portal/claims/route.ts', method: 'POST', kind: 'public-route' },
    { path: 'packages/core/src/modules/warranty_claims/lib/emailIntake.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/warranty_claims/lib/externalIntake.ts', kind: 'non-route' },
  ],
  'warranty_claims.claim.create_credit_memo': [
    { path: 'packages/core/src/modules/warranty_claims/api/credit-memo/route.ts', method: 'POST', kind: 'route' },
  ],
  'warranty_claims.claim.create_replacement_order': [
    { path: 'packages/core/src/modules/warranty_claims/api/replacement-order/route.ts', method: 'POST', kind: 'route' },
  ],
  'warranty_claims.claim.create_sales_return': [
    { path: 'packages/core/src/modules/warranty_claims/api/sales-return/route.ts', method: 'POST', kind: 'route', action: 'create', splitDeleteFeatures: ['warranty_claims.claim.manage', 'sales.returns.manage'] },
  ],
  'warranty_claims.claim.delete': [
    { path: 'packages/core/src/modules/warranty_claims/api/portal/claims/route.ts', method: 'POST', kind: 'public-route' },
    { path: 'packages/core/src/modules/warranty_claims/lib/externalIntake.ts', kind: 'non-route' },
  ],
  'warranty_claims.claim.set_return_label': [
    { path: 'packages/core/src/modules/warranty_claims/api/return-label/route.ts', method: 'POST', kind: 'route' },
  ],
  'warranty_claims.claim.transition': [
    { path: 'packages/core/src/modules/warranty_claims/ai-tools.ts', kind: 'non-route' },
    { path: 'packages/core/src/modules/warranty_claims/api/portal/claims/[id]/withdraw/route.ts', method: 'POST', kind: 'public-route' },
    { path: 'packages/core/src/modules/warranty_claims/api/transition/route.ts', method: 'POST', kind: 'route' },
    { path: 'packages/core/src/modules/warranty_claims/lib/returnTracking.ts', kind: 'non-route' },
  ],
  'wms.asns.create': [
    { path: 'packages/core/src/modules/wms/subscribers/procurement-goods-receipt-created.ts', kind: 'non-route' },
  ],
  'wms.inventoryProfiles.create': [
    { path: 'packages/core/src/modules/wms/lib/catalogInventoryProfileSync.ts', kind: 'non-route' },
  ],
  'wms.inventoryProfiles.delete': [
    { path: 'packages/core/src/modules/wms/lib/catalogInventoryProfileSync.ts', kind: 'non-route' },
  ],
  'wms.inventoryProfiles.update': [
    { path: 'packages/core/src/modules/wms/lib/catalogInventoryProfileSync.ts', kind: 'non-route' },
  ],
  'wms.sales-order.assign-warehouse': [
    { path: 'packages/core/src/modules/wms_sales/api/sales-orders/[salesOrderId]/warehouse-assignment/route.ts', method: 'PUT', kind: 'route' },
    { path: 'packages/core/src/modules/wms_sales/api/sales-orders/assign-warehouse/route.ts', method: 'POST', kind: 'route' },
  ],
  'wms.sales-order.unassign-warehouse': [
    { path: 'packages/core/src/modules/wms_sales/api/sales-orders/[salesOrderId]/warehouse-assignment/route.ts', method: 'DELETE', kind: 'route' },
  ],
}

// ---------------------------------------------------------------------------
// AST helpers (typescript-js)
// ---------------------------------------------------------------------------

function unwrap(expr: ts.Expression | undefined): ts.Expression | undefined {
  while (
    expr &&
    (ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr) ||
      ts.isTypeAssertionExpression(expr) ||
      ts.isNonNullExpression(expr))
  ) {
    expr = expr.expression
  }
  return expr
}

function getPropName(prop: ts.ObjectLiteralElementLike): string | null {
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text
  if (
    ts.isPropertyAssignment(prop) ||
    ts.isMethodDeclaration(prop) ||
    ts.isGetAccessorDeclaration(prop)
  ) {
    const name = prop.name
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text
  }
  return null
}

function getProperty(
  obj: ts.ObjectLiteralExpression,
  name: string,
): ts.ObjectLiteralElementLike | undefined {
  for (const prop of obj.properties) {
    if (getPropName(prop) === name) return prop
  }
  return undefined
}

function getPropertyInit(
  obj: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | ts.ObjectLiteralElementLike | undefined {
  const prop = getProperty(obj, name)
  if (!prop) return undefined
  if (ts.isPropertyAssignment(prop)) return unwrap(prop.initializer)
  if (ts.isShorthandPropertyAssignment(prop)) return prop.name
  return prop
}

function getReturnedObjectLiteral(
  fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | undefined,
): ts.ObjectLiteralExpression | null {
  if (!fn || !fn.body) return null
  if (ts.isBlock(fn.body)) {
    for (const stmt of fn.body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression) {
        const ret = unwrap(stmt.expression)
        if (ret && ts.isObjectLiteralExpression(ret)) return ret
      }
    }
    return null
  }
  const ret = unwrap(fn.body)
  return ret && ts.isObjectLiteralExpression(ret) ? ret : null
}

type FileContext = {
  consts: Map<string, ts.Expression>
  funcs: Map<string, ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression>
  importedStrings: Map<string, string>
  importedMaps: Map<string, Map<string, string>>
  importedArrays: Map<string, string[]>
}

type RepoIndex = {
  sourceFiles: string[]
  fileSet: Set<string>
  exportedStrings: Map<string, Map<string, string>>
  exportedStringMaps: Map<string, Map<string, Map<string, string>>>
  exportedStringArrays: Map<string, Map<string, string[]>>
  commands: ParsedCommand[]
  commandsById: Map<string, ParsedCommand[]>
  unparsedRegistrations: Array<{ file: string; line: number; text: string }>
  makeCrudLinks: MakeCrudLink[]
  makeCrudFiles: Set<string>
  customDispatches: Map<string, Set<string>>
  unresolvedApiCommandBusDispatches: Array<{ file: string; line: number; text: string }>
  declaredAclFeatures: Set<string>
  routeMetadataCache: Map<string, Record<string, RouteMethodMeta>>
}

function resolveImportPath(fromFile: string, specifier: string, fileSet: Set<string>): string | null {
  let base: string | null = null
  if (specifier.startsWith('.')) {
    base = posix.normalize(posix.join(posix.dirname(fromFile), specifier))
  } else {
    const match = /^@open-mercato\/([^/]+)\/(.+)$/.exec(specifier)
    if (match) base = `packages/${match[1]}/src/${match[2]}`
  }
  if (!base) return null
  base = base.replace(/\.(?:[cm]?[jt]sx?)$/, '')
  for (const candidate of [
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ]) {
    if (fileSet.has(candidate)) return candidate
  }
  return null
}

function evalLocalString(
  node: ts.Node | undefined,
  consts: Map<string, ts.Expression>,
  depth = 0,
): string | null {
  if (!node || depth > 8 || !ts.isExpression(node)) return null
  const u = unwrap(node)
  if (!u) return null
  if (ts.isStringLiteralLike(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text
  if (ts.isTemplateExpression(u)) {
    let out = u.head.text
    for (const span of u.templateSpans) {
      const part = evalLocalString(span.expression, consts, depth + 1)
      if (part === null) return null
      out += part + span.literal.text
    }
    return out
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalLocalString(u.left, consts, depth + 1)
    const right = evalLocalString(u.right, consts, depth + 1)
    if (left !== null && right !== null) return left + right
  }
  if (ts.isIdentifier(u) && consts.has(u.text)) {
    return evalLocalString(consts.get(u.text), consts, depth + 1)
  }
  if (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression) && consts.has(u.expression.text)) {
    const obj = unwrap(consts.get(u.expression.text))
    if (obj && ts.isObjectLiteralExpression(obj)) {
      const init = getPropertyInit(obj, u.name.text)
      if (init && ts.isExpression(init)) return evalLocalString(init, consts, depth + 1)
    }
  }
  return null
}

const SALES_DICTIONARY_COMMAND_PREFIX: Record<string, string> = {
  'order-status': 'sales.order-statuses',
  'order-line-status': 'sales.order-line-statuses',
  'shipment-status': 'sales.shipment-statuses',
  'payment-status': 'sales.payment-statuses',
  'adjustment-kind': 'sales.adjustment-kinds',
}

function evalStringCtx(node: ts.Node | undefined, ctx: FileContext, depth = 0): string | null {
  if (!node || depth > 8 || !ts.isExpression(node)) return null
  const u = unwrap(node)
  if (!u) return null
  if (ts.isStringLiteralLike(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text
  if (ts.isTemplateExpression(u)) {
    let out = u.head.text
    for (const span of u.templateSpans) {
      const part = evalStringCtx(span.expression, ctx, depth + 1)
      if (part === null) return null
      out += part + span.literal.text
    }
    return out
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalStringCtx(u.left, ctx, depth + 1)
    const right = evalStringCtx(u.right, ctx, depth + 1)
    if (left !== null && right !== null) return left + right
  }
  if (ts.isIdentifier(u)) {
    if (ctx.importedStrings.has(u.text)) return ctx.importedStrings.get(u.text) ?? null
    if (ctx.consts.has(u.text)) return evalStringCtx(ctx.consts.get(u.text), ctx, depth + 1)
  }
  if (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression)) {
    const objName = u.expression.text
    const key = u.name.text
    if (ctx.importedMaps.has(objName) && ctx.importedMaps.get(objName)?.has(key)) {
      return ctx.importedMaps.get(objName)?.get(key) ?? null
    }
    if (ctx.consts.has(objName)) {
      const obj = unwrap(ctx.consts.get(objName))
      if (obj && ts.isObjectLiteralExpression(obj)) {
        const init = getPropertyInit(obj, key)
        if (init && ts.isExpression(init)) return evalStringCtx(init, ctx, depth + 1)
      }
      if (
        key === 'commandPrefix' &&
        obj &&
        ts.isCallExpression(obj) &&
        ts.isIdentifier(unwrap(obj.expression)!) &&
        (unwrap(obj.expression) as ts.Identifier).text === 'getSalesDictionaryDefinition' &&
        obj.arguments[0]
      ) {
        const kind = evalStringCtx(obj.arguments[0], ctx, depth + 1)
        if (kind && SALES_DICTIONARY_COMMAND_PREFIX[kind]) {
          return SALES_DICTIONARY_COMMAND_PREFIX[kind]
        }
      }
    }
  }
  return null
}

function evalFeatureReq(
  node: ts.Node | undefined,
  ctx: FileContext,
  depth = 0,
): { ok: true; isNested: boolean; groups: string[][] } | { ok: false; reason: string } {
  if (!node || depth > 8 || !ts.isExpression(node)) return { ok: false, reason: 'missing' }
  const u = unwrap(node)
  if (!u) return { ok: false, reason: 'missing' }
  if (ts.isIdentifier(u)) {
    const imported = ctx.importedArrays.get(u.text)
    if (imported) {
      if (imported.length === 0 || imported.some((item) => !item.trim())) {
        return { ok: false, reason: 'empty-or-blank-imported-array' }
      }
      return { ok: true, isNested: false, groups: [[...imported]] }
    }
    if (ctx.consts.has(u.text)) return evalFeatureReq(ctx.consts.get(u.text), ctx, depth + 1)
  }
  if (!ts.isArrayLiteralExpression(u)) {
    return { ok: false, reason: `not-array:${ts.SyntaxKind[u.kind]}` }
  }
  if (u.elements.length === 0) return { ok: false, reason: 'empty-array' }
  const first = unwrap(u.elements[0])
  const firstIsArray =
    Boolean(first && ts.isArrayLiteralExpression(first)) ||
    Boolean(
      first &&
        ts.isIdentifier(first) &&
        ((ctx.importedArrays.has(first.text)) ||
          (ctx.consts.has(first.text) &&
            (() => {
              const resolved = unwrap(ctx.consts.get(first.text))
              return Boolean(resolved && ts.isArrayLiteralExpression(resolved))
            })())),
    )
  if (firstIsArray) {
    const groups: string[][] = []
    for (const el of u.elements) {
      const sub = evalFeatureReq(el, ctx, depth + 1)
      if (!sub.ok) return sub
      if (sub.isNested) return { ok: false, reason: 'triple-nested-array' }
      groups.push(sub.groups[0])
    }
    return { ok: true, isNested: true, groups }
  }
  const items: string[] = []
  for (const el of u.elements) {
    if (ts.isSpreadElement(el)) {
      const sub = evalFeatureReq(el.expression, ctx, depth + 1)
      if (!sub.ok || sub.isNested) return { ok: false, reason: 'invalid-spread' }
      items.push(...sub.groups[0])
      continue
    }
    const str = evalStringCtx(el, ctx, depth + 1)
    if (str === null) return { ok: false, reason: 'non-string-feature' }
    if (!str.trim()) return { ok: false, reason: 'blank-feature' }
    items.push(str)
  }
  if (items.length === 0) return { ok: false, reason: 'empty-feature-set' }
  return { ok: true, isNested: false, groups: [items] }
}

function collectObjectProps(
  obj: ts.ObjectLiteralExpression,
  ctx: FileContext,
  depth = 0,
): { ok: true; props: Map<string, ts.ObjectLiteralElementLike> } | { ok: false; reason: string } {
  if (depth > 8) return { ok: false, reason: 'spread-depth-exceeded' }
  const props = new Map<string, ts.ObjectLiteralElementLike>()
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      let sub: ts.Expression | undefined = unwrap(prop.expression)
      let hops = depth
      while (sub && ts.isIdentifier(sub) && ctx.consts.has(sub.text)) {
        if (hops >= 8) return { ok: false, reason: 'spread-depth-exceeded' }
        sub = unwrap(ctx.consts.get(sub.text))
        hops += 1
      }
      if (!sub || !ts.isObjectLiteralExpression(sub)) {
        return { ok: false, reason: `unresolved-spread:${prop.expression.getText()}` }
      }
      const nested = collectObjectProps(sub, ctx, hops + 1)
      if (!nested.ok) return nested
      for (const [k, v] of nested.props) {
        props.set(k, v)
      }
    } else {
      const name = getPropName(prop)
      if (name) props.set(name, prop)
    }
  }
  return { ok: true, props }
}

function evalReplayAuth(node: ts.Node | undefined, ctx: FileContext, depth = 0): ParsedPolicy | null {
  if (!node || depth > 8 || !ts.isExpression(node)) return null
  const u = unwrap(node)
  if (!u) return null
  if (ts.isIdentifier(u) && ctx.consts.has(u.text)) {
    return evalReplayAuth(ctx.consts.get(u.text), ctx, depth + 1)
  }
  if (!ts.isObjectLiteralExpression(u)) {
    return { kind: 'unresolved', reason: `non-object:${ts.SyntaxKind[u.kind]}` }
  }
  const collected = collectObjectProps(u, ctx, depth)
  if (!collected.ok) {
    return { kind: 'unresolved', reason: collected.reason }
  }
  const { props } = collected
  const initOf = (name: string): ts.Expression | ts.ObjectLiteralElementLike | undefined => {
    const prop = props.get(name)
    if (!prop) return undefined
    if (ts.isPropertyAssignment(prop)) return unwrap(prop.initializer)
    if (ts.isShorthandPropertyAssignment(prop)) return prop.name
    return prop
  }
  if (initOf('deny')?.kind === ts.SyntaxKind.TrueKeyword) return { kind: 'deny' }
  if (initOf('custom')?.kind === ts.SyntaxKind.TrueKeyword) {
    return { kind: 'custom' }
  }
  const result: Extract<ParsedPolicy, { kind: 'declarative' }> = {
    kind: 'declarative',
    requireSuperAdmin: initOf('requireSuperAdmin')?.kind === ts.SyntaxKind.TrueKeyword,
    tenantWide: initOf('tenantWide')?.kind === ts.SyntaxKind.TrueKeyword,
    hasResolveScope: props.has('resolveScope'),
    errors: [],
  }
  for (const key of ['features', 'selfUndoFeatures', 'undoFeatures', 'redoFeatures'] as const) {
    const fieldNode = initOf(key)
    if (fieldNode !== undefined) {
      const parsed = evalFeatureReq(fieldNode, ctx, depth + 1)
      if (!parsed.ok) result.errors.push(`${key}:${parsed.reason}`)
      else result[key] = parsed.groups
    }
  }
  return result
}

function collectFileContext(
  file: string,
  sf: ts.SourceFile,
  fileSet: Set<string>,
  exportedStrings: Map<string, Map<string, string>>,
  exportedStringMaps: Map<string, Map<string, Map<string, string>>>,
  exportedStringArrays: Map<string, Map<string, string[]>>,
  atNode: ts.Node = sf,
): FileContext {
  const consts = new Map<string, ts.Expression>()
  const funcs = new Map<string, ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression>()
  const importedStrings = new Map<string, string>()
  const importedMaps = new Map<string, Map<string, string>>()
  const importedArrays = new Map<string, string[]>()

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      const target = resolveImportPath(file, stmt.moduleSpecifier.text, fileSet)
      if (target) {
        const tsMap = exportedStrings.get(target)
        const toMap = exportedStringMaps.get(target)
        const taMap = exportedStringArrays.get(target)
        for (const el of stmt.importClause.namedBindings.elements) {
          const orig = (el.propertyName ?? el.name).text
          const local = el.name.text
          const strVal = tsMap?.get(orig)
          if (strVal !== undefined) importedStrings.set(local, strVal)
          const mapVal = toMap?.get(orig)
          if (mapVal !== undefined) importedMaps.set(local, mapVal)
          const arrVal = taMap?.get(orig)
          if (arrVal !== undefined) importedArrays.set(local, arrVal)
        }
      }
    }
  }

  const scopes: ts.Node[] = []
  for (let current: ts.Node | undefined = atNode; current; current = current.parent) {
    if (ts.isSourceFile(current) || ts.isBlock(current) || ts.isFunctionLike(current)) scopes.unshift(current)
  }
  const boundNames = new Set([...importedStrings.keys(), ...importedMaps.keys(), ...importedArrays.keys()])
  for (const scope of scopes) {
    const declaredNames = new Set<string>()
    const inheritedNames = new Set(boundNames)
    const clearBinding = (name: string): void => {
      consts.delete(name)
      funcs.delete(name)
      importedStrings.delete(name)
      importedMaps.delete(name)
      importedArrays.delete(name)
    }
    const bindName = (name: ts.BindingName, initializer?: ts.Expression, immutable = false): void => {
      if (!ts.isIdentifier(name)) {
        for (const element of name.elements) {
          if (ts.isBindingElement(element)) bindName(element.name)
        }
        return
      }
      clearBinding(name.text)
      boundNames.add(name.text)
      if (declaredNames.has(name.text) || inheritedNames.has(name.text)) return
      declaredNames.add(name.text)
      const init = immutable && initializer ? unwrap(initializer) : undefined
      if (!init) return
      consts.set(name.text, init)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) funcs.set(name.text, init)
    }
    if (ts.isFunctionLike(scope)) {
      for (const parameter of scope.parameters) bindName(parameter.name)
    }
    if (!ts.isSourceFile(scope) && !ts.isBlock(scope)) continue
    for (const statement of scope.statements) {
      if (ts.isVariableStatement(statement)) {
        const immutable = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
        for (const declaration of statement.declarationList.declarations) {
          bindName(declaration.name, declaration.initializer, immutable)
        }
      } else if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        const name = statement.name.text
        clearBinding(name)
        boundNames.add(name)
        if (declaredNames.has(name) || inheritedNames.has(name)) continue
        declaredNames.add(name)
        funcs.set(name, statement)
      }
    }
  }
  return { consts, funcs, importedStrings, importedMaps, importedArrays }
}

function parseMetadataObj(
  obj: ts.Node | undefined,
  ctx: FileContext,
): Record<string, RouteMethodMeta> {
  if (!obj || !ts.isExpression(obj)) return {}
  let u = unwrap(obj)
  if (u && ts.isIdentifier(u) && ctx.consts.has(u.text)) u = unwrap(ctx.consts.get(u.text))
  if (!u || !ts.isObjectLiteralExpression(u)) return {}
  const out: Record<string, RouteMethodMeta> = {}
  for (const prop of u.properties) {
    const method = getPropName(prop)
    if (!method) continue
    let val = ts.isPropertyAssignment(prop) ? unwrap(prop.initializer) : undefined
    if (val && ts.isIdentifier(val) && ctx.consts.has(val.text)) val = unwrap(ctx.consts.get(val.text))
    if (!val || !ts.isObjectLiteralExpression(val)) continue
    const reqNode = getPropertyInit(val, 'requireFeatures')
    const reqAuthNode = getPropertyInit(val, 'requireAuth')
    let features: string[] | null = null
    if (reqNode) {
      const parsed = evalFeatureReq(reqNode, ctx)
      if (parsed.ok) features = parsed.groups[0]
    }
    const requireAuth =
      reqAuthNode?.kind === ts.SyntaxKind.FalseKeyword
        ? false
        : reqAuthNode?.kind === ts.SyntaxKind.TrueKeyword
          ? true
          : undefined
    out[method] = { features, requireAuth }
  }
  return out
}

function buildRepoIndex(sourceOverrides?: Record<string, string>): RepoIndex {
  const readSource = (file: string): string => sourceOverrides?.[file] ?? readFileSync(resolve(repoRoot, file), 'utf8')
  const sourceFiles = sourceOverrides ? Object.keys(sourceOverrides).sort() : fg
    .sync(SOURCE_GLOB, { cwd: repoRoot, ignore: SOURCE_IGNORE })
    .sort((a, b) => a.localeCompare(b))
  const fileSet = new Set(sourceFiles)

  const exportedStrings = new Map<string, Map<string, string>>()
  const exportedStringMaps = new Map<string, Map<string, Map<string, string>>>()
  const exportedStringArrays = new Map<string, Map<string, string[]>>()
  const pendingReExports: Array<{
    file: string
    exportName: string
    sourceFile: string
    sourceName: string
  }> = []

  // Pass 0: index exported string constants, string maps, and string arrays
  for (const file of sourceFiles) {
    const text = readSource(file)
    if (!/export\s+(?:const\s+|\{)/.test(text)) continue
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const localConsts = new Map<string, ts.Expression>()
    const localImports = new Map<string, { sourceFile: string; sourceName: string }>()
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.importClause?.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings)
      ) {
        const target = resolveImportPath(file, stmt.moduleSpecifier.text, fileSet)
        if (target) {
          for (const el of stmt.importClause.namedBindings.elements) {
            if (el.isTypeOnly) continue
            localImports.set(el.name.text, {
              sourceFile: target,
              sourceName: (el.propertyName ?? el.name).text,
            })
          }
        }
      } else if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const init = unwrap(decl.initializer)
            if (init) localConsts.set(decl.name.text, init)
          }
        }
      }
    }
    const sMap = new Map<string, string>()
    const oMap = new Map<string, Map<string, string>>()
    const aMap = new Map<string, string[]>()
    const indexExportedBinding = (exportName: string, init: ts.Expression): void => {
      const strVal = evalLocalString(init, localConsts)
      if (strVal !== null) {
        sMap.set(exportName, strVal)
      } else if (ts.isArrayLiteralExpression(init)) {
        const items: string[] = []
        let allStrings = true
        for (const el of init.elements) {
          const sv = evalLocalString(el, localConsts)
          if (sv === null) {
            allStrings = false
            break
          }
          items.push(sv)
        }
        if (allStrings && items.length > 0) aMap.set(exportName, items)
      } else if (ts.isObjectLiteralExpression(init)) {
        const props = new Map<string, string>()
        for (const prop of init.properties) {
          const pn = getPropName(prop)
          if (pn && ts.isPropertyAssignment(prop)) {
            const pv = evalLocalString(prop.initializer, localConsts)
            if (pv !== null) props.set(pn, pv)
          }
        }
        if (props.size > 0) oMap.set(exportName, props)
      }
    }
    for (const stmt of sf.statements) {
      if (
        ts.isVariableStatement(stmt) &&
        (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
        stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
          const init = unwrap(decl.initializer)
          if (!init) continue
          indexExportedBinding(decl.name.text, init)
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        !stmt.isTypeOnly &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const target = resolveImportPath(file, stmt.moduleSpecifier.text, fileSet)
          if (target) {
            for (const el of stmt.exportClause.elements) {
              if (el.isTypeOnly) continue
              pendingReExports.push({
                file,
                exportName: el.name.text,
                sourceFile: target,
                sourceName: (el.propertyName ?? el.name).text,
              })
            }
          }
        } else if (!stmt.moduleSpecifier) {
          for (const el of stmt.exportClause.elements) {
            if (el.isTypeOnly) continue
            const localName = (el.propertyName ?? el.name).text
            const init = localConsts.get(localName)
            if (init) {
              indexExportedBinding(el.name.text, init)
            } else {
              const imported = localImports.get(localName)
              if (imported) {
                pendingReExports.push({
                  file,
                  exportName: el.name.text,
                  sourceFile: imported.sourceFile,
                  sourceName: imported.sourceName,
                })
              }
            }
          }
        }
      }
    }
    if (sMap.size > 0) exportedStrings.set(file, sMap)
    if (oMap.size > 0) exportedStringMaps.set(file, oMap)
    if (aMap.size > 0) exportedStringArrays.set(file, aMap)
  }

  // Resolve chained re-exports (e.g. `import { X } from './a'; export { X }` or `export { X } from './a'`)
  for (let round = 0; round < 4; round += 1) {
    let changed = false
    for (const entry of pendingReExports) {
      const strVal = exportedStrings.get(entry.sourceFile)?.get(entry.sourceName)
      if (strVal !== undefined) {
        let dest = exportedStrings.get(entry.file)
        if (!dest) {
          dest = new Map<string, string>()
          exportedStrings.set(entry.file, dest)
        }
        if (!dest.has(entry.exportName)) {
          dest.set(entry.exportName, strVal)
          changed = true
        }
      }
      const mapVal = exportedStringMaps.get(entry.sourceFile)?.get(entry.sourceName)
      if (mapVal !== undefined) {
        let dest = exportedStringMaps.get(entry.file)
        if (!dest) {
          dest = new Map<string, Map<string, string>>()
          exportedStringMaps.set(entry.file, dest)
        }
        if (!dest.has(entry.exportName)) {
          dest.set(entry.exportName, mapVal)
          changed = true
        }
      }
      const arrVal = exportedStringArrays.get(entry.sourceFile)?.get(entry.sourceName)
      if (arrVal !== undefined) {
        let dest = exportedStringArrays.get(entry.file)
        if (!dest) {
          dest = new Map<string, string[]>()
          exportedStringArrays.set(entry.file, dest)
        }
        if (!dest.has(entry.exportName)) {
          dest.set(entry.exportName, arrVal)
          changed = true
        }
      }
    }
    if (!changed) break
  }

  // Pass 1: collect all declared ACL features across workspace
  const aclFiles = sourceOverrides ? sourceFiles.filter((file) => file.endsWith('/acl.ts')) : fg
    .sync('{apps/*,packages/*,packages/create-app/template}/src/**/acl.ts', {
      cwd: repoRoot,
      ignore: SOURCE_IGNORE,
    })
    .sort((a, b) => a.localeCompare(b))
  const declaredAclFeatures = new Set<string>()
  for (const file of aclFiles) {
    const text = readSource(file)
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const visitAcl = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
        node.name.text === 'id'
      ) {
        const val = unwrap(node.initializer)
        if (val && ts.isStringLiteralLike(val)) declaredAclFeatures.add(val.text)
      }
      ts.forEachChild(node, visitAcl)
    }
    visitAcl(sf)
  }

  // Pass 2: collect all commands, makeCrudRoute links, and route metadata
  const commands: ParsedCommand[] = []
  const commandsById = new Map<string, ParsedCommand[]>()
  const unparsedRegistrations: Array<{ file: string; line: number; text: string }> = []
  const makeCrudLinks: MakeCrudLink[] = []
  const makeCrudFiles = new Set<string>()
  const routeMetadataCache = new Map<string, Record<string, RouteMethodMeta>>()

  const registerParsedCommand = (rec: ParsedCommand): void => {
    commands.push(rec)
    if (rec.isUndoableCandidate) {
      const existing = commandsById.get(rec.id) ?? []
      existing.push(rec)
      commandsById.set(rec.id, existing)
    }
  }

  for (const file of sourceFiles) {
    const text = readSource(file)
    const hasCommands = /\b(?:registerCommand|registerDictionaryEntryCommands|commandRegistry\s*\.\s*register)\b/.test(text)
    const hasCrud = /\b(?:makeCrudRoute|makeActivityRoute|makeStatusDictionaryRoute|makeSalesLineRoute)\b/.test(text)
    if (!hasCommands && !hasCrud) continue

    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const expr = unwrap(node.expression)
        const callee =
          expr && ts.isIdentifier(expr)
            ? expr.text
            : expr && ts.isPropertyAccessExpression(expr)
              ? expr.name.text
              : null
        const isCommandRegistryRegister = Boolean(
          expr &&
            ts.isPropertyAccessExpression(expr) &&
            expr.name.text === 'register' &&
            (() => {
              const receiver = unwrap(expr.expression)
              return Boolean(
                receiver &&
                  ((ts.isIdentifier(receiver) && receiver.text === 'commandRegistry') ||
                    (ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'commandRegistry')),
              )
            })(),
        )
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        const ctx = collectFileContext(file, sf, fileSet, exportedStrings, exportedStringMaps, exportedStringArrays, node)
        const enclosingFunction = node.parent?.parent?.parent

        if ((callee === 'registerCommand' || isCommandRegistryRegister) && node.arguments.length >= 1) {
          if (
            file === 'packages/core/src/modules/dictionaries/commands/factory.ts' ||
            (file === 'packages/shared/src/lib/commands/registry.ts' && isCommandRegistryRegister
              && enclosingFunction && ts.isFunctionDeclaration(enclosingFunction) && enclosingFunction.name?.text === 'registerCommand'
              && ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === 'handler')
          ) {
            ts.forEachChild(node, visit)
            return
          }
          let arg = unwrap(node.arguments[0])
          let wrapperKind: 'withRequiredFeatures' | null = null
          let wrapperFeatures: ReturnType<typeof evalFeatureReq> | null = null

          if (arg && ts.isCallExpression(arg)) {
            const wExpr = unwrap(arg.expression)
            const wName = wExpr && ts.isIdentifier(wExpr) ? wExpr.text : null
            if (wName === 'withRequiredFeatures' && arg.arguments.length >= 2) {
              wrapperKind = 'withRequiredFeatures'
              wrapperFeatures = evalFeatureReq(arg.arguments[1], ctx)
              arg = unwrap(arg.arguments[0])
            }
          }

          let handlerObj: ts.Expression | undefined = arg
          if (handlerObj && ts.isIdentifier(handlerObj) && ctx.consts.has(handlerObj.text)) {
            handlerObj = unwrap(ctx.consts.get(handlerObj.text))
          }
          if (handlerObj && ts.isCallExpression(handlerObj)) {
            const fnExpr = unwrap(handlerObj.expression)
            if (fnExpr && ts.isIdentifier(fnExpr) && ctx.funcs.has(fnExpr.text)) {
              const retObj = getReturnedObjectLiteral(ctx.funcs.get(fnExpr.text))
              if (retObj) handlerObj = retObj
            }
          }

          if (!handlerObj || !ts.isObjectLiteralExpression(handlerObj)) {
            unparsedRegistrations.push({ file, line, text: node.getText(sf).slice(0, 140) })
            ts.forEachChild(node, visit)
            return
          }

          // Collect effective properties in JS source order (direct properties and spreads:
          // writeHandlers, local helper functions, local const objects) so later entries
          // override earlier ones.
          let writeHandlersEntity: string | null = null
          const effectiveProps = new Map<string, ts.ObjectLiteralElementLike>()
          const collectEffectiveProps = (obj: ts.ObjectLiteralExpression, depth = 0): void => {
            if (depth > 4) {
              unparsedRegistrations.push({
                file,
                line,
                text: `spread depth exceeded in registerCommand: ${obj.getText().slice(0, 120)}`,
              })
              return
            }
            for (const prop of obj.properties) {
              if (!ts.isSpreadAssignment(prop)) {
                const propName = getPropName(prop)
                if (propName) effectiveProps.set(propName, prop)
                continue
              }
              const spreadExpr = unwrap(prop.expression)
              if (!spreadExpr) {
                unparsedRegistrations.push({
                  file,
                  line,
                  text: `unresolved spread in registerCommand: ${prop.getText().slice(0, 120)}`,
                })
                continue
              }
              if (ts.isCallExpression(spreadExpr)) {
                const sExpr = unwrap(spreadExpr.expression)
                const sCallee = sExpr && ts.isIdentifier(sExpr) ? sExpr.text : null
                if (sCallee === 'writeHandlers' && spreadExpr.arguments.length >= 1) {
                  const resolvedEntity = evalStringCtx(spreadExpr.arguments[0], ctx)
                  if (resolvedEntity !== null) {
                    writeHandlersEntity = resolvedEntity
                    effectiveProps.delete('replayAuthorization')
                  } else {
                    unparsedRegistrations.push({
                      file,
                      line,
                      text: `unresolvable writeHandlers entity in registerCommand: ${prop.getText().slice(0, 120)}`,
                    })
                  }
                } else if (sCallee && ctx.funcs.has(sCallee)) {
                  const retObj = getReturnedObjectLiteral(ctx.funcs.get(sCallee))
                  if (retObj) {
                    collectEffectiveProps(retObj, depth + 1)
                  } else {
                    unparsedRegistrations.push({
                      file,
                      line,
                      text: `unresolvable spread call return in registerCommand: ${prop.getText().slice(0, 120)}`,
                    })
                  }
                } else {
                  unparsedRegistrations.push({
                    file,
                    line,
                    text: `unrecognized spread call in registerCommand: ${prop.getText().slice(0, 120)}`,
                  })
                }
              } else if (ts.isIdentifier(spreadExpr) && ctx.consts.has(spreadExpr.text)) {
                const target = unwrap(ctx.consts.get(spreadExpr.text))
                if (target && ts.isObjectLiteralExpression(target)) {
                  collectEffectiveProps(target, depth + 1)
                } else {
                  unparsedRegistrations.push({
                    file,
                    line,
                    text: `non-literal const spread in registerCommand: ${prop.getText().slice(0, 120)}`,
                  })
                }
              } else {
                unparsedRegistrations.push({
                  file,
                  line,
                  text: `unresolved spread in registerCommand: ${prop.getText().slice(0, 120)}`,
                })
              }
            }
          }
          collectEffectiveProps(handlerObj)

          const hasProp = (name: string): boolean => effectiveProps.has(name)
          const getInit = (name: string): ts.Node | undefined => {
            const prop = effectiveProps.get(name)
            if (!prop) return undefined
            if (ts.isPropertyAssignment(prop)) return unwrap(prop.initializer)
            if (ts.isShorthandPropertyAssignment(prop)) return prop.name
            return prop
          }

          const resolvedId = evalStringCtx(getInit('id'), ctx)
          const ids = resolvedId
            ? [resolvedId]
            : file.endsWith('command-recovery-fixture/route.ts')
              ? ['example.qa_recovery.create']
              : []

          const isUndoableNode = getInit('isUndoable')
          const isExplicitFalse = Boolean(
            isUndoableNode && isUndoableNode.kind === ts.SyntaxKind.FalseKeyword,
          )
          const hasUndo = hasProp('undo') || Boolean(writeHandlersEntity)
          const hasRedo = hasProp('redo') || Boolean(writeHandlersEntity)
          const hasAuthorizeReplay = hasProp('authorizeReplay') || Boolean(writeHandlersEntity)

          let policy: ParsedPolicy | null = null
          const policyNode = getInit('replayAuthorization')
          if (wrapperKind === 'withRequiredFeatures') {
            policy =
              wrapperFeatures && wrapperFeatures.ok
                ? {
                    kind: 'declarative',
                    requireSuperAdmin: false,
                    tenantWide: false,
                    hasResolveScope: true,
                    features: wrapperFeatures.groups,
                    errors: policyNode
                      ? ['inner handler wrapped by withRequiredFeatures also defines dead replayAuthorization']
                      : [],
                  }
                : { kind: 'unresolved', reason: `withRequiredFeatures:${wrapperFeatures && !wrapperFeatures.ok ? wrapperFeatures.reason : 'unknown'}` }
          } else if (policyNode) {
            policy = evalReplayAuth(policyNode, ctx)
          } else if (writeHandlersEntity) {
            const feat =
              writeHandlersEntity === 'rule' ? 'business_rules.manage' : 'business_rules.manage_sets'
            policy = {
              kind: 'declarative',
              requireSuperAdmin: false,
              tenantWide: false,
              hasResolveScope: false,
              features: [[feat]],
              errors: [],
            }
          }

          const isUndoableCandidate = hasRedo || (!isExplicitFalse && hasUndo)
          for (const cid of ids.length > 0 ? ids : [`<unresolved@${file}:${line}>`]) {
            registerParsedCommand({
              id: cid,
              file,
              line,
              isExplicitFalse,
              hasUndo,
              hasRedo,
              isUndoableCandidate,
              hasAuthorizeReplay,
              policy,
            })
          }
        } else if (callee === 'registerDictionaryEntryCommands' && node.arguments.length >= 1) {
          const cfg = unwrap(node.arguments[0])
          if (!cfg || !ts.isObjectLiteralExpression(cfg)) {
            unparsedRegistrations.push({
              file,
              line,
              text: 'non-object registerDictionaryEntryCommands config',
            })
          } else {
            const reqNode = getPropertyInit(cfg, 'requiredFeatures')
            const authNode = getPropertyInit(cfg, 'replayAuthorization')
            const req = reqNode ? evalFeatureReq(reqNode, ctx) : null
            const auth = authNode ? evalReplayAuth(authNode, ctx) : null
            const prefixStr = evalStringCtx(getPropertyInit(cfg, 'commandPrefix'), ctx)
            const prefixes = prefixStr
              ? [prefixStr]
              : file === 'packages/core/src/modules/sales/commands/statuses.ts'
                ? [
                    'sales.order-statuses',
                    'sales.order-line-statuses',
                    'sales.shipment-statuses',
                    'sales.payment-statuses',
                    'sales.adjustment-kinds',
                  ]
                : []
            if (prefixes.length === 0) {
              unparsedRegistrations.push({
                file,
                line,
                text: 'dynamic registerDictionaryEntryCommands commandPrefix',
              })
            }
            const policy: ParsedPolicy | null =
              auth ??
              (req && req.ok
                ? {
                    kind: 'declarative',
                    requireSuperAdmin: false,
                    tenantWide: false,
                    hasResolveScope: false,
                    features: req.groups,
                    errors: [],
                  }
                : null)
            for (const prefix of prefixes) {
              for (const op of ['create', 'update', 'delete'] as const) {
                registerParsedCommand({
                  id: `${prefix}.${op}`,
                  file,
                  line,
                  isExplicitFalse: false,
                  hasUndo: true,
                  hasRedo: true,
                  isUndoableCandidate: true,
                  hasAuthorizeReplay: false,
                  policy,
                })
              }
            }
          }
        } else if (callee === 'makeCrudRoute' && node.arguments.length >= 1) {
          let cfg = unwrap(node.arguments[0])
          if (cfg && ts.isIdentifier(cfg) && ctx.consts.has(cfg.text)) {
            cfg = unwrap(ctx.consts.get(cfg.text))
          }
          if (cfg && ts.isObjectLiteralExpression(cfg)) {
            makeCrudFiles.add(file)
            for (const prop of cfg.properties) {
              if (!ts.isSpreadAssignment(prop)) continue
              const spreadExpr = unwrap(prop.expression)
              if (
                spreadExpr &&
                ts.isCallExpression(spreadExpr) &&
                ts.isIdentifier(unwrap(spreadExpr.expression)!) &&
                (unwrap(spreadExpr.expression) as ts.Identifier).text === 'buildDocumentCrudOptions' &&
                spreadExpr.arguments[0]
              ) {
                const docOpts = unwrap(spreadExpr.arguments[0])
                if (docOpts && ts.isObjectLiteralExpression(docOpts)) {
                  const manageFeat = evalStringCtx(getPropertyInit(docOpts, 'manageFeature'), ctx)
                  const docMeta: Record<string, RouteMethodMeta> = manageFeat
                    ? {
                        POST: { features: [manageFeat], requireAuth: true },
                        PUT: { features: [manageFeat], requireAuth: true },
                        DELETE: { features: [manageFeat], requireAuth: true },
                      }
                    : {}
                  for (const [act, key] of [
                    ['create', 'createCommandId'],
                    ['update', 'updateCommandId'],
                    ['delete', 'deleteCommandId'],
                  ] as const) {
                    const cmdId = evalStringCtx(getPropertyInit(docOpts, key), ctx)
                    if (cmdId) makeCrudLinks.push({ file, action: act, commandId: cmdId, meta: docMeta })
                  }
                }
              }
            }
            const meta = parseMetadataObj(getPropertyInit(cfg, 'metadata'), ctx)
            let acts = getPropertyInit(cfg, 'actions')
            if (acts && ts.isIdentifier(acts) && ctx.consts.has(acts.text)) {
              acts = unwrap(ctx.consts.get(acts.text))
            }
            if (acts && ts.isObjectLiteralExpression(acts)) {
              for (const act of ['create', 'update', 'delete'] as const) {
                let actObj = getPropertyInit(acts, act)
                if (actObj && ts.isIdentifier(actObj) && ctx.consts.has(actObj.text)) {
                  actObj = unwrap(ctx.consts.get(actObj.text))
                }
                if (actObj && ts.isObjectLiteralExpression(actObj)) {
                  const cmdId = evalStringCtx(getPropertyInit(actObj, 'commandId'), ctx)
                  if (cmdId) makeCrudLinks.push({ file, action: act, commandId: cmdId, meta })
                }
              }
            }
          }
        } else if (callee === 'makeActivityRoute' && node.arguments.length >= 1) {
          const cfg = unwrap(node.arguments[0])
          if (cfg && ts.isObjectLiteralExpression(cfg)) {
            makeCrudFiles.add(file)
            const prefix = evalStringCtx(getPropertyInit(cfg, 'commandPrefix'), ctx)
            const feats = getPropertyInit(cfg, 'features')
            const manage =
              feats && ts.isObjectLiteralExpression(feats)
                ? evalStringCtx(getPropertyInit(feats, 'manage'), ctx)
                : null
            if (prefix && manage) {
              const meta: Record<string, RouteMethodMeta> = {
                POST: { features: [manage], requireAuth: true },
                PUT: { features: [manage], requireAuth: true },
                DELETE: { features: [manage], requireAuth: true },
              }
              for (const act of ['create', 'update', 'delete'] as const) {
                makeCrudLinks.push({ file, action: act, commandId: `${prefix}.${act}`, meta })
              }
            }
          }
        } else if (callee === 'makeStatusDictionaryRoute' && node.arguments.length >= 1) {
          const cfg = unwrap(node.arguments[0])
          if (cfg && ts.isObjectLiteralExpression(cfg)) {
            makeCrudFiles.add(file)
            const kind = evalStringCtx(getPropertyInit(cfg, 'kind'), ctx)
            const prefixByKind: Record<string, string> = {
              'order-status': 'sales.order-statuses',
              'order-line-status': 'sales.order-line-statuses',
              'shipment-status': 'sales.shipment-statuses',
              'payment-status': 'sales.payment-statuses',
              'adjustment-kind': 'sales.adjustment-kinds',
            }
            const prefix = kind ? prefixByKind[kind] : undefined
            if (prefix) {
              const meta: Record<string, RouteMethodMeta> = {
                POST: { features: ['sales.settings.manage'], requireAuth: true },
                PUT: { features: ['sales.settings.manage'], requireAuth: true },
                DELETE: { features: ['sales.settings.manage'], requireAuth: true },
              }
              for (const act of ['create', 'update', 'delete'] as const) {
                makeCrudLinks.push({ file, action: act, commandId: `${prefix}.${act}`, meta })
              }
            }
          }
        } else if (callee === 'makeSalesLineRoute' && node.arguments.length >= 1) {
          const cfg = unwrap(node.arguments[0])
          if (cfg && ts.isObjectLiteralExpression(cfg)) {
            makeCrudFiles.add(file)
            const prefix = evalStringCtx(getPropertyInit(cfg, 'commandPrefix'), ctx)
            const feats = getPropertyInit(cfg, 'features')
            const manage =
              feats && ts.isObjectLiteralExpression(feats)
                ? evalStringCtx(getPropertyInit(feats, 'manage'), ctx)
                : null
            if (prefix && manage) {
              const meta: Record<string, RouteMethodMeta> = {
                POST: { features: [manage], requireAuth: true },
                PUT: { features: [manage], requireAuth: true },
                DELETE: { features: [manage], requireAuth: true },
              }
              makeCrudLinks.push({ file, action: 'create', commandId: `${prefix}.upsert`, meta })
              makeCrudLinks.push({ file, action: 'update', commandId: `${prefix}.upsert`, meta })
              makeCrudLinks.push({ file, action: 'delete', commandId: `${prefix}.delete`, meta })
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  // Pass 3: scan all custom commandBus.execute(...) and executeCommand(...) dispatches
  const makeCrudLinkedPairs = new Set(makeCrudLinks.map((link) => `${link.file}::${link.commandId}`))
  const customDispatches = new Map<string, Set<string>>()
  const unresolvedApiCommandBusDispatches: Array<{ file: string; line: number; text: string }> = []
  const COMMAND_BUS_RECEIVER_RE = /commandBus|cmdBus|\bbus\b/i
  for (const file of sourceFiles) {
    const text = readSource(file)
    if (
      !text.includes('.execute(') &&
      !text.includes('.execute<') &&
      !text.includes('executeCommand(') &&
      !text.includes('executeCommand<')
    ) {
      continue
    }
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )

    const recordDispatch = (cmdId: string | null): void => {
      if (!cmdId || !commandsById.has(cmdId)) return
      if (makeCrudLinkedPairs.has(`${file}::${cmdId}`)) return
      const set = customDispatches.get(cmdId) ?? new Set<string>()
      set.add(file)
      customDispatches.set(cmdId, set)
    }

    const visitExec = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const expr = unwrap(node.expression)
        const ctx = collectFileContext(file, sf, fileSet, exportedStrings, exportedStringMaps, exportedStringArrays, node)
        if (
          expr &&
          ts.isPropertyAccessExpression(expr) &&
          expr.name.text === 'execute' &&
          node.arguments.length >= 1
        ) {
          const resolvedCmdId = evalStringCtx(node.arguments[0], ctx)
          if (resolvedCmdId !== null) {
            recordDispatch(resolvedCmdId)
          } else if (
            file.includes('/api/') &&
            COMMAND_BUS_RECEIVER_RE.test(expr.expression.getText(sf))
          ) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
            unresolvedApiCommandBusDispatches.push({
              file,
              line,
              text: node.getText(sf).slice(0, 140),
            })
          }
        } else if (
          expr &&
          ts.isIdentifier(expr) &&
          expr.text === 'executeCommand' &&
          node.arguments.length >= 1
        ) {
          const resolvedCmdId =
            evalStringCtx(node.arguments[0], ctx) ??
            (node.arguments.length >= 2 ? evalStringCtx(node.arguments[1], ctx) : null)
          if (resolvedCmdId !== null) {
            recordDispatch(resolvedCmdId)
          } else if (file.includes('/api/')) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
            unresolvedApiCommandBusDispatches.push({
              file,
              line,
              text: node.getText(sf).slice(0, 140),
            })
          }
        }
      }
      ts.forEachChild(node, visitExec)
    }
    visitExec(sf)
  }

  return {
    sourceFiles,
    fileSet,
    exportedStrings,
    exportedStringMaps,
    exportedStringArrays,
    commands,
    commandsById,
    unparsedRegistrations,
    makeCrudLinks,
    makeCrudFiles,
    customDispatches,
    unresolvedApiCommandBusDispatches,
    declaredAclFeatures,
    routeMetadataCache,
  }
}

function loadRouteMetadata(index: RepoIndex, file: string): Record<string, RouteMethodMeta> {
  const cached = index.routeMetadataCache.get(file)
  if (cached) return cached
  const text = readFileSync(resolve(repoRoot, file), 'utf8')
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const ctx = collectFileContext(
    file,
    sf,
    index.fileSet,
    index.exportedStrings,
    index.exportedStringMaps,
    index.exportedStringArrays,
  )
  const meta = parseMetadataObj(ctx.consts.get('metadata'), ctx)
  index.routeMetadataCache.set(file, meta)
  return meta
}

// ---------------------------------------------------------------------------
// Parity comparison helpers
// ---------------------------------------------------------------------------

function setsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const setA = new Set(a)
  return b.every((item) => setA.has(item))
}

function isSuperset(sup: readonly string[], sub: readonly string[]): boolean {
  const setSup = new Set(sup)
  return sub.every((item) => setSup.has(item))
}

function acceptsRouteFeatures(groups: FeatureGroups | undefined, routeFeats: readonly string[]): boolean {
  if (!groups) return false
  return groups.some((group) => isSuperset(routeFeats, group))
}

function hasNoWeakerAlternative(groups: FeatureGroups | undefined, routeFeats: readonly string[]): boolean {
  if (!groups) return true
  return groups.every((group) => isSuperset(group, routeFeats))
}

function normalizeGroups(groups: FeatureGroups): string[][] {
  return groups
    .map((group) => [...group].sort((a, b) => a.localeCompare(b)))
    .sort((a, b) => a.join(',').localeCompare(b.join(',')))
}

function checkOperationParity(params: {
  commandId: string
  policy: ParsedPolicy
  action: 'create' | 'update' | 'delete'
  routeFeatures: readonly string[]
  companionCreateFeatures?: readonly string[] | null
  companionDeleteFeatures?: readonly string[] | null
  allowedMultiRouteOrGroups?: FeatureGroups
}): string[] {
  const {
    commandId,
    policy,
    action,
    routeFeatures,
    companionCreateFeatures,
    companionDeleteFeatures,
    allowedMultiRouteOrGroups,
  } = params
  if (policy.kind !== 'declarative') {
    return [`non-declarative policy (${policy.kind})`]
  }

  const undoGroups = policy.undoFeatures ?? policy.features
  const selfUndoGroups = policy.selfUndoFeatures ?? undoGroups
  const redoGroups = policy.redoFeatures ?? policy.features
  const issues: string[] = []

  const checkPair = (label: string, groups: FeatureGroups | undefined, expected: readonly string[], allowStricter = false): void => {
    if (!policy.requireSuperAdmin && !allowStricter && !acceptsRouteFeatures(groups, expected)) {
      issues.push(`${label} rejects route features [${expected.join(', ')}]`)
    }
    if (!allowedMultiRouteOrGroups) {
      if (!hasNoWeakerAlternative(groups, expected)) {
        issues.push(`${label} allows weaker OR alternative than [${expected.join(', ')}]`)
      }
    } else if (groups) {
      if (!groups.some((group) => isSuperset(group, expected))) {
        issues.push(`${label} has no OR branch covering all route features [${expected.join(', ')}]`)
      }
      for (const group of groups) {
        if (
          !isSuperset(group, expected) &&
          !allowedMultiRouteOrGroups.some((allowed) => setsEqual(group, allowed))
        ) {
          issues.push(`${label} declares unpinned weaker OR branch [${group.join(', ')}] outside MULTI_ROUTE_OR_ALLOWLIST.allowedGroups`)
        }
      }
    }
  }

  if (action === 'update') {
    checkPair('undo', undoGroups, routeFeatures)
    checkPair('redo', redoGroups, routeFeatures)
    if (policy.selfUndoFeatures !== undefined) {
      checkPair('selfUndo', selfUndoGroups, routeFeatures)
    }
  } else if (action === 'create') {
    checkPair('redo', redoGroups, routeFeatures)
    const hasDistinctDelete = Boolean(
      companionDeleteFeatures && !setsEqual(routeFeatures, companionDeleteFeatures),
    )
    if (hasDistinctDelete && companionDeleteFeatures) {
      if (STRICT_DELETE_CREATE_COMMANDS.has(commandId)) {
        // Strict-delete create commands require at least DELETE (and optionally POST+DELETE) on undo, with no selfUndoFeatures weakening
        checkPair('undo', undoGroups, companionDeleteFeatures, true)
        if (policy.selfUndoFeatures !== undefined) {
          issues.push('strict-delete create command must not declare selfUndoFeatures')
        }
      } else {
        checkPair('selfUndo', selfUndoGroups, routeFeatures)
        checkPair('undo', undoGroups, companionDeleteFeatures)
      }
    } else {
      checkPair('undo', undoGroups, routeFeatures)
      if (policy.selfUndoFeatures !== undefined) {
        checkPair('selfUndo', selfUndoGroups, routeFeatures)
      }
    }
  } else if (action === 'delete') {
    const expectedUndo = companionCreateFeatures ?? routeFeatures
    checkPair('redo', redoGroups, routeFeatures)
    checkPair('undo', undoGroups, expectedUndo)
    if (policy.selfUndoFeatures !== undefined) {
      checkPair('selfUndo', selfUndoGroups, expectedUndo)
    }
  }

  return issues
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('command replayAuthorization CI guard', () => {
  const index = buildRepoIndex()

  it('requires every undoable/redoable CommandHandler to declare a valid replayAuthorization (COVERAGE_CEILING = 0)', () => {
    assertGuardAllowlist('command-replay-authorization-coverage', COVERAGE_CEILING, [])
    assertGuardAllowlist(
      'command-replay-authorization-custom-policy',
      CUSTOM_POLICY_CEILING,
      [...CUSTOM_POLICY_ALLOWLIST],
    )
    expect(index.unparsedRegistrations).toEqual([])

    const undoable = index.commands.filter((cmd) => cmd.isUndoableCandidate)
    expect(undoable.length).toBeGreaterThan(400)

    // Sanity-check key boundary cases: redo-only, variable isUndoable, factory-built, skipped non-undoable
    expect(index.commandsById.has('directory.tenants.create')).toBe(true)
    expect(index.commandsById.has('example.qa_recovery.create')).toBe(true)
    expect(index.commandsById.has('sales.order-statuses.create')).toBe(true)
    expect(index.commandsById.has('business_rules.rule.create')).toBe(true)
    expect(index.commandsById.has('wms.asns.create')).toBe(true)
    expect(index.commandsById.has('forms.submission.start')).toBe(false)

    const violations: string[] = []
    const actualCustomCommands = new Set<string>()
    for (const cmd of undoable) {
      const loc = `${cmd.id} (${cmd.file}:${cmd.line})`
      if (cmd.id.startsWith('<unresolved@')) {
        violations.push(`${loc}: unresolved command id`)
        continue
      }
      if (!cmd.policy) {
        violations.push(`${loc}: missing replayAuthorization`)
        continue
      }
      if (cmd.policy.kind === 'unresolved') {
        violations.push(`${loc}: unresolved replayAuthorization (${cmd.policy.reason})`)
        continue
      }
      if (cmd.policy.kind === 'custom') {
        actualCustomCommands.add(cmd.id)
        if (!CUSTOM_POLICY_SET.has(cmd.id)) {
          violations.push(`${loc}: { custom: true } outside CUSTOM_POLICY_ALLOWLIST`)
        }
        if (!cmd.hasAuthorizeReplay) {
          violations.push(`${loc}: { custom: true } requires handler.authorizeReplay`)
        }
        continue
      }
      if (cmd.policy.kind === 'deny') continue

      if (cmd.policy.errors.length > 0) {
        violations.push(`${loc}: invalid replayAuthorization (${cmd.policy.errors.join(', ')})`)
        continue
      }
      const hasUndoAuth =
        cmd.policy.requireSuperAdmin ||
        Boolean(cmd.policy.features) ||
        Boolean(cmd.policy.undoFeatures)
      const hasRedoAuth =
        cmd.policy.requireSuperAdmin ||
        Boolean(cmd.policy.features) ||
        Boolean(cmd.policy.redoFeatures)
      if (!hasUndoAuth || !hasRedoAuth) {
        violations.push(`${loc}: declarative replayAuthorization must cover both undo and redo`)
      }
    }

    for (const [commandId] of CUSTOM_POLICY_ALLOWLIST) {
      const records = index.commandsById.get(commandId)
      if (!records || records.length === 0) {
        violations.push(`${commandId}: stale CUSTOM_POLICY_ALLOWLIST entry (not an undoable command)`)
        continue
      }
      if (!actualCustomCommands.has(commandId)) {
        violations.push(`${commandId}: stale CUSTOM_POLICY_ALLOWLIST entry (does not declare { custom: true })`)
      }
      if (!records.every((rec) => rec.hasAuthorizeReplay)) {
        violations.push(`${commandId}: CUSTOM_POLICY_ALLOWLIST entry MUST declare authorizeReplay`)
      }
    }

    expect(violations.sort((a, b) => a.localeCompare(b))).toEqual([])
  })

  it('requires every feature referenced in replayAuthorization to exist in a module acl.ts (ACL_CEILING = 0)', () => {
    assertGuardAllowlist('command-replay-authorization-acl-existence', ACL_CEILING, [])
    expect(index.declaredAclFeatures.size).toBeGreaterThan(200)

    const undeclared: string[] = []
    for (const cmd of index.commands) {
      if (cmd.policy?.kind !== 'declarative') continue
      for (const key of ['features', 'selfUndoFeatures', 'undoFeatures', 'redoFeatures'] as const) {
        const groups = cmd.policy[key]
        if (!groups) continue
        for (const group of groups) {
          for (const feature of group) {
            if (!index.declaredAclFeatures.has(feature)) {
              undeclared.push(`${cmd.id} [${key}] -> '${feature}' (${cmd.file}:${cmd.line})`)
            }
          }
        }
      }
    }

    expect(undeclared.sort((a, b) => a.localeCompare(b))).toEqual([])
  })

  it('enforces bounded MULTI_ROUTE_OR_ALLOWLIST with mandatory authorizeReplay hooks', () => {
    assertGuardAllowlist(
      'command-replay-authorization-multi-route-or',
      MULTI_ROUTE_OR_CEILING,
      [...MULTI_ROUTE_OR_ALLOWLIST],
    )

    const errors: string[] = []
    const actualOrCommands = new Set<string>()
    for (const [commandId, records] of index.commandsById) {
      for (const rec of records) {
        if (rec.policy?.kind !== 'declarative') continue
        const hasOr = (['features', 'selfUndoFeatures', 'undoFeatures', 'redoFeatures'] as const).some(
          (key) => (rec.policy && rec.policy.kind === 'declarative' ? (rec.policy[key]?.length ?? 0) > 1 : false),
        )
        if (hasOr) {
          actualOrCommands.add(commandId)
          if (!MULTI_ROUTE_OR_SET.has(commandId)) {
            errors.push(`${commandId} (${rec.file}): declares OR-of-ANDs outside MULTI_ROUTE_OR_ALLOWLIST`)
          }
        }
      }
    }

    for (const [commandId, { allowedGroups }] of MULTI_ROUTE_OR_ALLOWLIST) {
      const records = index.commandsById.get(commandId)
      if (!records || records.length === 0) {
        errors.push(`${commandId}: allowlist entry does not match any undoable command`)
        continue
      }
      if (!records.every((rec) => rec.hasAuthorizeReplay)) {
        errors.push(`${commandId}: MULTI_ROUTE_OR_ALLOWLIST entry MUST declare authorizeReplay`)
      }
      if (!actualOrCommands.has(commandId)) {
        errors.push(`${commandId}: stale MULTI_ROUTE_OR_ALLOWLIST entry (no OR-of-ANDs requirement)`)
      }
      const matchedAllowedBranchIndexes = new Set<number>()
      for (const rec of records) {
        if (rec.policy?.kind !== 'declarative') continue
        for (const key of ['features', 'selfUndoFeatures', 'undoFeatures', 'redoFeatures'] as const) {
          const groups = rec.policy[key]
          if (!groups) continue
          for (const branch of groups) {
            const matchIdx = allowedGroups.findIndex((allowed) => setsEqual(branch, allowed))
            if (matchIdx === -1) {
              errors.push(
                `${commandId} [${key}] (${rec.file}): OR branch [${branch.join(', ')}] is not permitted by MULTI_ROUTE_OR_ALLOWLIST.allowedGroups`,
              )
            } else {
              matchedAllowedBranchIndexes.add(matchIdx)
            }
          }
        }
      }
      for (let i = 0; i < allowedGroups.length; i += 1) {
        if (!matchedAllowedBranchIndexes.has(i)) {
          errors.push(
            `${commandId}: stale MULTI_ROUTE_OR_ALLOWLIST.allowedGroups branch [${allowedGroups[i].join(', ')}] is not declared by command`,
          )
        }
      }
    }

    expect(errors.sort((a, b) => a.localeCompare(b))).toEqual([])
  })

  it('enforces two-way makeCrudRoute <-> CommandHandler parity (14 core allowlist, 0 non-core)', () => {
    assertGuardAllowlist(
      'command-replay-authorization-make-crud-parity-core',
      CORE_PARITY_ALLOWLIST_CEILING,
      [...CORE_MAKE_CRUD_PARITY_ALLOWLIST],
    )
    assertGuardAllowlist(
      'command-replay-authorization-make-crud-parity-non-core',
      NON_CORE_PARITY_ALLOWLIST_CEILING,
      [...NON_CORE_MAKE_CRUD_PARITY_ALLOWLIST],
    )

    const usedAllowlistKeys = new Set<string>()
    const failures: string[] = []

    for (const link of index.makeCrudLinks) {
      const records = index.commandsById.get(link.commandId)
      if (!records || records.length === 0) continue // non-undoable command
      const allowlistKey = `${link.file}::${link.commandId}`
      const postFeats = link.meta.POST?.features ?? null
      const putFeats = link.meta.PUT?.features ?? null
      const deleteFeats = link.meta.DELETE?.features ?? null
      const routeFeatures =
        link.action === 'create' ? postFeats : link.action === 'update' ? putFeats : deleteFeats

      for (const rec of records) {
        if (!rec.policy) {
          failures.push(`${link.file}::${link.commandId} (${link.action}, ${rec.file}): missing policy`)
          continue
        }

        let linkIssues: string[]
        if (!routeFeatures) {
          linkIssues = [`no static ${link.action.toUpperCase()} requireFeatures on makeCrudRoute`]
        } else {
          linkIssues = checkOperationParity({
            commandId: link.commandId,
            policy: rec.policy,
            action: link.action,
            routeFeatures,
            companionCreateFeatures: postFeats,
            companionDeleteFeatures: deleteFeats,
            allowedMultiRouteOrGroups: MULTI_ROUTE_OR_MAP.get(link.commandId)?.allowedGroups,
          })
        }

        if (linkIssues.length > 0) {
          if (CORE_PARITY_ALLOWLIST_SET.has(allowlistKey)) {
            usedAllowlistKeys.add(allowlistKey)
            if (!rec.hasAuthorizeReplay) {
              failures.push(`${allowlistKey} (${link.action}, ${rec.file}): CORE_MAKE_CRUD_PARITY_ALLOWLIST entry MUST declare authorizeReplay`)
            }
          } else {
            failures.push(`${allowlistKey} (${link.action}, ${rec.file}): ${linkIssues.join('; ')}`)
          }
        }
      }
    }

    const staleAllowlist = CORE_MAKE_CRUD_PARITY_ALLOWLIST.map(([key]) => key).filter(
      (key) => !usedAllowlistKeys.has(key),
    )
    expect(staleAllowlist).toEqual([])
    expect(failures.sort((a, b) => a.localeCompare(b))).toEqual([])
  })

  it('verifies CUSTOM_ROUTE_SOURCE_INVENTORY parity, detects unregistered custom dispatchers, and verifies ROUTELESS_COMMAND_INVENTORY', () => {
    assertExemptionCount(
      'command-replay-authorization-routeless-commands',
      Object.keys(ROUTELESS_COMMAND_INVENTORY).length,
      ROUTELESS_COMMAND_CEILING,
    )
    assertGuardAllowlist(
      'command-replay-authorization-unresolved-api-dispatch',
      UNRESOLVED_API_COMMAND_BUS_DISPATCH_CEILING,
      [...UNRESOLVED_API_COMMAND_BUS_DISPATCH_ALLOWLIST],
    )

    const errors: string[] = []
    const registeredSourcePairs = new Set<string>()
    const customCoveredCommands = new Set<string>()

    const verifyNonStandardEntryPolicies = (
      commandId: string,
      entry: CustomSourceEntry,
      records: ParsedCommand[],
    ): void => {
      for (const rec of records) {
        if (!rec.policy) {
          errors.push(
            `CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] @ ${entry.path} (${entry.kind}, ${rec.file}): missing replayAuthorization`,
          )
          continue
        }
        if (rec.policy.kind === 'unresolved') {
          errors.push(
            `CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] @ ${entry.path} (${entry.kind}, ${rec.file}): unresolved replayAuthorization (${rec.policy.reason})`,
          )
          continue
        }
        if (rec.policy.kind === 'custom') {
          if (!CUSTOM_POLICY_SET.has(commandId)) {
            errors.push(
              `CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] @ ${entry.path} (${entry.kind}, ${rec.file}): { custom: true } policy is outside CUSTOM_POLICY_ALLOWLIST`,
            )
          }
          if (!rec.hasAuthorizeReplay) {
            errors.push(
              `CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] @ ${entry.path} (${entry.kind}, ${rec.file}): { custom: true } policy requires authorizeReplay`,
            )
          }
          continue
        }
        if (rec.policy.kind === 'deny') {
          if (!entry.expectDeny) {
            errors.push(
              `CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] @ ${entry.path} (${entry.kind}, ${rec.file}): unexpected { deny: true } policy (add expectDeny: true only if explicitly expected)`,
            )
          }
          continue
        }
        if (entry.expectDeny) {
          errors.push(
            `CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] @ ${entry.path} (${entry.kind}, ${rec.file}): stale expectDeny: true on non-deny policy (${rec.policy.kind})`,
          )
        }
        if (rec.policy.errors.length > 0) {
          errors.push(
            `CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] @ ${entry.path} (${entry.kind}, ${rec.file}): invalid replayAuthorization (${rec.policy.errors.join(', ')})`,
          )
        }
      }
    }

    // 1. Validate every entry in CUSTOM_ROUTE_SOURCE_INVENTORY
    for (const [commandId, entries] of Object.entries(CUSTOM_ROUTE_SOURCE_INVENTORY)) {
      const records = index.commandsById.get(commandId)
      if (!records || records.length === 0) {
        errors.push(`CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}]: not an undoable command`)
        continue
      }
      if (hasHttpRouteSource(entries)) {
        customCoveredCommands.add(commandId)
      }

      for (const entry of entries) {
        registeredSourcePairs.add(`${commandId}::${entry.path}`)
        if (!existsSync(resolve(repoRoot, entry.path))) {
          errors.push(`CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}]: source file does not exist: ${entry.path}`)
          continue
        }

        if (entry.kind === 'non-route' || entry.kind === 'indirect-dispatcher' || entry.kind === 'route-helper') {
          verifyNonStandardEntryPolicies(commandId, entry, records)
          continue
        }

        const meta = loadRouteMetadata(index, entry.path)
        const method = entry.method ?? 'POST'
        const methodMeta = meta[method]

        if (entry.kind === 'public-route') {
          if (methodMeta && methodMeta.requireAuth === true && methodMeta.features && methodMeta.features.length > 0) {
            errors.push(`${commandId} @ ${entry.path} [${method}]: tagged public-route but declares requireAuth: true with requireFeatures`)
          }
          verifyNonStandardEntryPolicies(commandId, entry, records)
          continue
        }

        if (entry.kind === 'dynamic-route') {
          if (methodMeta?.features && methodMeta.features.length > 0) {
            errors.push(`${commandId} @ ${entry.path} [${method}]: tagged dynamic-route but declares static requireFeatures (${methodMeta.features.join(', ')}); upgrade to kind: 'route'`)
          }
          if (!records.every((rec) => rec.hasAuthorizeReplay)) {
            errors.push(`${commandId} @ ${entry.path} [${method}]: dynamic-route entry MUST declare authorizeReplay`)
          }
          verifyNonStandardEntryPolicies(commandId, entry, records)
          continue
        }

        const routeFeatures = methodMeta?.features ?? null
        if (!routeFeatures || routeFeatures.length === 0) {
          errors.push(`${commandId} @ ${entry.path} [${method}]: expected static requireFeatures in route metadata`)
          continue
        }

        for (const rec of records) {
          if (!rec.policy) {
            errors.push(`CUSTOM_ROUTE_SOURCE_INVENTORY[${commandId}] (${rec.file}): missing policy`)
            continue
          }

          if (entry.kind === 'stricter-route') {
            if (rec.policy.kind !== 'declarative') {
              errors.push(`${commandId} @ ${entry.path} (${rec.file}): stricter-route must have declarative policy`)
              continue
            }
            const opGroups: Array<{ label: string; groups: FeatureGroups | undefined }> = [
              { label: 'undo', groups: rec.policy.undoFeatures ?? rec.policy.features },
              { label: 'redo', groups: rec.policy.redoFeatures ?? rec.policy.features },
              ...(rec.policy.selfUndoFeatures ? [{ label: 'selfUndo', groups: rec.policy.selfUndoFeatures }] : []),
            ]
            for (const { label, groups } of opGroups) {
              if (!groups || !hasNoWeakerAlternative(groups, routeFeatures)) {
                errors.push(`${commandId} @ ${entry.path} [${method}] (${rec.file}): stricter-route ${label} policy must be a superset of [${routeFeatures.join(', ')}]`)
              }
            }
            continue
          }

          // Standard 'route' entry: enforce two-way parity
          const action =
            entry.action ??
            (method === 'DELETE' ? 'delete' : method === 'PUT' || method === 'PATCH' ? 'update' : 'create')
          const companionDeleteFeatures = entry.splitDeleteFeatures
            ? [...entry.splitDeleteFeatures]
            : entry.companionDeletePath
              ? loadRouteMetadata(index, entry.companionDeletePath).DELETE?.features ?? null
              : meta.DELETE?.features ?? null
          const companionCreateFeatures = entry.companionCreatePath
            ? loadRouteMetadata(index, entry.companionCreatePath).POST?.features ?? null
            : meta.POST?.features ?? null

          const parityIssues = checkOperationParity({
            commandId,
            policy: rec.policy,
            action,
            routeFeatures,
            companionCreateFeatures,
            companionDeleteFeatures,
            allowedMultiRouteOrGroups: MULTI_ROUTE_OR_MAP.get(commandId)?.allowedGroups,
          })
          for (const issue of parityIssues) {
            errors.push(`${commandId} @ ${entry.path} [${method}] (${rec.file}): ${issue}`)
          }
        }
      }
    }

    // 2. Fail CI if ANY custom route or non-route dispatcher calls commandBus.execute / executeCommand for an undoable command without being registered
    for (const [commandId, files] of index.customDispatches) {
      for (const file of files) {
        if (!registeredSourcePairs.has(`${commandId}::${file}`)) {
          errors.push(`Unregistered custom dispatcher: ${commandId} dispatched by ${file} — register in CUSTOM_ROUTE_SOURCE_INVENTORY`)
        }
      }
    }

    // 2b. Fail CI if ANY `/api/` file calls commandBus.execute(...) with an unresolved dynamic command ID outside UNRESOLVED_API_COMMAND_BUS_DISPATCH_ALLOWLIST
    const unresolvedApiAllowlistMap = new Map(UNRESOLVED_API_COMMAND_BUS_DISPATCH_ALLOWLIST)
    const unresolvedCountByFile = new Map<string, number>()
    for (const dispatch of index.unresolvedApiCommandBusDispatches) {
      if (unresolvedApiAllowlistMap.has(dispatch.file)) {
        unresolvedCountByFile.set(dispatch.file, (unresolvedCountByFile.get(dispatch.file) ?? 0) + 1)
      } else {
        errors.push(
          `Unresolved API commandBus.execute(...) dispatch at ${dispatch.file}:${dispatch.line}: ${dispatch.text}`,
        )
      }
    }
    for (const [file, meta] of UNRESOLVED_API_COMMAND_BUS_DISPATCH_ALLOWLIST) {
      const actual = unresolvedCountByFile.get(file) ?? 0
      const expected = meta.expectedCalls ?? 1
      if (actual === 0) {
        errors.push(
          `Stale UNRESOLVED_API_COMMAND_BUS_DISPATCH_ALLOWLIST entry: ${file} has no unresolved API commandBus.execute(...) dispatch`,
        )
      } else if (actual !== expected) {
        errors.push(
          `UNRESOLVED_API_COMMAND_BUS_DISPATCH_ALLOWLIST[${file}]: expected ${expected} unresolved API commandBus.execute(...) call(s), found ${actual}`,
        )
      }
    }

    // 3. Validate every entry in ROUTELESS_COMMAND_INVENTORY
    const routelessCoveredCommands = new Set<string>()
    for (const [commandId, expected] of Object.entries(ROUTELESS_COMMAND_INVENTORY)) {
      const records = index.commandsById.get(commandId)
      if (!records || records.length === 0) {
        errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}]: command not found as undoable`)
        continue
      }
      routelessCoveredCommands.add(commandId)
      for (const rec of records) {
        if (expected.requiresAuthorizeReplay && !rec.hasAuthorizeReplay) {
          errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): bridge command MUST declare authorizeReplay`)
        }
        if (!rec.policy) {
          errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): missing replayAuthorization`)
          continue
        }
        if (expected.policy.kind === 'deny') {
          if (rec.policy.kind !== 'deny') {
            errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): expected { deny: true }, got ${rec.policy.kind}`)
          }
        } else {
          if (rec.policy.kind !== 'declarative' || !rec.policy.features) {
            errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): expected declarative features`)
          } else {
            const actualNorm = JSON.stringify(normalizeGroups(rec.policy.features))
            const expectedNorm = JSON.stringify(normalizeGroups(expected.policy.features))
            if (actualNorm !== expectedNorm) {
              errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): policy mismatch (expected ${expectedNorm}, got ${actualNorm})`)
            }
            if (rec.policy.undoFeatures !== undefined) {
              errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): unexpected undoFeatures override on declarative routeless entry`)
            }
            if (rec.policy.redoFeatures !== undefined) {
              errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): unexpected redoFeatures override on declarative routeless entry`)
            }
            if (rec.policy.selfUndoFeatures !== undefined) {
              errors.push(`ROUTELESS_COMMAND_INVENTORY[${commandId}] (${rec.file}): unexpected selfUndoFeatures override on declarative routeless entry`)
            }
          }
        }
      }
    }

    // 4. Every undoable command MUST be classified by at least one of: makeCrudRoute, CUSTOM_ROUTE_SOURCE_INVENTORY, or ROUTELESS_COMMAND_INVENTORY
    const makeCrudCoveredCommands = new Set(index.makeCrudLinks.map((link) => link.commandId))
    for (const [commandId, records] of index.commandsById) {
      if (
        !makeCrudCoveredCommands.has(commandId) &&
        !customCoveredCommands.has(commandId) &&
        !routelessCoveredCommands.has(commandId)
      ) {
        errors.push(`Unclassified undoable command: ${commandId} (${records[0].file}) — no makeCrudRoute, CUSTOM_ROUTE_SOURCE_INVENTORY, or ROUTELESS_COMMAND_INVENTORY entry`)
      }
    }

    expect(errors.sort((a, b) => a.localeCompare(b))).toEqual([])
  })

  it('discovers direct registry registrations and honors later spread properties', () => {
    const fixture = buildRepoIndex({
      'packages/core/src/modules/fixture/commands/actions.ts': `
        const overrides = { id: 'fixture.actual', replayAuthorization: { features: ['fixture.actual'] } }
        commandRegistry.register({ id: 'fixture.stale', replayAuthorization: { deny: true }, undo() {}, ...overrides })
        commandRegistry.register({ ...overrides, id: 'fixture.direct', replayAuthorization: { deny: true }, undo() {} })
        registerCommand({ id: 'fixture.rule', replayAuthorization: { deny: true }, ...writeHandlers('rule', 'create') })
      `,
    })

    expect(fixture.commandsById.has('fixture.stale')).toBe(false)
    expect(fixture.commandsById.get('fixture.actual')?.[0].policy).toMatchObject({
      kind: 'declarative', features: [['fixture.actual']],
    })
    expect(fixture.commandsById.get('fixture.direct')?.[0].policy).toEqual({ kind: 'deny' })
    expect(fixture.commandsById.get('fixture.rule')?.[0].policy).toMatchObject({ kind: 'declarative', features: [['business_rules.manage']] })
  })

  it('requires an HTTP source before custom dispatch inventory satisfies route classification', () => {
    const dispatchers: CustomSourceEntry[] = [
      { kind: 'non-route', path: 'subscriber.ts' },
      { kind: 'route-helper', path: 'helper.ts' },
      { kind: 'indirect-dispatcher', path: 'command.ts' },
    ]

    expect(hasHttpRouteSource(dispatchers)).toBe(false)
    expect(hasHttpRouteSource([...dispatchers, { kind: 'route', path: 'api/route.ts', method: 'POST' }])).toBe(true)
  })

  it('refuses unresolved writeHandlers registrations', () => {
    const fixture = buildRepoIndex({
      'packages/core/src/modules/fixture/commands/actions.ts': `
        registerCommand({ id: 'fixture.dynamic', ...writeHandlers(dynamicEntity, 'create') })
      `,
    })

    expect(fixture.unparsedRegistrations).toEqual([
      expect.objectContaining({ text: expect.stringContaining('unresolvable writeHandlers entity') }),
    ])
  })

  it('does not resolve mutable or shadowed dispatch bindings through an unrelated constant', () => {
    const fixture = buildRepoIndex({
      'packages/core/src/modules/fixture/commands/actions.ts': `
        registerCommand({ id: 'fixture.action', undo() {}, replayAuthorization: { deny: true } })
      `,
      'packages/core/src/modules/fixture/api/actions/route.ts': `
        const command = 'fixture.action'
        function dynamic(command: string) { commandBus.execute(command) }
        function immutable() { const target = 'fixture.action'; commandBus.execute(target) }
        function mutable() { let target = 'fixture.action'; commandBus.execute(target) }
        function shadowed() { const command = 'fixture.action'; commandBus.execute(command) }
        function wrapper(target: string) { executeCommand(target) }
      `,
    })

    expect(fixture.customDispatches.get('fixture.action')).toEqual(new Set([
      'packages/core/src/modules/fixture/api/actions/route.ts',
    ]))
    expect(fixture.unresolvedApiCommandBusDispatches.map((dispatch) => dispatch.text)).toEqual([
      'commandBus.execute(command)',
      'commandBus.execute(target)',
      'commandBus.execute(command)',
      'executeCommand(target)',
    ])
  })

  it('does not index mutable or duplicate file constants or unrelated nested bindings', () => {
    const sourceFile = ts.createSourceFile('synthetic.ts', `
      let mutable = 'fixture.mutable'
      const duplicate = 'fixture.first'
      const duplicate = 'fixture.second'
      const stable = 'fixture.stable'
      function unrelated() { const stable = 'fixture.shadow'; const local = 'fixture.local' }
    `, ts.ScriptTarget.Latest, true)
    const context = collectFileContext('synthetic.ts', sourceFile, new Set(['synthetic.ts']), new Map(), new Map(), new Map())

    expect(context.consts.has('mutable')).toBe(false)
    expect(context.consts.has('duplicate')).toBe(false)
    expect(context.consts.has('local')).toBe(false)
    expect(evalStringCtx(context.consts.get('stable'), context)).toBe('fixture.stable')
  })

  it('evalReplayAuth resolves recursive spreads and fails closed on unresolvable or over-deep spreads', () => {
    const parsePolicy = (source: string): ParsedPolicy | null => {
      const sf = ts.createSourceFile('synthetic.ts', source, ts.ScriptTarget.Latest, true)
      const ctx = collectFileContext(
        'synthetic.ts',
        sf,
        new Set(['synthetic.ts']),
        new Map(),
        new Map(),
        new Map(),
      )
      return evalReplayAuth(ctx.consts.get('policy'), ctx)
    }

    expect(
      parsePolicy(`
        const base = { features: ['a.manage'] }
        const mid = { ...base, undoFeatures: ['a.delete'] }
        const policy = { ...mid, ...{ redoFeatures: ['a.redo'] } }
      `),
    ).toEqual({
      kind: 'declarative',
      requireSuperAdmin: false,
      tenantWide: false,
      hasResolveScope: false,
      features: [['a.manage']],
      undoFeatures: [['a.delete']],
      redoFeatures: [['a.redo']],
      errors: [],
    })

    expect(
      parsePolicy(`
        const policy = { ...unknownExternalPolicy, features: ['a.manage'] }
      `),
    ).toEqual({
      kind: 'unresolved',
      reason: 'unresolved-spread:unknownExternalPolicy',
    })

    expect(
      parsePolicy(`
        const policy = { ...buildDynamicPolicy() }
      `),
    ).toEqual({
      kind: 'unresolved',
      reason: 'unresolved-spread:buildDynamicPolicy()',
    })

    expect(
      parsePolicy(`
        const l0 = { features: ['a.manage'] }
        const l1 = { ...l0 }
        const l2 = { ...l1 }
        const l3 = { ...l2 }
        const l4 = { ...l3 }
        const l5 = { ...l4 }
        const l6 = { ...l5 }
        const l7 = { ...l6 }
        const l8 = { ...l7 }
        const l9 = { ...l8 }
        const policy = { ...l9 }
      `),
    ).toEqual({
      kind: 'unresolved',
      reason: 'spread-depth-exceeded',
    })
  })
})
