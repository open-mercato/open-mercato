const SECRET_WORD = /^(?:pwd|passcode|passphrase|secrets?|digests?|hash(?:es)?|credentials?|otp|totp|cvv|cvc|jwt|.*(?:passwords?|passwd|tokens?|hash|apikey|accesskey|privatekey|signingkey))$/
const SECRET_KEY_OWNERS = new Set(['api', 'access', 'private', 'signing', 'encryption', 'license', 'licence', 'auth'])
const ONE_TIME_CODE_OWNERS = new Set(['recovery', 'backup', 'verification'])

function splitFieldName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/**
 * Whether a field name says that the value is a credential or a digest. Such a value is never search
 * text and never part of a search answer, whatever the owning module's `fieldPolicy` declares.
 */
export function isSecretFieldName(name: string): boolean {
  const words = splitFieldName(name)
  return words.some((word, index) =>
    SECRET_WORD.test(word)
    || (word === 'salt' && index === words.length - 1)
    || (/^keys?$/.test(word) && index > 0 && SECRET_KEY_OWNERS.has(words[index - 1]))
    || (/^codes?$/.test(word) && index > 0 && ONE_TIME_CODE_OWNERS.has(words[index - 1])))
}

export function withoutSecretFields(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([name]) => !isSecretFieldName(name)))
}
