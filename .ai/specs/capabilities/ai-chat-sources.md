# Capability: ai-chat-sources

Operators using the in-app AI chat see, under each answer, the records the answer presents and the records the turn read, each linking to its backend page.

## Requirement: Tool-emitted citations are shown under the answer
The system SHALL show under an assistant answer, as numbered Sources, only the records the model declared through `meta.cite_sources` that a tool returned in the same turn, and SHALL present a collapsed "Records read (N)" list subject to §3 display caps.

### Scenario: Search with many hits, answer about one
- WHEN `search.hybrid_search` returns 15 deals and the model declares one of them
- THEN Sources shows exactly that deal with its title and `/backend/customers/deals/<id>` link, and "Records read (15)" is collapsed below it

Source: .ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md

## Requirement: Sources are grounded in the turn's reads
The system SHALL never show as a Source a record that no tool returned in the same turn, whatever refs the model declares.

### Scenario: Fabricated ref
- WHEN the model declares `customers:customer_deal:<uuid-not-read>` and one ref that `customers.get_deal` returned
- THEN only the returned deal is shown and the tool result lists the other ref as rejected

Source: .ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md

## Requirement: Read records are the fallback
The system SHALL show the collapsed "Records read (N)" list when the model declares nothing.

### Scenario: No declaration
- WHEN `customers.get_person` returns Jan Kowalski and the model answers without calling `meta.cite_sources`
- THEN no Sources list is shown and "Records read (1)" contains Jan Kowalski linking to `/backend/customers/people-v2/<customerId>`

Source: .ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md

## Requirement: Domain reads offer their records
The system SHALL register every record returned by the candidate tools in §Tool coverage with the search entity id, presenter label and module URL.

### Scenario: Same record from two tools
- WHEN `search.hybrid_search` and `customers.get_deal` both return deal D and the model declares D
- THEN Sources shows one entry for D

Source: .ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md

## Requirement: Long source lists are truncated
The system SHALL show the first 5 Sources and a "Show more (N)" control for the rest.

### Scenario: Seven sources
- WHEN the turn part has 7 declared citations
- THEN 5 are visible and "Show more (2)" reveals the other 2

Source: .ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md
