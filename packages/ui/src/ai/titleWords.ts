const WORD_START = /(^|[^\p{L}\p{M}\p{N}_'’])(\p{Ll})/gu

/**
 * Capitalizes the first letter of every word. Word boundaries are Unicode-aware so
 * accented letters (`ó`, `ą`, `ß`) and apostrophes never start a new word.
 */
export function titleWords(value: string): string {
  return value.replace(WORD_START, (_match, prefix: string, letter: string) => prefix + letter.toUpperCase())
}
