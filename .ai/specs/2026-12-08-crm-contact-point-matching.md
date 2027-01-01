# CRM contact-point matching

> **Status: draft, not scheduled.** This spec takes over the secondary-address matching design removed from [CRM contact points](2026-10-22-crm-contact-points.md) during its council round 4. It needs its own council review before implementation. It depends on contact points being merged.

## 📝 TLDR

Let channel email linking, the inbound contact lookup and the duplicate-phone warning match a person's secondary contact points as well as their primary fields. The work covers three parts:
- keyed lookup digests on contact points, with a pepper fingerprint so stale digests are detected rather than trusted;
- a coverage gate before automatic linking;
- a precise ambiguity contract for the existing primary matchers.

Until this ships, secondary contact points are stored and edited but never matched.

## Open Questions

These came from the contact-points council (round 4) and must be answered before this spec is reviewed:

1. **Primary digest rotation (F-06).** `lookup-hashes:backfill` recomputes `primary_email_hash` only for scopes where the field is encrypted, so a pepper rotation can leave old primary digests that the gate cannot see. Does this spec add a fingerprint for parent digests, or a gate that refuses to match while the old pepper is configured?
2. **Inconclusive primary lookups (F-07, F-42).** Today a primary candidate that cannot be decrypted is skipped. Secondary linking must treat an unreadable or ambiguous primary result as inconclusive, not as a miss. Which result does the existing primary matcher return, and how does it change?
3. **Inbound primary map lifetime (F-08, F-31).** `createInboundEmailContactLookup` builds its primary map once per lookup instance. How long may that map live before an address reassignment makes it wrong, and must it be rebuilt per message?
4. **Match predicate (F-21).** Which delivery states (`bounced`, `invalid`), normalization states and drift conditions exclude a point from matching? The predicate must be stated as SQL plus verification, not prose.
5. **Plaintext mode bounds (F-22).** Plaintext matching on `normalized_value` has no value index. Either add one for scopes that do not encrypt, or bound candidate materialization and define the overflow result.
6. **Parent coverage index (F-44).** `customer_entities_unhashed_email_idx` is not empty in scopes where `primary_email` is not encrypted. Should the probe apply only to encrypting scopes, and how is that decided per row?
7. **Replay of derived columns (F-16, F-45).** Contact-point undo/redo compares and restores full rows. Digest columns are pepper-dependent and rewritten by maintenance without a version change. They must be excluded from replay fences and recomputed on restore.
8. **Ingestion coverage (F-25).** The integration fixture must exercise the DI-resolved `inboundEmailContactLookup` used by `communication_channels` ingestion, not only the event subscriber.

## 📝 Overview

`lib/findPeopleByAddresses.ts` exposes `findPeopleByAddresses` (channel email linking) and `createInboundEmailContactLookup` (the `inboundEmailContactLookup` DI service used by `communication_channels` inbound ingestion). `api/people/check-phone/route.ts` warns about duplicate phones. All three match only `primary_email`/`primary_phone` through `primary_email_hash` and `primary_phone_digits_hash`.

## 📝 Problem Statement

A person reachable at a work and a private address gets inbound mail linked only when it arrives at the primary address. Mail to the secondary address creates an unlinked conversation or a duplicate person, which is the fragmented history issue #7700 set out to fix.

## 📝 Proposed Solution (carried over, to be revised)

**Digests.** `requireKeyedHash` is code-only, hashes the raw value without context and writes nothing when tenant encryption is off. `primaryPhoneDigitsHash` is maintained independently of encryption by `CustomerEntity` hooks via `personPhoneLookup.ts` (`v2:`-only, org-bound context). `lookupHashCandidates` (`shared/lib/encryption/aes.ts`) returns the current keyed digest, the optional `LOOKUP_HASH_OLD_PEPPER` digest and the legacy digest; both keyed forms share the `v2:` prefix.

Proposal: a contact-point helper computes `hashForLookup(normalized, 'customers:customer_contact_point:<kind>:<organizationId>')` and persists it only when it starts with `v2:`, with encryption on or off. Each row also stores `value_hash_key`, a non-secret fingerprint of the pepper that produced the digest: the keyed digest of a fixed constant under that pepper. Reads filter `lookupHashCandidates` to `v2:`.

**Match mode** per scope:
- `plaintext` — only when the tenant encryption service positively reports `normalized_value` as not encrypted; a policy-check error disables matching for the call;
- `digest` — encrypted and a keyed pepper is configured;
- `none` — otherwise.

Every candidate is verified by decrypting the row; an unreadable candidate makes that address indeterminate.

**Coverage gate** (automatic linking, digest mode), once per lookup call:
1. No live valid email point in the scope has a `value_hash_key` that is null or differs from the fingerprints of the current and old peppers.
2. When the scope encrypts `primary_email`, no live person has a non-null `primary_email` and a null `primary_email_hash`.

When the gate fails, secondary linking is declined and `customers.contact_point_digest_coverage_incomplete` is reported, throttled per scope per process.

**Consumers.**
- `findPeopleByAddresses`: the primary match wins; remaining addresses are resolved in one batched query, and exactly one distinct verified person per address links.
- `createInboundEmailContactLookup`: unclaimed addresses resolved at each message's link decision.
- `check-phone`: after the primary algorithm finds nothing, valid phone points are looked up by digest or plaintext; the gate does not apply to a warning.
- `customersPrivacyHandler.findSubjects` (GDPR subject export, `lib/privacy.ts`): an `email` or `phone` identifier also resolves a person through that person's contact points. Until this ships, the subject lookup matches the primary fields only, while the export of a found person already includes every contact point.

**Maintenance.** `mercato customers contact-point-digests:backfill --tenant <uuid> --org <uuid> [--dry-run]` recomputes `value_hash` and `value_hash_key` in keyset batches, beside `lookup-hashes:backfill` and `phone-digests:backfill`.

## 📝 Architecture

`lib/contactPoints/digests.ts`, `lib/contactPoints/match.ts`, `lib/contactPoints/backfillDigests.ts`, `cli.ts`, `lib/findPeopleByAddresses.ts`, `api/people/check-phone/route.ts`, and `packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts`.

## 📝 Data Models

Add to `customer_contact_points`: `value_hash` and `value_hash_key` (nullable, hidden, never returned). Indexes, partial on `deleted_at is null`:
- `customer_contact_points_lookup_idx` on `(tenant_id, organization_id, kind, value_hash)` where `value_hash is not null`;
- `customer_contact_points_hash_key_idx` on `(tenant_id, organization_id, kind, value_hash_key)` where `normalization_state = 'valid'`.

Plus `customer_entities_unhashed_email_idx` (Open Question 6). Add both digest columns to Data Exit `DENIED_COLUMNS`.

## 📝 API Contracts

No new routes. `check-phone` keeps its metadata, filter and response shape. The CLI command above is the only new surface.

## 📝 Risks & Impact Review

| Risk / severity | Area | Mitigation | Residual |
|---|---|---|---|
| Wrong person linked through a shared, partially hashed or stale-hashed secondary address / high | Security | Primary wins; ambiguous or unreadable matches not linked; fingerprints; coverage gate | Open Questions 1–3 |
| Unbounded plaintext matching / medium | Performance | Open Question 5 | — |

## Final Compliance Report

Not yet assessed; this draft is not ready for review.

## Changelog

- 2026-12-08: Created from the matching design removed from contact points (council round 4), with that round's matching findings as open questions.
- 2026-12-09: Added the GDPR subject lookup (`customersPrivacyHandler.findSubjects`, from #11885) as a consumer.
