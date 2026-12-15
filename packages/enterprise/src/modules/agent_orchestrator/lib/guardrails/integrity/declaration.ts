import { z, type ZodTypeAny } from 'zod'
import {
  integrityRulesSchema,
  untrustedInputDeclsSchema,
  type AbstainOrReviewRule,
  type AbstainOrReviewSignal,
  type IntegrityRule,
  type UntrustedInputDecl,
} from '../../../data/validators'
import { validatePathAgainstSchema } from './paths'
import { normalizeToolName } from './pipeline'

type PathCheck = { field: string; path: string }

function registrationError(agentId: string, ruleId: string | null, detail: string): Error {
  const ruleLabel = ruleId ? ` rule "${ruleId}"` : ''
  return new Error(`[internal] agent "${agentId}" integrity${ruleLabel}: ${detail}`)
}

function resolveLeaves(
  agentId: string,
  rule: IntegrityRule,
  schema: ZodTypeAny,
  field: string,
  path: string,
): { leaves: ZodTypeAny[]; rawLeaves: ZodTypeAny[] } {
  const check = validatePathAgainstSchema(schema, path)
  if (!check.ok) {
    throw registrationError(agentId, rule.id, `${field} path "${path}" cannot exist in the result schema (at "${check.segment}")`)
  }
  return { leaves: check.leaves, rawLeaves: check.rawLeaves }
}

function resolveBase(agentId: string, rule: IntegrityRule, schema: ZodTypeAny, field: string, path: string): ZodTypeAny[] {
  return resolveLeaves(agentId, rule, schema, field, path).leaves
}

function requireOnItems(agentId: string, rule: IntegrityRule, itemSchemas: ZodTypeAny[], checks: PathCheck[]): void {
  for (const { field, path } of checks) {
    const resolvable = itemSchemas.some((itemSchema) => validatePathAgainstSchema(itemSchema, path).ok)
    if (!resolvable) {
      throw registrationError(agentId, rule.id, `${field} path "${path}" cannot exist on the item schema`)
    }
  }
}

function validateRulePaths(agentId: string, rule: IntegrityRule, schema: ZodTypeAny): void {
  if (rule.kind === 'evidence_quote') {
    const itemSchemas = resolveBase(agentId, rule, schema, 'items', rule.items)
    const checks: PathCheck[] = [{ field: 'quote', path: rule.quote }]
    if (rule.offsets) {
      checks.push({ field: 'offsets.start', path: rule.offsets.start }, { field: 'offsets.end', path: rule.offsets.end })
    }
    if ('fromItem' in rule.source) checks.push({ field: 'source.fromItem', path: rule.source.fromItem })
    if ('fromToolResult' in rule.source && rule.source.fromToolResult.match) {
      checks.push({ field: 'source.fromToolResult.match.itemPath', path: rule.source.fromToolResult.match.itemPath })
    }
    if ('fromCitableSources' in rule.source && rule.source.fromCitableSources.match) {
      checks.push({
        field: 'source.fromCitableSources.match.itemPath',
        path: rule.source.fromCitableSources.match.itemPath,
      })
    }
    requireOnItems(agentId, rule, itemSchemas, checks)
    return
  }
  if (rule.kind === 'reference_exists') {
    const itemSchemas = resolveBase(agentId, rule, schema, 'ids', rule.ids)
    const checks: PathCheck[] = []
    if (rule.idPath) checks.push({ field: 'idPath', path: rule.idPath })
    if (rule.versionPath) checks.push({ field: 'versionPath', path: rule.versionPath })
    if (rule.version && 'path' in rule.version) checks.push({ field: 'version.path', path: rule.version.path })
    requireOnItems(agentId, rule, itemSchemas, checks)
    return
  }
  if (rule.kind === 'tool_consulted') {
    resolveBase(agentId, rule, schema, 'cites', rule.cites)
    return
  }
  if (rule.kind === 'abstain_or_review') {
    validateAbstainOrReviewPaths(agentId, rule, schema)
  }
}

function signalPath(signal: AbstainOrReviewSignal): string | null {
  if (signal.signal === 'output_empty' || signal.signal === 'confidence_below' || signal.signal === 'output_flag') {
    return signal.path
  }
  return null
}

function acceptsList(leaf: ZodTypeAny): boolean {
  return leaf instanceof z.ZodArray || leaf instanceof z.ZodUnknown || leaf instanceof z.ZodAny
}

function validateAbstainOrReviewPaths(agentId: string, rule: AbstainOrReviewRule, schema: ZodTypeAny): void {
  const outcomes = [
    ['notApplicable', rule.notApplicable],
    ['needsReview', rule.needsReview],
  ] as const
  for (const [outcomeKey, outcome] of outcomes) {
    if (!outcome) continue
    outcome.when.forEach((signal, signalIndex) => {
      const path = signalPath(signal)
      if (path) resolveBase(agentId, rule, schema, `${outcomeKey}.when.${signalIndex}.path`, path)
    })
    for (const [path, value] of Object.entries(outcome.set)) {
      const { rawLeaves } = resolveLeaves(agentId, rule, schema, `${outcomeKey}.set`, path)
      if (!rawLeaves.some((leaf) => leaf.safeParse(value).success)) {
        throw registrationError(agentId, rule.id, `${outcomeKey}.set value for "${path}" does not satisfy the result schema`)
      }
    }
  }
  const reasonsPath = rule.needsReview?.reasonsPath
  if (reasonsPath) {
    const leaves = resolveBase(agentId, rule, schema, 'needsReview.reasonsPath', reasonsPath)
    if (!leaves.some(acceptsList)) {
      throw registrationError(agentId, rule.id, `needsReview.reasonsPath "${reasonsPath}" must address an array in the result schema`)
    }
  }
}

function validatePrepareStepTools(agentId: string, rule: IntegrityRule, effectiveTools: readonly string[]): void {
  if (rule.kind !== 'tool_consulted' || rule.enforce !== 'prepare_step') return
  const available = new Set(effectiveTools.map(normalizeToolName))
  const reachable = rule.tools.some((tool) => available.has(normalizeToolName(tool)))
  if (!reachable) {
    throw registrationError(
      agentId,
      rule.id,
      `enforce "prepare_step" requires at least one of tools [${rule.tools.join(', ')}] in the agent's effective tools (own, skill and delegate tools)`,
    )
  }
}

export type ParseAgentIntegrityRulesOptions = {
  /**
   * The agent's effective tool allowlist (own + skill + delegate tools). When
   * given, a `tool_consulted` rule enforced at `prepare_step` must name at least
   * one of them — otherwise the run could never satisfy it.
   */
  effectiveTools?: readonly string[]
}

/**
 * Parses an agent's `integrity` declaration and checks every output path against
 * its result schema — `items`/`ids`/`cites` from the result root, item-relative
 * paths (`quote`, `offsets`, `source.fromItem`, `source.fromToolResult.match.itemPath`,
 * `source.fromCitableSources.match.itemPath`, `idPath`, `versionPath`,
 * `version.path`) from the addressed item, and `abstain_or_review` signal, `set`
 * and `reasonsPath` paths from the result root (each `set` value must satisfy the
 * addressed schema leaf). Run-input and tool-result paths are
 * syntax-checked only: neither has a schema at registration. Fails loud with an
 * `[internal]` error naming the agent and rule; returns undefined for no rules.
 */
export function parseAgentIntegrityRules(
  agentId: string,
  schema: ZodTypeAny,
  declared: unknown,
  options: ParseAgentIntegrityRulesOptions = {},
): IntegrityRule[] | undefined {
  if (declared === undefined || declared === null) return undefined
  const parsed = integrityRulesSchema.safeParse(declared)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const ruleIndex = typeof issue?.path[0] === 'number' ? issue.path[0] : null
    const declaredRules = Array.isArray(declared) ? declared : []
    const candidate: unknown = ruleIndex === null ? null : declaredRules[ruleIndex]
    const ruleId =
      candidate && typeof candidate === 'object' && 'id' in candidate && typeof candidate.id === 'string'
        ? candidate.id
        : null
    const location = issue ? issue.path.join('.') : ''
    throw registrationError(agentId, ruleId, `invalid declaration${location ? ` at "${location}"` : ''}: ${issue?.message ?? 'unknown error'}`)
  }
  for (const rule of parsed.data) {
    validateRulePaths(agentId, rule, schema)
    if (options.effectiveTools) validatePrepareStepTools(agentId, rule, options.effectiveTools)
  }
  return parsed.data.length > 0 ? parsed.data : undefined
}

function untrustedInputError(agentId: string, label: string | null, detail: string): Error {
  const labelText = label ? ` "${label}"` : ''
  return new Error(`[internal] agent "${agentId}" untrusted input${labelText}: ${detail}`)
}

function acceptsText(leaf: ZodTypeAny): boolean {
  return leaf instanceof z.ZodString || leaf instanceof z.ZodUnknown || leaf instanceof z.ZodAny
}

export type ParseAgentUntrustedInputsOptions = {
  /** The agent's run-input schema, when it has one: every declared path must address a string in it. */
  inputSchema?: ZodTypeAny
}

/**
 * Parses an agent's `untrustedInputs` declaration (defaults applied, labels and
 * paths unique). When the agent has an input schema, every path must be able to
 * exist in it and address a string; without one, paths are syntax-checked only.
 * Fails loud with an `[internal]` error naming the agent and field; returns
 * undefined for no declarations.
 */
export function parseAgentUntrustedInputs(
  agentId: string,
  declared: unknown,
  options: ParseAgentUntrustedInputsOptions = {},
): UntrustedInputDecl[] | undefined {
  if (declared === undefined || declared === null) return undefined
  const parsed = untrustedInputDeclsSchema.safeParse(declared)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const declIndex = typeof issue?.path[0] === 'number' ? issue.path[0] : null
    const declaredItems = Array.isArray(declared) ? declared : []
    const candidate: unknown = declIndex === null ? null : declaredItems[declIndex]
    const label =
      candidate && typeof candidate === 'object' && 'label' in candidate && typeof candidate.label === 'string'
        ? candidate.label
        : null
    const location = issue ? issue.path.join('.') : ''
    throw untrustedInputError(agentId, label, `invalid declaration${location ? ` at "${location}"` : ''}: ${issue?.message ?? 'unknown error'}`)
  }
  const inputSchema = options.inputSchema
  if (inputSchema) {
    for (const decl of parsed.data) {
      const check = validatePathAgainstSchema(inputSchema, decl.path)
      if (!check.ok) {
        throw untrustedInputError(agentId, decl.label, `path "${decl.path}" cannot exist in the input schema (at "${check.segment}")`)
      }
      if (!check.leaves.some(acceptsText)) {
        throw untrustedInputError(agentId, decl.label, `path "${decl.path}" must address a string in the input schema`)
      }
    }
  }
  return parsed.data.length > 0 ? parsed.data : undefined
}
