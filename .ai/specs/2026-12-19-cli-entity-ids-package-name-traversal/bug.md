# Package-supplied entity names escape the generated entities directory

## Reproduction
Test `AC-1: ignores package-supplied entity names that are not snake_case identifiers` in
`packages/cli/src/lib/generators/__tests__/entity-ids.test.ts`, recorded with
`cd packages/cli && npx jest src/lib/generators/__tests__/entity-ids.test.ts -t AC-1`.

In standalone mode, an installed package ships `dist/generated/entities.ids.generated.js` whose `E.<module>`
object has a key `../escaped`, plus a matching fields file at `dist/generated/escaped/index.js`.
Running the entity-ids generator writes `.mercato/generated/escaped/index.ts`, outside
`.mercato/generated/entities/`, and emits `directory:../escaped` into the app's entity id map.
Expected: the name is ignored and nothing is written outside `generated/entities/`.

## Root cause
`packages/cli/src/lib/generators/entity-ids.ts`, `parseGeneratedModuleEntityNames` returns every property name
of the package's `E.<module>` object verbatim. On the standalone package branch of `generateEntityIds`
(`standaloneGeneratedPackageEntities ? ...entityNames : exportNames.map(toSnake)`) those names skip the
`toSnake()` normalization the local branch applies, and `writePerEntityFieldFiles` joins them onto the output
root (`path.join(outRoot, entity)`) before `mkdirSync` + writing `index.ts`. A name containing `..` or `/`
therefore traverses out of the entities directory. The same raw name is also used to locate the package's own
fields file (`path.join(generatedRoot, 'entities', entityName, 'index.ts')`), so reads traverse too.

## Blast radius
Searched `packages/cli/src/lib` for `parseGenerated`, `getPackageRoot(`, and `path.join(outRoot` /
`path.join(<x>, entity`:
- `entity-ids.ts` `loadStandaloneGeneratedPackageEntities` (read of fields file) and `writePerEntityFieldFiles`
  (write): affected, same cause. Fixed here by validating the names at the single parse point.
- `eject.ts:208`, `module-entities.ts:345`, `module-identity.ts:87`, `module-index.ts`, `openapi.ts`: use
  `getPackageRoot` with module ids from the operator's `modules.ts` config or fixed package names, not
  package-supplied data. Not affected.
- Field names parsed from the package fields file only flow into `JSON.stringify` initializers and `toVar()`
  identifiers, never into paths. Not affected.
- `writePerEntityFieldFiles` stale-directory cleanup iterates `readdirSync(outRoot)` entries. Not affected.

Legitimate names are always `toSnake()` output (`[a-z0-9_]`), so rejecting anything else changes no real output.

##### AC-1: Package-supplied entity names that are not snake_case identifiers are ignored
- WHEN an installed package's generated entity id file lists an entity name containing characters outside `[a-z0-9_]` (for example `../escaped`)
- THEN the entity-ids generator writes no file outside `generated/entities/`, omits that name from the generated id map, and still emits the package's valid entities

## Follow-ups
- None
