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

Run ID: f2d470cc-e574-477a-a3a6-31b7dd3e4f21

## Progress

PR: #11570

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Overlay and spec

- [x] 1.1 Update the optional Traefik overlay and document the transport contract — 9b5daac46059879b80106b9f23f6ff21e4a8e3a8

### Phase 2: Evidence

- [x] 2.1 Add regression coverage and verify the overlay at runtime — 2adae8dcf3d377aca63f0f8f83ea40d3543c06f2
- [ ] 2.2 Record validation and review evidence
