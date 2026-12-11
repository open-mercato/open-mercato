# Enterprise Package Guidelines

Use this package for commercial Open Mercato features.

## Always

- Place enterprise-only modules in `packages/enterprise/src/modules/<module>/`.
- Name every separate commercial Enterprise workspace package `packages/enterprise-*` (`@open-mercato/enterprise-*`) — for example `packages/enterprise-ocr-provider-*`, `packages/enterprise-queue-*`, and `packages/enterprise-backup-storage-*`.
- Give every `packages/enterprise-*` package `"private": true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `edition: "enterprise"` in its `openMercato` manifest, a package `LICENSE.md` linking to `../enterprise/README.md` and `../enterprise/TERMS.md`, and a runtime activation gate requiring `OM_ENABLE_ENTERPRISE_MODULES=true` (fail closed with no fallback to OSS defaults).
- Keep only stock/default providers (such as `@open-mercato/ocr-provider-openai`) in MIT OSS; all additional commercial first-party providers belong under `packages/enterprise-*`.
- Link every new `packages/enterprise-*` package from `packages/enterprise/LICENSE.md`, `packages/enterprise/README.md`, and `apps/docs/docs/enterprise/overview.mdx`.
- Keep integrations compatible with existing `@open-mercato/core` conventions.
- Keep any published `@types/*` packages required by exported enterprise sources in `dependencies`, not `devDependencies`, so standalone apps can typecheck installed packages.

## Ask First

- Ask before changing enterprise licensing boundaries, moving OSS code into enterprise-only modules, or exposing enterprise APIs as public contracts.
- Ask before duplicating an open source module as an enterprise overlay.

## Never

- Never duplicate open source modules unless explicitly creating an enterprise overlay.
- Never put commercial-only behavior into an OSS package as part of enterprise work.

## Validation Commands

```bash
yarn workspace @open-mercato/enterprise build
```

## Scope

- Enterprise-only modules live in `packages/enterprise/src/modules/<module>/`.
- Separate commercial Enterprise provider/driver packages live in `packages/enterprise-*` (`@open-mercato/enterprise-*`).
- Enterprise overlays must remain explicit and easy to distinguish from OSS modules.
- **Pre-GA modules (`agent_orchestrator`):** `packages/enterprise/src/modules/agent_orchestrator/` (gated behind `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true`) is currently **Pre-GA / unreleased**. It is exempt from `BACKWARD_COMPATIBILITY.md` deprecation bridges, `upgrade-notes/unreleased/` fragments, and named waivers until GA is explicitly announced (public `packages/enterprise/package.json` exports still follow `BACKWARD_COMPATIBILITY.md`), and uses standard stacked MikroORM migrations (`yarn db:generate` + updating `.snapshot-open-mercato.json`) rather than squash-only / zero-DDL rules.

## Licensing

Enterprise code in `@open-mercato/enterprise` and all `packages/enterprise-*` packages is commercial. For license and partnership details, see [`LICENSE.md`](LICENSE.md), [`README.md`](README.md), and [`TERMS.md`](TERMS.md).
