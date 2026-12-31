import { countTokens as countO200kTokens } from 'gpt-tokenizer/encoding/o200k_base'

const MAX_CONTIGUOUS_RUN_LENGTH = 128
const TOKEN_COUNT_OPTIONS = { disallowedSpecial: new Set<string>() } as const

function isWhitespaceCodeUnit(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function isNewlineOrSlashCodeUnit(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2f
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Model-agnostic offline token estimate.
 *
 * Uses the `o200k_base` BPE encoding (GPT-4o / GPT-5 family) as a proxy. It is
 * NOT exact for non-OpenAI models — notably Claude, whose tokenizer is not
 * available offline — but it is deterministic, dependency-light, and a far
 * closer estimate than a chars/4 heuristic. Treat the result as an estimate.
 *
 * Long contiguous runs (non-whitespace, whitespace, or newline/slash sequences
 * that `o200k_base`'s split regex keeps in a single BPE piece) are chunked so
 * runtime stays linear instead of degrading quadratically in `bytePairMerge`.
 * Special tokens such as `<|endoftext|>` are counted as ordinary text rather
 * than throwing.
 *
 * Infrastructure only: this file knows nothing about any domain shape. Callers
 * that need to break a structure down into elements assemble their own totals
 * on top of this primitive.
 */
export function countTokens(text: string | null | undefined): number {
  if (!text) return 0

  let total = 0
  let sliceStart = 0
  let nonWhitespaceRun = 0
  let whitespaceRun = 0
  let newlineOrSlashRun = 0

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (isWhitespaceCodeUnit(code)) {
      whitespaceRun += 1
      nonWhitespaceRun = 0
    } else {
      nonWhitespaceRun += 1
      whitespaceRun = 0
    }

    if (isNewlineOrSlashCodeUnit(code)) {
      newlineOrSlashRun += 1
    } else {
      newlineOrSlashRun = 0
    }

    if (
      nonWhitespaceRun >= MAX_CONTIGUOUS_RUN_LENGTH ||
      whitespaceRun >= MAX_CONTIGUOUS_RUN_LENGTH ||
      newlineOrSlashRun >= MAX_CONTIGUOUS_RUN_LENGTH
    ) {
      let cutEnd = index + 1
      if (
        cutEnd < text.length &&
        isHighSurrogate(text.charCodeAt(cutEnd - 1)) &&
        isLowSurrogate(text.charCodeAt(cutEnd))
      ) {
        cutEnd += 1
        index += 1
      }
      const segment = sliceStart === 0 && cutEnd === text.length ? text : text.slice(sliceStart, cutEnd)
      total += countO200kTokens(segment, TOKEN_COUNT_OPTIONS)
      sliceStart = cutEnd
      nonWhitespaceRun = 0
      whitespaceRun = 0
      newlineOrSlashRun = 0
    }
  }

  if (sliceStart < text.length) {
    const tail = sliceStart === 0 ? text : text.slice(sliceStart)
    total += countO200kTokens(tail, TOKEN_COUNT_OPTIONS)
  }

  return total
}

/** The BPE encoding backing {@link countTokens}, surfaced so callers can label estimates. */
export const TOKEN_ENCODING = 'o200k_base' as const
