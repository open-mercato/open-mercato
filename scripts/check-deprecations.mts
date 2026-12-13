#!/usr/bin/env node
/**
 * Every `@deprecated` JSDoc tag must say when it may be removed:
 * `earliest-removal=X.Y.Z` (BACKWARD_COMPATIBILITY.md, Deprecation Protocol step 2).
 *
 * Tags written before the rule are pinned in scripts/deprecation-allowlist.json by
 * file and tag text, so moving code does not matter. Do not add entries by hand; the list is meant to shrink.
 *
 * Usage:
 *   node scripts/check-deprecations.mts                      # check (exit 1 on failure)
 *   node scripts/check-deprecations.mts --prune              # drop stale allowlist entries
 *   node scripts/check-deprecations.mts --report=0.13.0      # list tags removable in that release
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export interface SourceFile {
  file: string
  content: string
}

export interface DeprecationTag {
  line: number
  text: string
  removal: string | null
}

export interface FileDeprecationTag extends DeprecationTag {
  file: string
}

export interface DatedDeprecationTag {
  file: string
  line: number
  text: string
  removal: string
}

export interface StaleAllowlistEntry {
  file: string
  text: string
}

export type DeprecationAllowlist = Record<string, string[]>

export interface EvaluationResult {
  violations: FileDeprecationTag[]
  stale: StaleAllowlistEntry[]
  dated: DatedDeprecationTag[]
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWLIST_PATH = path.join(ROOT, 'scripts', 'deprecation-allowlist.json')
export const SOURCE_EXTENSIONS = ['ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'cjs'] as const
export const SOURCE_PATHSPECS: string[] = ['packages', 'apps'].flatMap((dir) =>
  SOURCE_EXTENSIONS.map((extension) => `${dir}/**/*.${extension}`),
)
export const IGNORED =
  /(^|\/)(node_modules|dist|generated|__tests__|__mocks__|__integration__|template)\/|\.(test|spec)\.[a-z]+$|\.d\.[mc]?ts$|\.generated\./
const REMOVAL = /\bearliest-removal=(\d+\.\d+\.\d+)(?=[.,;:!?)\]'"`]*(?:\s|$))/
const NEXT_TAG = /^@[a-zA-Z]+(?=[\s{]|$)/
const COMMENT_TAG = /^\s*(?:\*|\/\*\*?|\/\/)\s*@deprecated\b|^\s*\/\*(?:(?!\*\/).)*@deprecated\b|^[^'"`]*\/\*(?:(?!\*\/).)*@deprecated\b/

export function findDeprecations(content: string): DeprecationTag[] {
  const lines = content.split(/\r?\n/)
  const found: DeprecationTag[] = []
  lines.forEach((line, index) => {
    if (!COMMENT_TAG.test(line)) return
    const first = line.slice(line.indexOf('@deprecated'))
    const parts = [first.split('*/')[0]]
    const lineComment = /^\s*\/\//.test(line)
    for (let next = index + 1; !first.includes('*/') && next < lines.length; next++) {
      const continuation = lineComment ? /^\s*\/\/(.*)$/.exec(lines[next]) : /^\s*\*(?!\/)(.*)$|^(.*?)\*\//.exec(lines[next])
      if (!continuation) break
      const text = (continuation[1] ?? continuation[2] ?? '').split('*/')[0].trim()
      if (NEXT_TAG.test(text)) break
      parts.push(text)
      if (lines[next].includes('*/')) break
    }
    const text = parts.join(' ').replace(/\s+/g, ' ').trim()
    found.push({ line: index + 1, text, removal: REMOVAL.exec(text)?.[1] ?? null })
  })
  return found
}

export function evaluate(sources: readonly SourceFile[], allowlist: DeprecationAllowlist): EvaluationResult {
  const violations: FileDeprecationTag[] = []
  const stale: StaleAllowlistEntry[] = []
  const dated: DatedDeprecationTag[] = []
  const remaining = new Map<string, string[]>(Object.entries(allowlist).map(([file, texts]) => [file, [...texts]]))
  for (const { file, content } of sources) {
    for (const tag of findDeprecations(content)) {
      if (tag.removal !== null) {
        dated.push({ file, line: tag.line, text: tag.text, removal: tag.removal })
        continue
      }
      const allowed = remaining.get(file)
      const position = allowed ? allowed.indexOf(tag.text) : -1
      if (allowed && position >= 0) allowed.splice(position, 1)
      else violations.push({ file, ...tag })
    }
  }
  for (const [file, texts] of remaining) {
    for (const text of texts) stale.push({ file, text })
  }
  return { violations, stale, dated }
}

function compareVersions(left: string, right: string): number {
  const [a0 = 0, a1 = 0, a2 = 0] = left.split('.').map(Number)
  const [b0 = 0, b1 = 0, b2 = 0] = right.split('.').map(Number)
  return a0 - b0 || a1 - b1 || a2 - b2
}

function readSources(): SourceFile[] {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_PATHSPECS], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return listed
    .split('\0')
    .filter((file) => Boolean(file) && !IGNORED.test(file) && fs.existsSync(path.join(ROOT, file)))
    .map((file) => ({ file, content: fs.readFileSync(path.join(ROOT, file), 'utf8') }))
}

function toAllowlist(tags: readonly { file: string; text: string }[]): DeprecationAllowlist {
  const entries: DeprecationAllowlist = {}
  for (const { file, text } of tags) (entries[file] ??= []).push(text)
  return Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1)))
}

function writeAllowlist(entries: DeprecationAllowlist): void {
  fs.writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(entries, null, 2)}\n`)
}

function main(args: readonly string[]): void {
  const startedAt = performance.now()
  const allowlist: DeprecationAllowlist = fs.existsSync(ALLOWLIST_PATH)
    ? (JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8')) as DeprecationAllowlist)
    : {}
  const sources = readSources()
  const { violations, stale, dated } = evaluate(sources, allowlist)

  const reportArg = args.find((arg) => arg.startsWith('--report'))
  if (reportArg) {
    const report = /^--report=(\d+\.\d+\.\d+)$/.exec(reportArg)?.[1]
    if (!report) {
      console.error('Usage: --report=X.Y.Z')
      process.exitCode = 1
      return
    }
    const due = dated.filter((tag) => compareVersions(tag.removal, report) <= 0)
    for (const tag of due) console.log(`${tag.file}:${tag.line} ${tag.text}`)
    console.log(`${due.length} removable in ${report}; ${Object.values(allowlist).flat().length} tags have no machine-readable version.`)
    return
  }

  if (args.includes('--prune')) {
    const pruned: DeprecationAllowlist = Object.fromEntries(Object.entries(allowlist).map(([file, texts]) => [file, [...texts]]))
    for (const { file, text } of stale) {
      const list = pruned[file]
      const index = list ? list.indexOf(text) : -1
      if (list && index >= 0) list.splice(index, 1)
    }
    writeAllowlist(Object.fromEntries(Object.entries(pruned).filter(([, texts]) => texts.length > 0)))
    console.log(`Pruned ${stale.length} stale entries.`)
    return
  }

  for (const tag of violations) console.error(`${tag.file}:${tag.line} @deprecated without earliest-removal=X.Y.Z`)
  for (const entry of stale) console.error(`${entry.file}: stale allowlist entry "${entry.text.slice(0, 80)}"`)
  if (violations.length > 0) {
    console.error('Add earliest-removal=X.Y.Z to the tag (BACKWARD_COMPATIBILITY.md, Deprecation Protocol step 2).')
  }
  if (stale.length > 0) console.error('Run: node scripts/check-deprecations.mts --prune')
  if (violations.length > 0 || stale.length > 0) process.exitCode = 1
  console.log(`Checked ${sources.length} files in ${Math.round(performance.now() - startedAt)} ms: ${violations.length} violations, ${stale.length} stale.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))

export { toAllowlist, writeAllowlist, readSources }
