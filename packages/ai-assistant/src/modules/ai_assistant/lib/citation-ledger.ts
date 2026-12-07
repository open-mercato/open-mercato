import {
  AI_CITATIONS_MAX_PER_CALL,
  AI_CITATION_CANDIDATES_MAX_PER_CALL,
  AI_RUN_CITATIONS_MAX,
  citationIdentityKey,
  type AiCitation,
  type AiCitationCandidate,
  type AiCitationCandidateCollector,
  type AiCitationDeclarationResult,
  type AiCitationsPartPayload,
  type AiRunCitation,
} from '@open-mercato/shared/lib/ai/citations'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('ai_assistant').child({ component: 'citation-ledger' })

export const CITATION_LEDGER_MAX_PER_CALL = AI_CITATION_CANDIDATES_MAX_PER_CALL
export const CITATION_LEDGER_MAX_PER_TURN = 200
export const CITATION_SOURCES_MAX_PER_TURN = 20
export const CITATION_DECLARE_MAX_REFS = 20
export const CITATION_READ_MAX_PER_CALL = AI_CITATIONS_MAX_PER_CALL
export const CITATION_READ_MAX_PER_TURN = 50

type LedgerEntry = {
  key: string
  candidate: AiCitationCandidate
  callIndex: number
}

export interface CitationCallStage {
  collector: AiCitationCandidateCollector
  commit(): void
  discard(): void
}

export interface CitationLedger {
  forCall(): CitationCallStage
  declare(refs: readonly unknown[]): AiCitationDeclarationResult
  hasCandidates(): boolean
  snapshot(): AiCitationsPartPayload | null
  runCitations(): AiRunCitation[]
}

function toDisplayCitation(candidate: AiCitationCandidate): AiCitation {
  const { aliases: _aliases, ...citation } = candidate
  return citation
}

function recordIdOf(candidate: AiCitationCandidate): string | null {
  if (candidate.kind !== 'record') return null
  const separator = candidate.ref.lastIndexOf(':')
  if (separator < 0 || separator === candidate.ref.length - 1) return null
  return candidate.ref.slice(separator + 1)
}

const CITATION_CANDIDATE_MAX_ALIASES = 5

function mergeMissingFields(target: AiCitationCandidate, source: AiCitationCandidate): AiCitationCandidate {
  const merged: AiCitationCandidate = { ...target }
  if (!merged.label && source.label) merged.label = source.label
  if (!merged.href && source.href) merged.href = source.href
  if (source.aliases?.length) {
    const aliases = [...(merged.aliases ?? [])]
    for (const alias of source.aliases) if (!aliases.includes(alias)) aliases.push(alias)
    merged.aliases = aliases.slice(0, CITATION_CANDIDATE_MAX_ALIASES)
  }
  return merged
}

export function createCitationLedger(): CitationLedger {
  const entries = new Map<string, LedgerEntry>()
  const declared: string[] = []
  let nextCallIndex = 0
  let overflowLogged = false

  const commitCandidates = (candidates: readonly AiCitationCandidate[], callIndex: number) => {
    for (const candidate of candidates) {
      const key = citationIdentityKey(candidate)
      const existing = entries.get(key)
      if (existing) {
        existing.candidate = mergeMissingFields(existing.candidate, candidate)
        continue
      }
      if (entries.size >= CITATION_LEDGER_MAX_PER_TURN) {
        if (!overflowLogged) {
          overflowLogged = true
          logger.warn('Citation ledger is full; further candidates are ignored', { cap: CITATION_LEDGER_MAX_PER_TURN })
        }
        continue
      }
      entries.set(key, { key, candidate, callIndex })
    }
  }

  const resolveRef = (ref: string): string | null => {
    const exact = [...entries.values()].filter((entry) => entry.candidate.ref === ref)
    if (exact.length === 1) return exact[0].key
    if (exact.length > 1) return null
    const byId = [...entries.values()].filter(
      (entry) => recordIdOf(entry.candidate) === ref || (entry.candidate.aliases ?? []).includes(ref),
    )
    return byId.length === 1 ? byId[0].key : null
  }

  const declare = (refs: readonly unknown[]): AiCitationDeclarationResult => {
    let accepted = 0
    const rejected: string[] = []
    for (const raw of refs.slice(0, CITATION_DECLARE_MAX_REFS)) {
      const ref = typeof raw === 'string' ? raw.trim() : ''
      if (!ref) continue
      const key = resolveRef(ref)
      if (!key) {
        rejected.push(ref)
        continue
      }
      if (declared.includes(key)) {
        accepted += 1
        continue
      }
      if (declared.length >= CITATION_SOURCES_MAX_PER_TURN) {
        rejected.push(ref)
        continue
      }
      declared.push(key)
      accepted += 1
    }
    if (rejected.length > 0) logger.debug('Rejected citation declarations', { rejected: rejected.length })
    return { accepted, rejected }
  }

  const readList = (): AiCitation[] => {
    const perCall = new Map<number, number>()
    const read: AiCitation[] = []
    for (const entry of entries.values()) {
      if (read.length >= CITATION_READ_MAX_PER_TURN) break
      const used = perCall.get(entry.callIndex) ?? 0
      if (used >= CITATION_READ_MAX_PER_CALL) continue
      perCall.set(entry.callIndex, used + 1)
      read.push(toDisplayCitation(entry.candidate))
    }
    return read
  }

  const declaredList = (): AiCitation[] =>
    declared
      .map((key) => entries.get(key))
      .filter((entry): entry is LedgerEntry => Boolean(entry))
      .map((entry) => toDisplayCitation(entry.candidate))

  return {
    forCall() {
      const callIndex = nextCallIndex
      nextCallIndex += 1
      let staged: AiCitationCandidate[] = []
      let settled = false
      return {
        collector: {
          register(candidates) {
            if (settled) return
            const room = CITATION_LEDGER_MAX_PER_CALL - staged.length
            if (room <= 0) return
            staged.push(...candidates.slice(0, room))
          },
          declare,
        },
        commit() {
          if (settled) return
          settled = true
          commitCandidates(staged, callIndex)
          staged = []
        },
        discard() {
          settled = true
          staged = []
        },
      }
    },
    declare,
    hasCandidates: () => entries.size > 0,
    snapshot() {
      if (entries.size === 0) return null
      return { citations: declaredList(), read: readList(), readTotal: entries.size }
    },
    runCitations() {
      const cited: AiRunCitation[] = declaredList().map((citation) => ({ ...citation, cited: true }))
      const citedKeys = new Set(declared)
      const remaining: AiRunCitation[] = []
      for (const citation of readList()) {
        if (citedKeys.has(citationIdentityKey(citation))) continue
        remaining.push({ ...citation, cited: false })
      }
      return [...cited, ...remaining].slice(0, AI_RUN_CITATIONS_MAX)
    },
  }
}
