# Hybrid post-quantum TLS for the bundled Traefik edge

Extends: [Portal custom-domain routing](implemented/2026-04-08-portal-custom-domain-routing.md)

## TL;DR

Upgrade the optional Docker Compose Traefik overlay to a digest-pinned Traefik 3.8.0. Compatible clients negotiate `X25519MLKEM768` over TLS 1.3. Classical TLS 1.3 and TLS 1.2 remain available for clients that need them.

## Overview and problem

Open Mercato can send customer exports and business documents over HTTPS. Their confidentiality can matter long after a network session ends. A party recording a classical TLS handshake and encrypted traffic may be able to decrypt that session in the future if the key agreement is broken. Hybrid key agreement combines classical X25519 and ML-KEM-768. The pinned Traefik build uses Go's default TLS groups, which support the hybrid as well as interoperable classical groups. [IETF RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html) · [Go TLS group defaults](https://pkg.go.dev/crypto/tls#Config)

## Proposed solution and architecture

- The opt-in Compose overlay terminates TLS for the platform hostname and custom hostnames on Traefik. Both routers use the runtime's default TLS groups. Traefik authenticates itself with the deployed certificate, and the hybrid group protects session key agreement on the connection that ends at this proxy.
- Update `starters/docker/compose.fullapp.traefik.yml`, its dev override and their legacy root copies. The image is pinned to the Docker Official Image multi-architecture digest `sha256:00c9734983e74ae35a1fc18eaee9e9da13f3dde95c4e45b3b8c3b60e0dbd2d17`, built with Go 1.27.4.
- Pass the install configuration through Traefik's native environment. The mounted static file treated Compose-style placeholders for email, log level, Docker network and `TRAEFIK_CA_SERVER` as literal values. The dev overlay selects the ACME staging directory and a separate `acme-staging.json` file. Production keeps `acme.json` in the same named volume.
- Match custom hostnames with Traefik v3's regular-expression syntax. Keep the platform router's higher priority and the customer router's ForwardAuth check. Certificate selection occurs before ForwardAuth. Use an existing valid certificate or explicitly declare ACME names for custom hosts.
- Operators behind another TLS-terminating proxy configure the hybrid group at that endpoint and verify each relevant hop. For AWS ALB, validate `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` on stage and inspect `tls_keyexchange` in the listener connection logs. For remote Vault, validate the transport from the application where data encryption keys cross the network. [Traefik ACME domain discovery](https://doc.traefik.io/traefik/reference/install-configuration/tls/certificate-resolvers/acme/#domain-definition) · [AWS ALB TLS policies](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)

## Data models and API contracts

This feature operates at the deployment transport layer. The existing app, domain-check endpoint, tenant encryption and ACME state volume remain the app and certificate contracts for this deployment. The transport claim is confined to the connection whose handshake negotiated a hybrid group. The browser certificate signature and proxy-to-app network have their own security properties.

## Acceptance and integration coverage

| Scenario | Expected result |
| --- | --- |
| A TLS 1.3 client offers `X25519MLKEM768` to the platform or a verified customer hostname with a trusted certificate | The handshake negotiates the hybrid group and the HTTPS route responds. |
| A client offers only classical X25519 on TLS 1.3 or uses TLS 1.2 | HTTPS still connects and the route responds. |
| A request reaches the platform, a verified customer hostname or an unknown customer hostname, with a trusted test certificate for each | The platform reaches the app directly, the verified hostname passes ForwardAuth and ForwardAuth returns 404 for the unknown hostname. |
| An operator renders the canonical or legacy overlay with the production or development base | Both entry points use the same image and retain private app and collaboration ports. Each overlay selects the expected ACME directory and state file. An explicit `TRAEFIK_CA_SERVER` override takes precedence over the directory default. |

## Rollout, risks and compliance

| Risk | Mitigation |
| --- | --- |
| The Docker provider cannot connect to an older daemon | Check for Docker API 1.40 or newer before upgrading. Keep the last working Compose bundle available. [Traefik v3 migration guide](https://doc.traefik.io/traefik/master/migrate/v3/) |
| A legacy client or middlebox fails the handshake | Exercise representative classical clients, compare handshake failures in stage and retain the prior deployment configuration for rollback. |
| Operators assume coverage extends through a CDN or to private backend traffic | Record the terminating endpoint and the group actually negotiated at each tested hop. Document the separately managed certificate and internal transport. |
| A hostname has a valid route but lacks a trusted certificate, or a CA switch loads a staging certificate | Test platform ACME issuance through staging and provision the intended customer hostnames explicitly. Keep staging and production state files separate and preserve the existing ACME volume during recreation or rollback. |

The opt-in `scripts/__tests__/fullapp-traefik-tls.test.mjs` regression loads the rendered Compose router labels into the pinned Traefik binary and checks the first three acceptance scenarios, HTTP redirects, and HSTS with loopback fixtures. `scripts/__tests__/fullapp-compose-traefik-ports.test.mjs` covers the Compose modes, ACME directory selection, and separate production and staging state paths.

Local probes loaded the rendered production Compose configuration into the exact executable from the pinned image with a loopback Docker API fixture. Hybrid and classical TLS, the platform and customer routes, and local Pebble TLS-ALPN-01 issuance for the platform passed. ACME issuance from the live CA and traffic through the deployed Traefik listener remain operator acceptance checks.

## Changelog

- 2026-12-03 — Defined hybrid key agreement for the opt-in self-hosted edge, classical fallback, hostname routing and rollout evidence.
