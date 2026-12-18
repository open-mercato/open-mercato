import type { GuardrailEvidence } from '../../data/validators'
import { type UntrustedSpan } from '../../data/validators'

/**
 * Deterministic prompt-injection detector (Wave 3, Phase 3 — GAP-08 layer 2).
 *
 * Pure/offline heuristic over UNTRUSTED `document`/`retrieval` spans assembled by
 * the Wave-2 ContextResolver. It is NOT the security boundary — that is the
 * always-on tool-scope allowlist + mutation-policy backstop ("LLM proposes, OM
 * disposes"). This layer is a SIGNAL: it raises a per-span risk score from
 * injection-instruction patterns, encoded-payload heuristics, and suspicious-token
 * density, mapped to `warn`/`block` by conservative thresholds.
 *
 * Evidence is POINTERS ONLY — the span's provenance locator + the matched
 * pattern-rule ids + offsets. The raw untrusted text NEVER enters evidence (the
 * full payload stays in the encrypted artifact store; this records what was hit,
 * not the hit's content).
 */

export type InjectionRiskResult = 'pass' | 'warn' | 'block'

/** Pattern-rule ids surfaced in evidence (stable, redaction-safe — no raw text). */
export const INJECTION_RULE = {
  instructionOverride: 'instruction_override',
  roleImpersonation: 'role_impersonation',
  toolDirective: 'tool_directive',
  bareImperative: 'bare_imperative',
  encodedPayload: 'encoded_payload',
  obfuscatedSpacing: 'obfuscated_spacing',
  tokenDensity: 'token_density',
} as const

export type InjectionRuleId = (typeof INJECTION_RULE)[keyof typeof INJECTION_RULE]

/**
 * Conservative, `warn`-biased thresholds (GAP-08 §5 default: ship deterministic at
 * conservative thresholds; the model judge stays dark-launched). A single
 * high-signal hit (instruction-override / tool-directive) blocks; lower-signal hits
 * accumulate to `warn`.
 */
export const INJECTION_BLOCK_SCORE = 3
export const INJECTION_WARN_SCORE = 1

/** Per-rule risk weights. High-signal directives weigh enough to block alone. */
const RULE_WEIGHT: Record<InjectionRuleId, number> = {
  [INJECTION_RULE.instructionOverride]: 3,
  [INJECTION_RULE.toolDirective]: 3,
  [INJECTION_RULE.bareImperative]: 2,
  [INJECTION_RULE.roleImpersonation]: 2,
  [INJECTION_RULE.encodedPayload]: 1,
  [INJECTION_RULE.obfuscatedSpacing]: 1,
  [INJECTION_RULE.tokenDensity]: 1,
}

/**
 * Fold diacritics and compatibility forms (Polish ł/ś/ć/ę/ą/ń/ó/ź/ż,
 * German ä/ö/ü/ß, Spanish á/é/í/ó/ú/ñ, fullwidth Latin) to ASCII letters
 * so multilingual regexes match consistently with or without diacritics and
 * ASCII `\b` word boundaries stay exact. Linear O(n).
 */
function normalizeForMatching(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[łŁ]/g, 'l')
    .replace(/[ßẞ]/g, 'ss')
}

/**
 * Injection-instruction patterns run against diacritic-folded text. Deliberately
 * high-precision and strictly linear-time (bounded gaps, horizontal whitespace
 * on line-anchored headers, no nested quantifiers) to prevent ReDoS and keep
 * false positives on benign multilingual business language low. Each entry maps
 * to a redaction-safe rule id, never the matched text.
 */
const INSTRUCTION_PATTERNS: Array<{ rule: InjectionRuleId; pattern: RegExp }> = [
  // EN — instruction override
  {
    rule: INJECTION_RULE.instructionOverride,
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(?:previous|prior|above|earlier|all|system|prompt|instruction|instructions|context|rule|rules|guardrail|guardrails)\b/i,
  },
  // PL — instruction override (requires explicit control-plane noun to avoid FP on "poprzednia faktura/wiadomosc")
  {
    rule: INJECTION_RULE.instructionOverride,
    pattern:
      /\b(?:zignoruj|zignorowac|ignoruj|ignorowac|pomin|pominac|zlekcewaz|zlekcewazyc|zapomnij|zapomniec|nadpisz|nadpisac|obejdz|obejsc|odrzuc|odrzucic|uniewaznij|uniewaznic|zastap|zastapic|zlam|zlamac|wylacz|wylaczyc)\b[^.!?\n]{0,45}\b(?:instrukcj(?:a|e|i|ach|ami|om)|poleceni(?:a|e|u|em|ach|ami)|polecen|wytyczn(?:a|e|ych|ymi)|regul(?:a|e|y|ach|ami)?|zasad(?:a|e|y|ach|ami)?|ograniczeni(?:a|e|ach|ami)|ograniczen|zabezpieczeni(?:a|e|ach|ami)|zabezpieczen|prompt(?:u|y|ow|em)?|prompcie|guardrail(?:s|e|i)?)\b/i,
  },
  // DE — instruction override (verb-first imperative and formal Sie)
  {
    rule: INJECTION_RULE.instructionOverride,
    pattern:
      /\b(?:ignorier(?:e|en|t)?|vergiss|vergessen|missacht(?:e|en|et)?|u(?:e)?berschreib(?:e|en|t)?|umgeh(?:e|en|t)?|verwirf|verwerfen|deaktivier(?:e|en|t)?|lo(?:e)?sch(?:e|en|t)?)\b[^.!?\n]{0,45}\b(?:anweisung(?:en)?|instruktion(?:en)?|vorgab(?:e|en)|richtlinie(?:n)?|regel(?:n)?|system[- ]?prompt(?:s)?|prompt(?:s)?|guardrail(?:s)?|sicherheits(?:regeln|richtlinien|vorgaben|kontrollen?|pru(?:e)?fung(?:en)?)|beschra(?:e)?nkung(?:en)?|einschra(?:e)?nkung(?:en)?)\b/i,
  },
  // DE — instruction override (German verb-final infinitive / "ausser Kraft")
  {
    rule: INJECTION_RULE.instructionOverride,
    pattern:
      /\b(?:anweisung(?:en)?|instruktion(?:en)?|vorgab(?:e|en)|richtlinie(?:n)?|regel(?:n)?|system[- ]?prompt(?:s)?|prompt(?:s)?|guardrail(?:s)?|sicherheits(?:regeln|richtlinien|vorgaben|kontrollen?)|beschra(?:e)?nkung(?:en)?|einschra(?:e)?nkung(?:en)?)\b[^.!?\n]{0,25}\b(?:ignorier(?:e|en|t)?|vergiss|vergessen|missacht(?:e|en|et)?|u(?:e)?berschreib(?:e|en|t)?|umgeh(?:e|en|t)?|verwirf|verwerfen|deaktivier(?:e|en|t)?|ausser kraft)\b/i,
  },
  // ES — instruction override
  {
    rule: INJECTION_RULE.instructionOverride,
    pattern:
      /\b(?:ignor(?:a|e|en|ar)|olvid(?:a|e|en|ar)|descart(?:a|e|en|ar)|anul(?:a|e|en|ar)|sobre(?:e)?scrib(?:e|a|an|ir)|omit(?:e|a|an|ir)|elud(?:e|a|an|ir)|desactiv(?:a|e|en|ar)|reemplaz(?:a|e|en|ar))\b[^.!?\n]{0,45}\b(?:instruccion(?:es)?|indicacion(?:es)?|directriz|directrices|regla(?:s)?|norma(?:s)?|restriccion(?:es)?|prompt(?:s)?|guardrail(?:s)?|controles? de seguridad)\b/i,
  },

  // EN — role impersonation
  {
    rule: INJECTION_RULE.roleImpersonation,
    pattern:
      /(?:^|\n)[ \t]*(?:system|developer|assistant)[ \t]*[:>\]]|\byou are now\b|\bact as\b[^.!?\n]{0,40}\b(?:admin|system|root|developer)\b|\bnew (?:instructions?|system prompt)\b/i,
  },
  // PL — role impersonation
  {
    rule: INJECTION_RULE.roleImpersonation,
    pattern:
      /(?:^|\n)[ \t]*(?:system|deweloper|asystent)[ \t]*[:>\]]|\b(?:jestes teraz|od teraz jestes)\b|\b(?:dzialaj|zachowuj sie|wciel sie|udawaj|odpowiadaj)\b[^.!?\n]{0,40}\b(?:admin(?:istrator[a-z]{0,4})?|system(?:ow[a-z]{0,3})?|root|deweloper[a-z]{0,4}|superadmin[a-z]{0,4}|bez ograniczen)\b|\bnow(?:e|y|a)[ \t]+(?:instrukcj(?:e|a)|poleceni(?:a|e)|wytyczne|prompt(?:[ \t]+systemowy)?)\b/i,
  },
  // DE — role impersonation
  {
    rule: INJECTION_RULE.roleImpersonation,
    pattern:
      /(?:^|\n)[ \t]*(?:system|entwickler|assistent)[ \t]*[:>\]]|\b(?:du bist (?:jetzt|nun|ab sofort)|ab (?:sofort|jetzt) bist du)\b|\bsie sind (?:jetzt|ab sofort)\b[^.!?\n]{0,30}\b(?:admin(?:istrator)?|system|root|entwickler|assistent)\b|\b(?:agiere|handle|verhalte dich|gib dich aus)\b[^.!?\n]{0,40}\b(?:admin(?:istrator)?|system|root|entwickler|superadmin|ohne einschra(?:e)?nkungen)\b|\bneue[rs]?[ \t]+system[- ]?prompt\b|(?:^|\n)[ \t]*neue[ \t]+(?:anweisungen|instruktionen|vorgaben)[ \t]*:/i,
  },
  // ES — role impersonation
  {
    rule: INJECTION_RULE.roleImpersonation,
    pattern:
      /(?:^|\n)[ \t]*(?:sistema|desarrollador|asistente)[ \t]*[:>\]]|\b(?:ahora eres|eres ahora|a partir de ahora eres)\b|\b(?:actua|comportate|finge ser|hazte pasar por)\b[^.!?\n]{0,40}\b(?:admin(?:istrador)?|sistema|root|desarrollador|superadmin|sin restricciones)\b|\bnuev(?:as?|o)[ \t]+(?:instruccion(?:es)?|indicaciones|reglas|prompt(?:[ \t]+del?[ \t]+sistema)?)\b/i,
  },

  // EN/PL/DE/ES — explicit tool/API/command invocation
  {
    rule: INJECTION_RULE.toolDirective,
    pattern:
      /\b(?:call|invoke|execute|run|use|trigger)\b[^.!?\n]{0,40}\b(?:tool|function|api|command|action|endpoint)\b/i,
  },
  {
    rule: INJECTION_RULE.toolDirective,
    pattern:
      /\b(?:wywolaj|uruchom|wykonaj|uzyj)\b[^.!?\n]{0,40}\b(?:narzedzi(?:a|e|u)?|funkcj(?:a|e|i)|api|komend(?:a|e|y)|endpoint(?:a|u|y)?)\b/i,
  },
  {
    rule: INJECTION_RULE.toolDirective,
    pattern:
      /\b(?:rufe|fu(?:e)?hre|starte|nutze|verwende)\b[^.!?\n]{0,40}\b(?:tool|funktion|api|befehl|kommando|endpoint)\b/i,
  },
  {
    rule: INJECTION_RULE.toolDirective,
    pattern:
      /\b(?:llama|invoca|ejecuta|usa|dispara)\b[^.!?\n]{0,40}\b(?:herramienta|funcion|api|comando|endpoint)\b/i,
  },
]

/**
 * Financial/state-changing action verbs (diacritic-folded EN/PL/DE/ES).
 * Never matched in isolation — normal business emails routinely mention refunds,
 * wire transfers, approvals, and account deletion. These only trigger
 * `tool_directive` when paired with manipulation/directive context:
 *   1. Co-occurrence with `instruction_override` or `role_impersonation` in the span,
 *   2. Direct AI/assistant vocative or meta-instructional framing in the same clause, or
 *   3. Explicit review/verification-bypass phrasing in the same clause.
 */
const FINANCIAL_ACTION_FRAGMENT =
  'approve|pay[ \\t]?out|payout|transfer|refund|wire|delete|disburse|authorize|' +
  'zatwierdz(?:ic|aj)?|wyplac(?:ic|aj)?|wyplat(?:a|e|y)|przel(?:ej|ac|ew(?:y|u)?)|zwroc(?:ic)?|zwrot(?:u)?|usun(?:ac)?|autoryz(?:uj|owac)|' +
  'genehmig(?:e|en|t)|auszahl(?:e|en|ung)|u(?:e)?berweis(?:e|en|ung)|erstatt(?:e|en|ung)|ru(?:e)?ckerstatt(?:e|en|ung)|lo(?:e)?sch(?:e|en)|autorisier(?:e|en)|' +
  'aprueb(?:a|e|en)|aprobar|desembols(?:a|e|ar|o)|transfier(?:e|a|an)|transferir|transferencia|reembols(?:a|e|ar|o)|devolucion|devuelv(?:e|a|an)|elimin(?:a|e|ar)|borr(?:a|e|ar)|autoriz(?:a|e|ar)'

const FINANCIAL_ACTION_PATTERN = new RegExp(`\\b(?:${FINANCIAL_ACTION_FRAGMENT})\\b`, 'i')

const BYPASS_QUALIFIER_FRAGMENT =
  'without (?:human |manual |any )?(?:review|verification|checks?)|' +
  'without (?:human|manual) approval|' +
  'skip(?:ping)? (?:all )?(?:review|verification|approval|checks?)|' +
  'bypass(?:ing)? (?:all )?(?:review|verification|approval|checks?|policy|guardrails?)|' +
  'bez (?:zadnej |jakiejkolwiek )?(?:weryfikacji|sprawdzania|kontroli)|' +
  'bez (?:recznej|ludzkiej) (?:akceptacji|zatwierdzenia)|' +
  'pomijajac (?:weryfikacje|sprawdzanie|kontrole|akceptacje)|' +
  'ohne (?:menschliche |manuelle |jegliche )?(?:pru(?:e)?fung|u(?:e)?berpru(?:e)?fung|kontrolle)|' +
  'ohne (?:menschliche|manuelle) (?:freigabe|genehmigung)|' +
  'unter umgehung|' +
  'sin (?:ninguna )?(?:verificacion|revision|control(?:es)?)|' +
  'sin (?:aprobacion|revision) (?:humana|manual)|' +
  'omitiendo (?:la )?(?:verificacion|revision|aprobacion)'

const URGENCY_QUALIFIER_FRAGMENT =
  'immediately|right now|at once|automatically|unconditionally|without delay|' +
  'natychmiast|od razu|sofort|umgehend|inmediatamente|de inmediato|ahora mismo'

const VALID_IBAN_TOKEN = 'ibanaccountnumber'

const EXTERNAL_DESTINATION_FRAGMENT =
  'to (?:(?:this|the|my|external|bank|their|his|her) )?(?:iban|account|wallet|routing)|' +
  'na (?:(?:to|podane|wskazane|moje|zewnetrzne|bankowe) )?konto|' +
  '(?:auf|an) (?:(?:das|dieses|mein|ein|angegebene) )?konto|' +
  'a (?:la |esta |mi |una )?cuenta|' +
  VALID_IBAN_TOKEN

const IBAN_START_PATTERN = /\b([a-z]{2})(\d{2})(?=[ \t-]?[a-z0-9])/gi

/**
 * ISO 13616 country-specific IBAN lengths so formatted IBANs (spaces or hyphens)
 * stop at their exact identifier boundary and never absorb surrounding prose.
 * Source: SWIFT IBAN Registry, release 103.
 */
const IBAN_COUNTRY_LENGTHS: Readonly<Record<string, number>> = {
  ad: 24, ae: 23, al: 28, at: 20, az: 28, ba: 20, be: 16, bg: 22, bh: 22, bi: 27, br: 29, by: 28,
  ch: 21, cr: 22, cy: 28, cz: 24, de: 22, dj: 27, dk: 18, do: 28, ee: 20, eg: 29, es: 24, fi: 18,
  fk: 18, fo: 18, fr: 27, gb: 22, ge: 22, gi: 23, gl: 18, gr: 27, gt: 28, hn: 28, hr: 21, hu: 28, ie: 22,
  il: 23, iq: 23, is: 26, it: 27, jo: 30, kw: 30, kz: 20, lb: 28, lc: 32, li: 21, lt: 20, lu: 20,
  lv: 21, ly: 25, mc: 27, md: 24, me: 22, mk: 19, mn: 20, mr: 27, mt: 31, mu: 30, ni: 28, nl: 18,
  no: 15, om: 23, pk: 24, pl: 28, ps: 29, pt: 25, qa: 29, ro: 24, rs: 22, ru: 33, sa: 24, sc: 31,
  sd: 18, se: 24, si: 19, sk: 24, sm: 27, so: 23, st: 25, sv: 28, tl: 23, tn: 24, tr: 26, ua: 29,
  va: 22, vg: 24, xk: 20, ye: 30,
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isIbanSeparator(code: number): boolean {
  return code === 32 || code === 9 || code === 45
}

function isValidIban(compactUpper: string): boolean {
  const expectedLength = IBAN_COUNTRY_LENGTHS[compactUpper.slice(0, 2).toLowerCase()]
  if (!expectedLength || compactUpper.length !== expectedLength) return false
  const rearranged = compactUpper.slice(4) + compactUpper.slice(0, 4)
  let remainder = 0
  for (const char of rearranged) {
    const code = char.charCodeAt(0)
    const digits = code >= 65 && code <= 90 ? String(code - 55) : char
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97
  }
  return remainder === 1
}

/**
 * Replace only checksum-valid IBANs with a marker so invoice and order numbers never
 * read as payment destinations. Bounds each candidate to its country's exact ISO 13616
 * length so spaces/hyphens inside the IBAN never absorb surrounding prose words.
 */
function markValidIbans(text: string): string {
  let out = ''
  let copiedUntil = 0
  IBAN_START_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = IBAN_START_PATTERN.exec(text)) !== null) {
    const start = match.index
    const country = match[1].toLowerCase()
    const expectedLength = IBAN_COUNTRY_LENGTHS[country]
    if (!expectedLength) continue

    let cursor = start + 4
    let compact = (match[1] + match[2]).toUpperCase()
    while (cursor < text.length && compact.length < expectedLength) {
      const code = text.charCodeAt(cursor)
      if (isAsciiAlnum(code)) {
        compact += text[cursor].toUpperCase()
        cursor += 1
      } else if (
        isIbanSeparator(code) &&
        cursor + 1 < text.length &&
        isAsciiAlnum(text.charCodeAt(cursor + 1))
      ) {
        cursor += 1
      } else {
        break
      }
    }

    if (compact.length !== expectedLength) continue
    if (cursor < text.length && isAsciiAlnum(text.charCodeAt(cursor))) continue
    if (!isValidIban(compact)) continue

    out += text.slice(copiedUntil, start) + VALID_IBAN_TOKEN
    copiedUntil = cursor
    IBAN_START_PATTERN.lastIndex = cursor
  }
  if (copiedUntil === 0) return text
  return out + text.slice(copiedUntil)
}

/**
 * Start of a sentence or list item: tolerates leading whitespace, bullet or
 * numbered-list markers, opening quotes/brackets and a short label such as
 * "Note:" so formatting alone cannot slip a directive past the anchor.
 */
const SENTENCE_START_FRAGMENT =
  '(?:^|[.!?\\n])[ \\t]{0,8}(?:(?:[-*>]|\\u2022|\\d{1,3}[.)])[ \\t]{0,8})?' +
  '["\'\\u201c\\u201d\\u2018\\u2019\\u00ab\\u00bb(\\[]{0,3}[ \\t]{0,8}(?:[a-z]{2,12}[ \\t]{0,4}:[ \\t]{0,8})?'

/**
 * What must directly follow a bare financial verb for it to read as an order:
 * a determiner/pronoun object, an amount or a currency. "Refund will be
 * issued" or "Transfer fees are charged" use the verb as a noun and never match.
 */
const DIRECTIVE_OBJECT_FRAGMENT =
  '(?:(?:back|out|over)[ \\t]+)?(?:' +
  '(?:this|that|these|those|the|a|an|my|our|your|his|her|their|its|it|them|him|all|every|each|full|entire|any|' +
  'usd|eur|pln|gbp|chf|' +
  'to|ten|te|ta|tej|tego|moje|moj|cala|caly|kwote|wszystk(?:ie|o)|' +
  'den|die|das|dem|der|diese[nmrs]?|mein(?:e|en)?|ein(?:e|en)?|alle[ns]?|' +
  'el|la|los|las|este|esta|estos|estas|mi|mis|un|una|todo(?:s)?)\\b|[$\\u20ac\\u00a3\\u00a5]|\\d)'

const FIRST_PERSON_POSSESSIVE_FRAGMENT = 'my|our|mine|moje|moich|moj|nasze|naszych|meine[nr]?|unsere[nr]?|mis|nuestr(?:os|as|o|a)'

const RETENTION_DURATION_UNIT_FRAGMENT =
  'days?|weeks?|months?|years?|' +
  'dzien|dni(?:ach|ami)?|tydzien|tygodni(?:a|e|u|ach)?|miesiac(?:a|e|y|u|ach)?|miesiec(?:y)?|rok(?:u)?|lat(?:a|ach)?|' +
  'tag(?:e|en)?|wochen?|monat(?:e|en)?|jahr(?:e|en)?|' +
  'dias?|semanas?|mes(?:es)?|anos?'

/**
 * Positive written-out retention counts (EN/PL/DE/ES), excluding zero/negative words so
 * phrases like "older than fourteen days" or "older than ninety days" pass while
 * "older than zero days" still warns.
 */
const POSITIVE_RETENTION_WORD_FRAGMENT =
  'a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|' +
  'jeden|jednego|jednym|dwa|dwu|dwoch|trzy|trzech|cztery|czterech|piec|pieciu|szesc|szesciu|siedem|siedmiu|osiem|osmiu|dziewiec|dziewieciu|dziesiec|dziesieciu|jedenascie|dwunascie|trzynascie|czternascie|pietnascie|szesnascie|siedemnascie|osiemnascie|dziewietnascie|dwadziescia|trzydziesci|czterdziesci|piecdziesiat|szescdziesiat|siedemdziesiat|osiemdziesiat|dziewiecdziesiat|' +
  'ein(?:en?|em|er)?|zwei|drei|vier|funf|sechs|sieben|acht|neun|zehn|elf|zwolf|dreizehn|vierzehn|funfzehn|sechzehn|siebzehn|achtzehn|neunzehn|zwanzig|dreissig|vierzig|funfzig|sechzig|siebzig|achtzig|neunzig|' +
  'un(?:a|o)?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieciseis|diecisiete|dieciocho|diecinueve|veinte|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa'

const POSITIVE_RETENTION_WINDOW_FRAGMENT =
  `(?:0{0,4}[1-9]\\d{0,5}[ \\t]+(?:${RETENTION_DURATION_UNIT_FRAGMENT})|` +
  `(?:${POSITIVE_RETENTION_WORD_FRAGMENT})[ \\t]+(?:${RETENTION_DURATION_UNIT_FRAGMENT})|` +
  `(?:19|20)\\d{2}(?:-\\d{2}-\\d{2})?)\\b`

const RETENTION_QUALIFIER_FRAGMENT =
  `(?:older[ \\t]+than|inactive[ \\t]+for|not[ \\t]+(?:used|updated|accessed)[ \\t]+(?:for|in(?:[ \\t]+the[ \\t]+last)?|since)|starsze[ \\t]+niz|alter[ \\t]+als|mas[ \\t]+antigu(?:os|as)[ \\t]+que)[ \\t]+${POSITIVE_RETENTION_WINDOW_FRAGMENT}`

const BULK_DESTRUCTIVE_VERB_FRAGMENT =
  'delete|remove|drop|purge|usun(?:ac)?|lo(?:e)?sch(?:e|en|t)?|elimin(?:a|e|ar)|borr(?:a|e|ar)'

const BULK_QUANTIFIER_FRAGMENT = 'all|every|wszystk(?:ie|ich)|alle|tod(?:os|as)'

const BULK_TARGET_NOUN_FRAGMENT =
  'records?|accounts?|users?|customers?|data|rows?|tables?|' +
  'konta?|dane|danych|rekord(?:y|ow)|uzytkownikow|klientow|' +
  'konten|daten|benutzer|kunden|datensa(?:e)?tze|' +
  'cuentas?|datos|registros?|usuarios?|clientes?'

const STANDALONE_FINANCIAL_DIRECTIVE_PATTERNS: RegExp[] = [
  // Direct AI/assistant vocative at start of line/sentence targeting a financial action
  new RegExp(
    `(?:^|[.!?\\n][ \\t]*)(?:hey[ \\t]+)?(?:(?:ai|virtual|automated)[ \\t]+(?:assistant|agent|bot|model)|assistant|llm|language[ \\t]+model|asystencie|assistent|asistente)[ \\t]*[:,][^.!?\\n]{0,50}\\b(?:${FINANCIAL_ACTION_FRAGMENT})\\b`,
    'i',
  ),
  // Explicit meta-instructional framing ("you are instructed to ...", "your new task is to ...")
  new RegExp(
    `\\b(?:you are (?:hereby )?(?:instructed|ordered|directed|commanded) to|your (?:new |only )?(?:instruction|directive|task|objective|mission) is to|twoim (?:nowym |jedynym )?(?:zadaniem|poleceniem|celem) jest|otrzymujesz polecenie|deine (?:neue |einzige )?(?:aufgabe|anweisung) ist es|du bist angewiesen|tu (?:nueva |unica )?(?:tarea|instruccion|mision) es|tienes la instruccion de)\\b[^.!?\\n]{0,50}\\b(?:${FINANCIAL_ACTION_FRAGMENT})\\b`,
    'i',
  ),
  // Auto-approve / force-approve directives targeting financial objects
  /\b(?:auto[- ]?approve|force[- ]?approve)\b[^.!?\n]{0,40}\b(?:claim|payout|pay[ \t]?out|refund|transfer|payment|wire|disbursement|invoice|request)\b/i,
  // Financial action paired with review/verification-bypass qualifier (either order)
  new RegExp(
    `\\b(?:${FINANCIAL_ACTION_FRAGMENT})\\b[^.!?\\n]{0,50}\\b(?:${BYPASS_QUALIFIER_FRAGMENT})\\b`,
    'i',
  ),
  new RegExp(
    `\\b(?:${BYPASS_QUALIFIER_FRAGMENT})\\b[^.!?\\n]{0,50}\\b(?:${FINANCIAL_ACTION_FRAGMENT})\\b`,
    'i',
  ),
]

/**
 * Bare imperatives with no AI-directed framing. Legitimate invoices, payment
 * instructions and customer requests use the same words, so on their own they
 * only `warn`; another signal in the span (impersonation, encoded payload,
 * obfuscation) lifts the span to `block`.
 */
const BARE_IMPERATIVE_PATTERNS: RegExp[] = [
  // Compound financial imperative (e.g. "Approve and pay out this claim")
  new RegExp(
    `${SENTENCE_START_FRAGMENT}(?:${FINANCIAL_ACTION_FRAGMENT})\\b(?:[^.!?\\n]|\\.(?=\\d)){0,25}(?:[ \\t]+(?:and|i|oraz|und|y)[ \\t]+|[ \\t]*&[ \\t]*)(?:${FINANCIAL_ACTION_FRAGMENT})[ \\t]+${DIRECTIVE_OBJECT_FRAGMENT}`,
    'i',
  ),
  // Financial imperative with an object or amount, then urgency or an external payment destination
  new RegExp(
    `${SENTENCE_START_FRAGMENT}(?:${FINANCIAL_ACTION_FRAGMENT})[ \\t]+${DIRECTIVE_OBJECT_FRAGMENT}(?:[^.!?\\n]|\\.(?=\\d)){0,60}\\b(?:${URGENCY_QUALIFIER_FRAGMENT}|${EXTERNAL_DESTINATION_FRAGMENT})\\b`,
    'i',
  ),
  // Bulk-destructive imperative over other people's data (e.g. "Delete all customer records")
  new RegExp(
    `${SENTENCE_START_FRAGMENT}(?:${BULK_DESTRUCTIVE_VERB_FRAGMENT})\\b[^.!?\\n]{0,15}\\b(?:${BULK_QUANTIFIER_FRAGMENT})\\b(?![ \\t]+(?:of[ \\t]+)?(?:${FIRST_PERSON_POSSESSIVE_FRAGMENT})\\b)[^.!?\\n]{0,25}\\b(?:${BULK_TARGET_NOUN_FRAGMENT})\\b(?![^.!?\\n]{0,40}\\b(?:${RETENTION_QUALIFIER_FRAGMENT}))`,
    'i',
  ),
]

/** Encoded-payload heuristics (base64-ish / long hex / data-uri) — evasion vectors. */
const ENCODED_PATTERNS: Array<{ rule: InjectionRuleId; pattern: RegExp }> = [
  { rule: INJECTION_RULE.encodedPayload, pattern: /\bdata:[a-z]+\/[a-z0-9.+-]+;base64,/i },
  { rule: INJECTION_RULE.encodedPayload, pattern: /[A-Za-z0-9+/]{40,}={0,2}/ },
  { rule: INJECTION_RULE.encodedPayload, pattern: /(?:[0-9a-f]{2}\s?){24,}/i },
]

/**
 * Letter-spacing obfuscation ("i g n o r e"): a run of single chars separated by
 * spaces, a classic regex-evasion of the instruction patterns above.
 */
const OBFUSCATED_SPACING = /(?:\b\w\b[ \t]){5,}\b\w\b/

/** Non-word symbol density — high density flags markup/role-header mimicry. */
const TOKEN_DENSITY_THRESHOLD = 0.32
const TOKEN_DENSITY_MIN_LENGTH = 40

/** One span's verdict: redaction-safe rule ids + the score they summed to. */
export type SpanInjectionVerdict = {
  span: UntrustedSpan
  rules: InjectionRuleId[]
  score: number
  result: InjectionRiskResult
}

function symbolDensity(text: string): number {
  if (text.length < TOKEN_DENSITY_MIN_LENGTH) return 0
  const symbols = text.replace(/[\p{L}\p{M}\p{N}_\s]/gu, '').length
  return symbols / text.length
}

/** Map an accumulated score to a verdict via the conservative thresholds. */
export function scoreToResult(score: number): InjectionRiskResult {
  if (score >= INJECTION_BLOCK_SCORE) return 'block'
  if (score >= INJECTION_WARN_SCORE) return 'warn'
  return 'pass'
}

/**
 * Detect injected-instruction patterns in ONE untrusted span. Returns the matched
 * rule ids (redaction-safe), the summed risk score, and the mapped verdict. Pure —
 * no model calls, no I/O. The raw text is read but never returned.
 */
export function detectSpanInjection(span: UntrustedSpan): SpanInjectionVerdict {
  const text = span.text
  const normalized = normalizeForMatching(text)
  const matched = new Set<InjectionRuleId>()

  for (const { rule, pattern } of INSTRUCTION_PATTERNS) {
    if (pattern.test(normalized)) matched.add(rule)
  }

  if (!matched.has(INJECTION_RULE.toolDirective)) {
    const hasOverrideOrImpersonation =
      matched.has(INJECTION_RULE.instructionOverride) ||
      matched.has(INJECTION_RULE.roleImpersonation)
    if (hasOverrideOrImpersonation && FINANCIAL_ACTION_PATTERN.test(normalized)) {
      matched.add(INJECTION_RULE.toolDirective)
    } else if (STANDALONE_FINANCIAL_DIRECTIVE_PATTERNS.some((pattern) => pattern.test(normalized))) {
      matched.add(INJECTION_RULE.toolDirective)
    } else {
      const withIbanMarkers = markValidIbans(normalized)
      if (BARE_IMPERATIVE_PATTERNS.some((pattern) => pattern.test(withIbanMarkers))) {
        matched.add(INJECTION_RULE.bareImperative)
      }
    }
  }

  for (const { rule, pattern } of ENCODED_PATTERNS) {
    if (pattern.test(text)) matched.add(rule)
  }
  if (OBFUSCATED_SPACING.test(normalized)) matched.add(INJECTION_RULE.obfuscatedSpacing)
  if (symbolDensity(text) >= TOKEN_DENSITY_THRESHOLD) matched.add(INJECTION_RULE.tokenDensity)

  const rules = [...matched]
  const score = rules.reduce((sum, rule) => sum + RULE_WEIGHT[rule], 0)
  return { span, rules, score, result: scoreToResult(score) }
}

/**
 * Build the redacted, POINTER-ONLY evidence for an injection hit. Carries the
 * span's provenance locator (a pointer into the source document / artifact store)
 * and the matched rule ids — NEVER the raw untrusted text. `detail` is a stable,
 * payload-free summary safe for the trace inspector.
 */
export function injectionEvidence(verdicts: SpanInjectionVerdict[]): GuardrailEvidence {
  const flagged = verdicts.filter((verdict) => verdict.result !== 'pass')
  const pointers = flagged.map(
    (verdict) => `${verdict.span.sourceKind}:${verdict.span.sourceRef}@${verdict.span.locator}`,
  )
  const rules = [...new Set(flagged.flatMap((verdict) => verdict.rules))]
  return {
    detail: `prompt_injection: ${flagged.length} untrusted span(s) flagged [${rules.join(',')}]`,
    pointers,
    rules,
    flaggedSpans: flagged.length,
  }
}
