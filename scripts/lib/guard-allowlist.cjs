/**
 * @param {string} name
 * @param {number} count
 * @param {number} ceiling
 */
function assertExemptionCount(name, count, ceiling) {
  if (count > ceiling) {
    throw new Error(`${name}: found ${count} exemptions, exceeding the ceiling of ${ceiling}. Review any new exemption and its ceiling together.`)
  }
  if (count < ceiling) {
    throw new Error(`${name}: found ${count} exemptions, below the ceiling of ${ceiling}. Lower the ceiling to ${count}.`)
  }
}

/**
 * @param {string} name
 * @param {number} ceiling
 * @param {Array<[string, { reason: string, issue?: string }]>} entries
 */
function assertGuardAllowlist(name, ceiling, entries) {
  assertExemptionCount(name, entries.length, ceiling)
  const paths = new Set()
  for (const [path, { reason, issue }] of entries) {
    if (paths.has(path)) throw new Error(`${name}: duplicate entry for ${path}.`)
    paths.add(path)
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new Error(`${name}: ${path} needs a non-empty reason.`)
    }
    if (issue === undefined && !/\b(?:deferred|follow-up)\b/i.test(reason)) continue
    if (typeof issue !== 'string' || !/^#[1-9]\d*$/.test(issue)) {
      throw new Error(`${name}: ${path} needs a tracking issue in #123 format.`)
    }
  }
}

module.exports = { assertExemptionCount, assertGuardAllowlist }
