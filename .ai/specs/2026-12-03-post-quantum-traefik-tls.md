# Hybrid post-quantum TLS for the bundled Traefik edge

Extends: [Portal custom-domain routing](implemented/2026-04-08-portal-custom-domain-routing.md)

## TL;DR

Upgrade the optional Docker Compose Traefik overlay to a digest-pinned Traefik 3.8.0. Compatible clients negotiate `X25519MLKEM768` over TLS 1.3. Classical TLS 1.3 and TLS 1.2 remain available for clients that need them.

## Overview and problem

Open Mercato can send customer exports and business documents over HTTPS. Their confidentiality can matter long after a network session ends. A party recording a classical TLS handshake and encrypted traffic may be able to decrypt that session in the future if the key agreement is broken. Hybrid key agreement combines classical X25519 and ML-KEM-768. The pinned Traefik build uses Go's default TLS groups, which support the hybrid as well as interoperable classical groups. [IETF RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html) · [Go TLS group defaults](https://pkg.go.dev/crypto/tls#Config)

## Proposed solution and architecture

- The opt-in Compose overlay terminates TLS for the platform hostname and custom hostnames on Traefik. Both routers use the runtime's default TLS groups. Traefik authenticates itself with the deployed certificate, and the hybrid group protects session key agreement on the connection that ends at this proxy.
- Use Traefik's native install configuration environment so Compose supplies the selected ACME directory, email, log level and Docker network. The development overlay selects the ACME staging directory, and the production overlay defaults to the production directory.
- Match custom hostnames with Traefik v3's regular-expression syntax. Keep the platform router's higher priority and the customer router's ForwardAuth check. Certificate selection occurs before ForwardAuth. Use an existing valid certificate or explicitly declare ACME names for custom hosts.
- Operators behind another TLS-terminating proxy configure the hybrid group at that endpoint and verify each relevant hop. For AWS ALB, validate `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` on stage and inspect `tls_keyexchange` in the listener connection logs. For remote Vault, validate the transport from the application where data encryption keys cross the network. [Traefik ACME domain discovery](https://doc.traefik.io/traefik/reference/install-configuration/tls/certificate-resolvers/acme/#domain-definition) · [AWS ALB TLS policies](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)

## Data models and API contracts

This feature operates at the deployment transport layer. The existing app, domain-check endpoint, tenant encryption and ACME state volume remain the app and certificate contracts for this deployment. The transport claim is confined to the connection whose handshake negotiated a hybrid group. The browser certificate signature and proxy-to-app network have their own security properties.

## Acceptance and integration coverage

| Scenario | Expected result |
| --- | --- |
| A TLS 1.3 client offers `X25519MLKEM768` to the platform or a verified customer hostname with a trusted certificate | The handshake negotiates the hybrid group and the HTTPS route responds. |
| A client offers only classical X25519 on TLS 1.3 or uses TLS 1.2 | HTTPS still connects and the route responds. |
| A request reaches the platform, a verified customer hostname or an unknown customer hostname | The platform reaches the app directly, the verified hostname passes ForwardAuth and the unknown hostname is rejected. |
| An operator renders the canonical or legacy overlay with the production or development base | Both entry points use the same image, keep app and collaboration ports private and select the intended ACME directory. The explicit operator override takes precedence. |

## Rollout, risks and compliance

| Risk | Mitigation |
| --- | --- |
| The Docker provider cannot connect to an older daemon | Check for Docker API 1.40 or newer before upgrading. Keep the last working Compose bundle available. [Traefik v3 migration guide](https://doc.traefik.io/traefik/master/migrate/v3/) |
| A legacy client or middlebox fails the handshake | Exercise representative classical clients, compare handshake failures in stage and retain the prior deployment configuration for rollback. |
| Operators assume coverage extends through a CDN or to private backend traffic | Record the terminating endpoint and the group actually negotiated at each tested hop. Document the separately managed certificate and internal transport. |
| A hostname has a valid route but lacks a trusted certificate | Test platform ACME issuance through the staging directory and provision the intended customer hostnames explicitly. Preserve the existing ACME volume during recreation or rollback. |

Compliance evidence includes the Compose regression suite and local TLS probes against the released Traefik binary. Live ACME issuance and the production listener are operator acceptance checks.

## Changelog

- 2026-12-03 — Defined hybrid key agreement for the opt-in self-hosted edge, classical fallback, hostname routing and rollout evidence.
