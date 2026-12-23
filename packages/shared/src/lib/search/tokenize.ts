import crypto from 'crypto'
import { resolveSearchConfig, resolveSearchTokenLimits, type SearchConfig } from './config'

export type TokenizationResult = {
  tokens: string[]
  hashes: string[]
}

/**
 * Latin letters that NFKD leaves intact because they are atomic codepoints rather than a
 * base letter plus a combining mark. Stripping combining marks therefore never folds them
 * to ASCII, and `splitTokens` then consumes them as separators \u2014 truncating `\u0141ukasz` to
 * `ukasz` and cutting `Za\u017c\u00f3\u0142\u0107` down to `zazo`. Because the same tokenizer runs at index
 * time and at query time, such a record becomes unreachable from every spelling. Only
 * characters with a single unambiguous ASCII fold belong here; anything language-dependent
 * must stay out.
 *
 * `normalizeText` applies this fold AFTER NFKD and mark stripping, and the order is
 * load-bearing: folding first would miss the characters that decompose *into* one of these
 * letters, such as `\u01ff` (U+01FF \u2192 `\u00f8` + U+0301), `\u01fd` (U+01FD), `\u01e3` (U+01E3) and `\u210f` (U+210F).
 * The letters below have no decomposition of their own, so NFKD passes them through
 * untouched and they still fold correctly in this position.
 *
 * The table covers every letter in Latin-1 Supplement (U+00C0-U+00FF) and Latin Extended-A
 * (U+0100-U+017F) that NFKD leaves un-folded, plus `\u0259`/`\u018f` (U+0259/U+018F, Latin
 * schwa common in Azerbaijani names such as `\u018fliyev`, folding to `e`/`E` under ICU and
 * bundled into the #11831 single-reindex cutover); `tokenize.test.ts` pins that coverage so a
 * gap cannot silently reopen. Two entries look redundant and are not: `\u0110` (U+0110, D with
 * stroke) and `\u00d0` (U+00D0, Eth) are visually indistinguishable in uppercase and are
 * routinely substituted for one another in Croatian, Serbian and Vietnamese text, so both
 * must fold to `D` or the same rendered name yields two disjoint token sets. Do not delete
 * either as a duplicate of the other.
 */
export const NON_DECOMPOSING_FOLDS: Readonly<Record<string, string>> = {
  '\u0142': 'l',
  '\u0141': 'L',
  '\u00f8': 'o',
  '\u00d8': 'O',
  '\u0111': 'd',
  '\u0110': 'D',
  '\u00f0': 'd',
  '\u00d0': 'D',
  '\u0127': 'h',
  '\u0126': 'H',
  '\u0131': 'i',
  '\u0138': 'k',
  '\u014b': 'n',
  '\u014a': 'N',
  '\u0167': 't',
  '\u0166': 'T',
  '\u00e6': 'ae',
  '\u00c6': 'AE',
  '\u0153': 'oe',
  '\u0152': 'OE',
  '\u00fe': 'th',
  '\u00de': 'TH',
  '\u00df': 'ss',
  '\u1e9e': 'SS',
  '\u0259': 'e',
  '\u018f': 'E',
}

const NON_DECOMPOSING_PATTERN = new RegExp(
  `[${Object.keys(NON_DECOMPOSING_FOLDS)
    .join('')
    .replace(/[\\\]^-]/g, '\\$&')}]`,
  'g',
)

function foldNonDecomposingLetters(text: string): string {
  return text.replace(NON_DECOMPOSING_PATTERN, (char) => NON_DECOMPOSING_FOLDS[char])
}

export function normalizeSearchText(text: string): string {
  return normalizeText(text)
}

function normalizeText(text: string): string {
  return foldNonDecomposingLetters(text.normalize('NFKD').replace(/[\u0300-\u036f]/g, ''))
    .replace(/[%_]/g, ' ')
    .toLowerCase()
}

function splitTokens(text: string, minLength: number): string[] {
  return normalizeText(text)
    .split(/[^a-z0-9]+/i)
    .filter((token) => token.length >= minLength)
}

function appendExpandedToken(
  token: string,
  config: SearchConfig,
  seen: Set<string>,
  tokens: string[],
  limit: number,
): void {
  const append = (candidate: string): boolean => {
    if (seen.has(candidate)) return tokens.length < limit
    seen.add(candidate)
    tokens.push(candidate)
    return tokens.length < limit
  }

  if (!config.enablePartials) {
    append(token)
    return
  }

  for (let length = config.minTokenLength; length <= token.length; length += 1) {
    if (!append(token.slice(0, length))) return
  }
}

/**
 * @deprecated Unkeyed search-token hashing is superseded by per-tenant keyed
 * `hashSearchToken()` in `@open-mercato/shared/lib/search/tokenKey`. Retained only as
 * a bridge for pre-swap `legacy_v1` / `legacy_v1_with_shadow` compatibility.
 * earliest-removal=0.13.0
 */
export function hashToken(token: string, config?: SearchConfig): string {
  const cfg = config ?? resolveSearchConfig()
  return crypto.createHash(cfg.hashAlgorithm).update(token).digest('hex')
}

function collectIndexTokens(text: string, cfg: SearchConfig, maxWords?: number): string[] {
  const limits = resolveSearchTokenLimits(cfg)
  const boundedText = limits.maxFieldChars > 0 ? text.slice(0, limits.maxFieldChars) : text
  const tokenLimit = limits.maxTokensPerField > 0 ? limits.maxTokensPerField : Number.POSITIVE_INFINITY
  const wordLimit = maxWords !== undefined && maxWords > 0 ? maxWords : Number.POSITIVE_INFINITY
  const seen = new Set<string>()
  const seenWords = new Set<string>()
  const tokens: string[] = []

  for (const token of splitTokens(boundedText, cfg.minTokenLength)) {
    if (tokens.length >= tokenLimit) break
    if (!seenWords.has(token)) {
      if (seenWords.size >= wordLimit) break
      seenWords.add(token)
    }
    appendExpandedToken(token, cfg, seen, tokens, tokenLimit)
  }

  return tokens
}

export function tokenizeText(text: string, config?: SearchConfig): TokenizationResult {
  const cfg = config ?? resolveSearchConfig()
  const tokens = collectIndexTokens(text, cfg)
  return { tokens, hashes: tokens.map((token) => hashToken(token, cfg)) }
}

export function tokenizeIndexField(
  text: string,
  config?: SearchConfig,
  options?: { enablePartials?: boolean },
): TokenizationResult {
  const baseCfg = config ?? resolveSearchConfig()
  const cfg = options?.enablePartials === undefined || options.enablePartials === baseCfg.enablePartials
    ? baseCfg
    : { ...baseCfg, enablePartials: options.enablePartials }
  const tokens = collectIndexTokens(text, cfg)
  return { tokens, hashes: tokens.map((token) => hashToken(token, cfg)) }
}

export function tokenizeStrictQuery(
  text: string,
  cfg: SearchConfig,
  options?: { maxTerms?: number },
): TokenizationResult {
  const expanded = collectIndexTokens(text, cfg, options?.maxTerms)
  // Under the legacy prefix budget, the longest selected token may be a truncated word.
  const sorted = cfg.enablePartials ? [...expanded].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : []
  const redundant = new Set(sorted.filter((token, index) => sorted[index + 1]?.startsWith(token)))
  const tokens = expanded.filter((token) => !redundant.has(token))
  return { tokens, hashes: tokens.map((token) => hashToken(token, cfg)) }
}

/**
 * Tokenize a search QUERY into one token per distinct word, without prefix expansion.
 *
 * `tokenizeText` is the index-side tokenizer: with partials enabled it emits every prefix of a
 * word (`lin`, `lina`). Every indexed word carries all of its own prefixes, so a record holding
 * the hash of the full query word `lina` necessarily also holds `lin`. Looking up the shorter
 * prefixes therefore never narrows a require-all match; it only reads more postings, and a short
 * prefix such as `lin` (every `linkedin…` URL) can touch nearly every record of a tenant (#11484).
 *
 * The returned words still match indexed words they prefix (`smi` matches `Smith`), because the
 * index holds `smi` as a prefix of `smith`. Normalization, the minimum token length and the
 * field/token limits are the same as `tokenizeText`, so a query word is reachable exactly when
 * its full spelling is. `options.maxTerms` keeps only the first N distinct words (`0` or unset: no
 * extra limit); the `tokens` search strategy passes `resolveSearchMaxQueryTerms(config)`.
 */
export function tokenizeQuery(
  text: string,
  config?: SearchConfig,
  options?: { maxTerms?: number },
): TokenizationResult {
  const cfg = config ?? resolveSearchConfig()
  const limits = resolveSearchTokenLimits(cfg)
  const boundedText = limits.maxFieldChars > 0 ? text.slice(0, limits.maxFieldChars) : text
  const fieldLimit = limits.maxTokensPerField > 0 ? limits.maxTokensPerField : Number.POSITIVE_INFINITY
  const termLimit = options?.maxTerms && options.maxTerms > 0 ? options.maxTerms : Number.POSITIVE_INFINITY
  const tokenLimit = Math.min(fieldLimit, termLimit)
  const tokens = Array.from(new Set(splitTokens(boundedText, cfg.minTokenLength))).slice(0, tokenLimit)
  const hashes = tokens.map((token) => hashToken(token, cfg))
  return { tokens, hashes }
}

/**
 * Full-word query tokenization for search-token readers.
 *
 * Short/prefix-indexed fields use `tokenizeStrictQuery` (which prunes redundant prefixes
 * under the legacy prefix budget), whereas long-text / multiline fields use non-prefix-pruning
 * `tokenizeQuery` so multi-word queries like `"anna annabelle"` keep both `"anna"` and
 * `"annabelle"` when only whole words are indexed.
 */
export function tokenizeQueryForField(
  text: string,
  config?: SearchConfig,
  options?: { isLongText?: boolean; maxTerms?: number },
): TokenizationResult {
  const cfg = config ?? resolveSearchConfig()
  const maxTermsOpt = options?.maxTerms !== undefined ? { maxTerms: options.maxTerms } : undefined
  if (options?.isLongText) {
    return tokenizeQuery(text, cfg, maxTermsOpt)
  }
  return tokenizeStrictQuery(text, cfg, maxTermsOpt)
}
