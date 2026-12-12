# Guided Tours Package — Agent Guidelines

`@open-mercato/guided-tours` hosts the `guided_tours` module: standalone in-app tours and the embedded tutorial host protocol, both driven by stable UI anchors. Design source of truth: `.ai/specs/2026-12-10-guided-tours-module.md`.

## Always

1. **MUST declare anchors in the owning module** — each module lists its anchors in `<module>/tour-anchors.ts` via `defineTourAnchors()` and marks elements with `tourAnchorProps()` (both from `@open-mercato/shared/lib/guided-tours`). Do not declare other modules' anchors here.
2. **MUST declare tours in `<module>/guided-tours.ts`** via `defineGuidedTours()` and reference only declared anchor ids.
3. **MUST treat anchor ids and the embedded `postMessage` protocol as contract surfaces** — additive-only; see `BACKWARD_COMPATIBILITY.md`.
4. **MUST keep i18n keys in sync** across every locale in `src/modules/guided_tours/i18n/`.

## Validation Commands

```bash
yarn workspace @open-mercato/guided-tours build
yarn workspace @open-mercato/guided-tours typecheck
yarn workspace @open-mercato/guided-tours test
```
