# Post-quantum TLS in the Traefik overlay

Source doc: `.ai/specs/2026-12-03-post-quantum-traefik-tls.md` (created in Phase 1)

## Goal

Offer hybrid TLS 1.3 key agreement to capable clients on the bundled Open Mercato Traefik edge. Preserve classical TLS for existing clients and the routing of platform and verified customer domains.

## Scope

Ship the enhancement in the opt-in self-hosted Docker Compose overlay, including its legacy root entry point. Document the threat model, certificate and upstream TLS boundaries, rollout, and verification. The AWS listener for Mercato Sandboxes has its own infrastructure repository and rollout. Vault transport, at-rest tenant encryption, and identity-provider signature migrations have separate deployment owners.

## Implementation plan

### Phase 1 — Overlay and spec

- Verify the official multi-architecture Traefik image and the build's TLS capabilities.
- Update the optional overlay and its root copy. Address any configuration compatibility issues demonstrated at the actual Traefik entry point.
- Write the deployment spec and update operator guidance.

### Phase 2 — Evidence

- Add regression coverage for the overlay and verify the hybrid, classical, and customer routing paths with a real Traefik process.
- Run the applicable validation and review the published diff. Record the evidence and any validation limits on the PR.

## Risks

Older Docker Engines must meet the selected Traefik version's Docker API minimum. TLS interoperability is checked with both a hybrid-capable client and classical clients. Custom domain routing, ForwardAuth, and certificate behavior are release checks. The dev overlay uses a separate ACME state file to prevent a staging certificate being retained when switching to production. The Compose overlay protects traffic up to Traefik when the peer negotiates a hybrid group.

## Validation and review evidence

- The focused Compose suite passed all 25 tests. The pinned Traefik executable passed the hybrid, classical and routing probes and obtained a test certificate via TLS-ALPN-01. The independent local review confirmed the final changes. [Verification on PR #11570](https://github.com/open-mercato/open-mercato/pull/11570#issuecomment-7372454912)
- Both package builds, generation and the i18n checks passed locally. The i18n checks ran through the Node loader because this environment rejects the tsx CLI's Unix socket. The wide scripts suite reported three failures from that launcher. The full local app typecheck exited 137 and the workspace unit suite stopped in the docs task. GitHub CI supplies the required checks for the PR.
- The initial hosted `test` check stopped at the repository's draft guard. Marking the PR ready starts the required CI jobs. GitHub branch rules require a separate qualifying approval before merge.

Run ID: f2d470cc-e574-477a-a3a6-31b7dd3e4f21

## Hosted CI repair

Eight enterprise integration tests stopped at the tenant catalog guard because the checked-in inventory predated the MFA verification state migration. The existing security module declaration classifies the table as identity storage. The inventory generator produced that entry and the existing authentication initialization table. The set of tables with enforced policies stayed the same. [Failing integration job](https://github.com/open-mercato/open-mercato/actions/runs/47068629824/job/144125251604)

The catalog guard reproduced the same error with the parent inventory and passed with the regenerated one. The enterprise build and all 50 RLS catalog tests passed locally.

## Progress

PR: #11570

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Overlay and spec

- [x] 1.1 Update the optional Traefik overlay and document the transport contract — 9b5daac46059879b80106b9f23f6ff21e4a8e3a8

### Phase 2: Evidence

- [x] 2.1 Add regression coverage and verify the overlay at runtime — 2adae8dcf3d377aca63f0f8f83ea40d3543c06f2
- [x] 2.2 Record validation and review evidence — 2adae8dcf3d377aca63f0f8f83ea40d3543c06f2

### Phase 3: Repair hosted CI

- [x] 3.1 Regenerate the RLS inventory and verify the original catalog error — 3f8af036be42a0d4a74c1f8bab1c008720916680
