# CrudForm nested field errors

**Issue:** [#13340](https://github.com/open-mercato/open-mercato/issues/13340)
**Scope:** OSS, `@open-mercato/ui`
**Extends:** [CrudForm custom-field error ownership](2026-08-06-crudform-custom-field-error-ownership.md)
**Status:** Draft. The open questions carry a recommended default; Q1 to Q4 need a maintainer decision before implementation.

## TLDR

- A `type: 'custom'` field whose value is an array or an object receives the validation errors of its descendants in a new optional render prop, `nestedErrors`, keyed by the path relative to the field: `{ '1.name': 'Item name is required' }`.
- A custom field that shows those messages next to its own rows declares `rendersNestedErrors: true`. `CrudForm` then stops repeating a row's message at field level.
- Server `details` keep their full path. The full paths travel in a new helper output, `fieldIssuesByPath`; the existing `fieldErrors` output does not change.
- Declared dot-path fields such as `metadata.category` are marked when the server rejects them through `details`.
- Everything is optional and additive. Six visible behaviors change for forms that already receive nested errors; they are listed in [Migration & Backward Compatibility](#migration--backward-compatibility).

**Out of scope:** a built-in array field type, passing errors to injected custom components, moving focus to the first invalid row.

## Overview

`CrudForm` has no built-in array field, so a list of rows edited inline is a custom field that holds an array. Zod reports a failing element with a full path (`['items', 1, 'name']`), but the custom component cannot see it. This spec carries that path from the validator to the component that draws the row. The audience is module authors who write inline list or object editors, and the users of those editors.

> **Market reference:** React Hook Form and Formik both let a nested input address its error by path (`errors.items?.[1]?.name`, `getIn(errors, 'items[1].name')`), and React Hook Form's `useFieldArray` separates an error on the array itself from the errors of its elements. This spec adopts both ideas: path addressing, and an own error that is distinct from descendant errors. It rejects their nested error objects, because every `CrudForm` surface already uses a flat map with dotted keys.

## Problem Statement

Observed on `main` at `0789c404de` with a local Jest characterization test. The field is `items`, a custom field with three rows; rows 1 and 2 are invalid.

| # | Input | What the form does today |
| --- | --- | --- |
| P1 | Client schema rejects `items.1.name` and `items.2.name` | The component gets `error: undefined`, nothing is shown under the field, and the banner shows the first message without saying which row it is about. |
| P2 | Server `details` for `['items', 1, 'name']` and `['items', 2, 'name']` | `fieldErrors` is `{ items: <row 2 message> }`. The row 1 message is lost. |
| P3 | Server `details` for `['items']`, then for `['items', 1, 'name']` | The row message replaces the message about the list itself. |
| P4 | Server `details` for `['metadata', 'category']`, declared field `metadata.category` | The key is `metadata`, so the field is not marked. The banner shows the message. |
| P5 | Client schema rejects `items.1.name`, and the field sits in a collapsed group | The group stays closed and shows no error count. The same rejection from the server opens it. |

The causes:

- Fields read their error by exact id: `errors[f.id]` at `CrudForm.tsx:4385` and `:5058`. Client issues are stored under the full dotted path (`serializeIssuePath`, `:677`), which matches no field.
- `mapIssueArray` (`utils/serverErrors.ts:53`) keeps the first non-empty string segment of a path and drops the rest. Later issues overwrite earlier ones.
- Group auto-expand (`:2810`) and the group error counts (`:4764`, `:4815`) also compare exact ids.

Custom **group** components are better off. They receive the whole `errors` map, and the product create page and the checkout editors already read keys such as `variants.1.sku` and `customerFieldsSchema.0.key` from it. That works for client errors only, because the server path collapses before it reaches the map.

## Proposed Solution

1. Compute, for every declared field, the errors of its descendants, keyed relative to the field id.
2. Pass them to custom components as `nestedErrors`.
3. Add `rendersNestedErrors` so that a component can take over their presentation.
4. Preserve full server paths in a separate helper output, and merge them into the form's `errors` map inside `CrudForm`.
5. Use the same ownership rule for group auto-expand, group error counts and the banner.
6. When nothing else marks the field, show a short count under it.

Expected results for the cases in the problem statement:

| # | Without a flag | With `rendersNestedErrors` |
| --- | --- | --- |
| P1 | Both messages in `nestedErrors`; hint under the field; the banner is unchanged. | The same, without the hint. |
| P2 | Both messages in `nestedErrors`; `error` is the row 2 message; the banner shows the summary, as today. | Both messages in `nestedErrors`; `error` is undefined; the banner shows the summary. |
| P3 | `error` is the message about the list; the row message is in `nestedErrors` and in the banner. | The same, but the banner shows the summary. |
| P4 | `metadata.category` shows its message; the banner shows the summary. | Not applicable, built-in field. |
| P5 | The group opens and counts one field. | The same. |

### Design decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | The prop is `nestedErrors`, not `fieldErrors`. | `fieldErrors` already names a map keyed by form field id in `createCrudFormError`, in widget results and in the server helpers. The same name for a map keyed relative to one field invites passing one as the other. |
| D2 | Keys are dotted strings: `1.name`, `1`, `address.city`. | Client errors, group components and declared dot-path ids already use this format. Array indexes appear as decimal segments. |
| D3 | A key belongs to the longest declared field id that equals it or is a dotted prefix of it. | With both `metadata` and `metadata.category` declared, an error on `metadata.category` belongs to that field and does not appear in the `nestedErrors` of `metadata`. |
| D4 | The own error and the nested errors stay separate. An error whose path is exactly the field id goes to `error`. | A list needs both "Add at least four items" and "Row 2 has no name". |
| D5 | Without `rendersNestedErrors`, `error` still carries the collapsed server message (the **stand-in**). | Existing components show that message today and would lose it otherwise. |
| D6 | `normalizeCrudServerError().fieldErrors` keeps its current keys and values. | See [Alternatives considered](#alternatives-considered). |
| D7 | When several issues share one path, the last message wins. | This is the current rule for client and server errors. A change would touch every field of every form (Q6). |
| D8 | Any change to the field's value clears all of its nested errors, whichever code path made the change. | `setValue` already does this. It is the only rule that cannot leave a message on the wrong row after an insert, a removal or a reorder (Q5). |
| D9 | Focus still moves to the error banner after a rejected submit. | This is the existing behavior, covered by `CrudForm.focusFirstInvalid.test.tsx`. |

### Alternatives considered

| Alternative | Why rejected |
| --- | --- |
| Add the full path as an extra key to `fieldErrors` in `mapIssueArray` (the suggestion in the issue) | The helper has many callers outside `CrudForm`. `normalizeCrudServerError` uses the single field message as the top-level `message` only when there is exactly one key, so one nested issue would leave `message` undefined (reproduced). `SalesDocumentForm` branches on keys with the prefix `shippingAddressCustomValues.`, and `toEqual` assertions in downstream apps would fail. In `CrudForm` the extra key has no control of its own, so the banner would switch from the generic summary to a row message (reproduced). |
| A nested error object that mirrors the value | It needs a second representation next to the flat `errors` map, plus rules for a node that has both an own error and children. |
| Path arrays as keys, for example `[{ path: ['items', 1, 'name'], message }]` | This is lossless for record keys that contain a dot, but every existing consumer uses dotted strings. It can be added later as a separate optional prop. |
| Reuse `rendersOwnError` for nested errors | Existing fields, including the sales `lines` field, set it and rely on receiving the collapsed server message in `error`. |
| Set `error` to the first nested message | The component could not tell an error on the list from an error on a row, and the row would still be unknown. |

## User Stories

- **A form user** submits a list with two invalid rows and sees a message next to each of them.
- **A module author** reads `nestedErrors['1.name']` in a custom list editor and does not have to run the element schema a second time.
- **An API author** returns Zod `details` as today, and each message reaches the row or the dot-path field it describes.

## Architecture

```text
client Zod issues ── full dotted path ──────────────┐
                                                    ├─> errors (flat map) ─> transformValidation ─> translate
server details ──┬─ fieldErrors (collapsed) ────────┤
                 └─ fieldIssuesByPath (full path) ──┘
                                                          │
                     groupNestedErrors(errors, fieldIds)  │
                                                          v
              error (own or collapsed) + nestedErrors (relative keys) ─> FieldControl ─> custom component
```

### Path helpers

New file `packages/ui/src/backend/utils/fieldErrorPaths.ts`, pure functions with no React import:

```ts
export type NestedFieldErrors = Readonly<Record<string, string>>

/** Longest declared field id that equals `key` or is a dotted prefix of it. */
export function resolveErrorOwner(key: string, hasField: (id: string) => boolean): string | null

/** Field id -> errors of its descendants, keyed relative to the field id. */
export function groupNestedErrors(
  errors: Record<string, string>,
  hasField: (id: string) => boolean,
): ReadonlyMap<string, NestedFieldErrors>

export function sameNestedErrors(a?: NestedFieldErrors, b?: NestedFieldErrors): boolean
```

- `groupNestedErrors` returns one shared empty map when no field has nested errors.
- `serializeIssuePath` moves from `CrudForm.tsx` to `serverErrors.ts`, so client and server paths are written by one function.

### Server errors

`mapIssueArray` also records every issue under its full path, with the same `{ code, message, params }` shape as `fieldIssues`:

- The new output `fieldIssuesByPath` is present only when at least one issue path has more than one segment. Results for flat errors stay deep-equal to today's.
- It then includes the single-segment issues too. Without them an own message that was overwritten by a row message (P3) could not be recovered.
- A path that starts with an index, such as `[0, 'name']`, is not recorded. Today it collapses to `name`, and that stays.

A second output, `collapsedFieldPaths`, is present together with `fieldIssuesByPath`. It lists, for each collapsed key, the full paths behind it: `{ items: ['items.1.name', 'items.2.name'] }`.

- It is computed in `normalizeCrudServerError` after all payloads are merged. The collapsed key comes from the path array while the issues are read, because it cannot be recovered from the joined string when the first segment contains a dot.
- A key that also has an issue of its own is left out. An entry therefore always means "this message only stands in for the paths below", never "this is an error on the field itself".

`mapCrudServerErrorToFormErrors` maps the full paths to form keys. It tries `mapServerFieldNameToFormId` on the whole path, then on shorter prefixes, and keeps the unmatched remainder: `cf:tags.1` becomes `cf_tags.1`, and `customFields.priority` becomes `cf_priority` when a section descriptor declares that payload path. Both sides of `collapsedFieldPaths` are mapped the same way.

### Merge in `CrudForm`

In the server rejection branch of the submit handler:

1. The map to store is `{ ...fieldErrors, ...messages of fieldIssuesByPath }`. An own message therefore replaces a collapsed row message under the same key.
2. The merged map passes through `transformValidation`, translation and `filterCurrentFieldErrors`, as today. The issues used for translation are merged the same way, so Zod default messages on rows are localized.
3. The stand-ins are stored next to `errors`. A stand-in is kept only if the widgets left its message unchanged and at least one of its paths is still in the final map. Otherwise the message is treated as the field's own.

Every code path that replaces the whole `errors` map (submit start, form reset, client validation, widget rejections on save and on delete, section projection) also replaces the stand-ins, with none by default. Both are written by one helper, so a stand-in cannot outlive the rejection that produced it. Validation of a single field on blur drops the stand-in of that field.

Client issues need no change: they are already stored under full paths. Errors that a server or widget sends as dotted `fieldErrors` keys (`{ 'items.1.name': '…' }`) also reach `nestedErrors`, because the grouping runs on the final map.

### Clearing

`setValue` removes the errors of a field and everything below it. Other code paths write form values without it: `onDataChange` of injected widgets, `onFieldChange` side effects and fieldset bindings. A widget that removes a row would leave the messages on the wrong rows.

`CrudForm` therefore remembers the field values that were current when `errors` last changed. When a later render has a different value for a field with nested errors, a layout effect removes the nested errors and the stand-in of that field before the browser paints. Own errors and fields without nested errors keep today's behavior.

### What the field receives

| Declaration | `error` | `nestedErrors` | Text under the field |
| --- | --- | --- | --- |
| Neither flag | Own message, else the stand-in | Yes | `error`, else the count hint |
| `rendersOwnError` | Own message, else the stand-in | Yes | None |
| `rendersNestedErrors` | Own message only | Yes | Own message only |
| Both flags | Own message only | Yes | None |

A field gets a stand-in only if it owns at least one of the paths behind it. When both `metadata` and `metadata.category` are declared and only the category is rejected, the message appears under the category and `metadata` gets no `error`.

Built-in fields have no `nestedErrors` consumer. They keep `error` and get the count hint under the same rule, for example a `tags` field whose third tag is too long.

### Banner

The client path does not change: the banner shows the first message.

After a server rejection the banner shows the generic summary when no entry is left unmarked, and otherwise names the first unmarked message. An entry is marked when its field is visible and one of these holds:

- the key is the id of the field, and the field shows that message (`items`, `metadata.category`);
- the key is nested in a custom field with `rendersNestedErrors`;
- the key is nested in a field that shows the stand-in for it.

The third case keeps today's result for lists without the flag: the field shows one row message, the banner shows the summary, and the messages of the other rows stay unnamed. The full set is available to the component in `nestedErrors`.

A stand-in that no field shows (`metadata` with only `metadata.category` declared) is marked when all the paths behind it are. The count hint does not mark an entry, because it does not contain the message: the banner keeps naming it, as today. A field that was visible at submit and is hidden afterwards drops out of the banner, as today; the rule now also applies to keys nested in it.

### Groups

- Auto-expand opens a collapsed group when one of its fields has an `error` or nested errors after the rules above.
- The error count in the header counts fields, not messages. A list with three invalid rows counts once.
- `CrudFormGroupComponentProps.errors` stays the flat map. After a server rejection it also contains the full paths, so group components that already read `variants.1.sku` work for server errors too.

### Other hosts and injected fields

- `EmbeddedCrudField` and `DealCustomFieldControl` render fields from custom-field definitions, whose values are scalars or flat lists. They pass no `nestedErrors`. The prop is optional, so their components see `undefined`.
- UMES-injected fields are wrapped in a generated custom field that does not pass `error` to the injected component today. They get the count hint from the wrapper. Passing `error` and `nestedErrors` on to the injected component is a separate change to its props contract.
- The `FieldRegistry` metadata does not gain a counterpart to `rendersNestedErrors`: no input registered in this repository edits a list of objects.

### Memoization and performance

- `nestedErrors` joins `error` in the `FieldControl` comparison through `sameNestedErrors`, a shallow comparison. A new but equal object does not re-render a field. `rendersNestedErrors` joins the custom-field branch next to `rendersOwnError`.
- Fields without nested errors receive `undefined` before and after, so the comparison costs one identity check.
- Grouping is memoized on `errors` and the declared fields. It does one set lookup per path segment: 500 invalid rows with four errors each mean 2,000 keys and about 6,000 lookups, once per change of `errors`.
- Custom fields already re-render whenever any form value changes, because they receive `values`. This spec does not change that.

### Frontend Architecture Contract

The client boundary stays at `CrudForm.tsx`. There is no new client file (`fieldErrorPaths.ts` is a pure module), provider, route, dependency or bootstrap registration. Generated page roots are not touched.

## Data Models

Not applicable. No entity, column, stored value or tenant scope changes.

## API Contracts

No HTTP route changes. Servers keep returning Zod issues in `details`.

TypeScript additions, all optional:

```ts
export type CrudCustomFieldRenderProps = {
  // existing members unchanged
  error?: string
  /**
   * Errors of the values inside this field, keyed by the path relative to the
   * field id: `items.1.name` arrives as `1.name`. Undefined when there are none.
   */
  nestedErrors?: Readonly<Record<string, string>>
}

export type CrudCustomField = CrudFieldBase & {
  type: 'custom'
  component: (props: CrudCustomFieldRenderProps) => React.ReactNode
  rendersOwnError?: boolean
  /**
   * The component shows every entry of `nestedErrors` next to the value it
   * describes. `error` then carries only errors on the field itself.
   */
  rendersNestedErrors?: boolean
}

export type NormalizedCrudServerError = {
  // existing members unchanged
  fieldIssuesByPath?: CrudServerFieldIssues
  collapsedFieldPaths?: Record<string, string[]>
}

// mapCrudServerErrorToFormErrors: two optional members added to the result
//   fieldIssuesByPath?: CrudServerFieldIssues
//   collapsedFieldPaths?: Record<string, string[]>
```

### Key format

- Segments are joined with `.`; numbers become decimal strings; segments are trimmed and empty ones are dropped, as `serializeIssuePath` does today.
- An error on an element itself has the index as its whole key: `['items', 1]` becomes `1`.
- A record key that contains a dot is ambiguous: `['prices', 'a.b', 'amount']` becomes `a.b.amount`. The client path already behaves this way. Editors of such records should look up `` `${recordKey}.amount` `` and not split the key.

### Example

```tsx
{
  id: 'items',
  label: t('my_module.items'),
  type: 'custom',
  rendersNestedErrors: true,
  component: ({ value, setValue, nestedErrors, disabled }) => {
    const rows = Array.isArray(value) ? (value as Item[]) : []
    return rows.map((row, index) => (
      <FormField
        key={row.id}
        label={t('my_module.itemName')}
        error={nestedErrors?.[`${index}.name`] ?? nestedErrors?.[index]}
      >
        <Input
          value={row.name}
          disabled={disabled}
          onChange={(event) => setValue(rows.map((entry, position) => (
            position === index ? { ...entry, name: event.target.value } : entry
          )))}
        />
      </FormField>
    ))
  },
}
```

## Internationalization

One new key, in `en`, `pl`, `de`, `es` and `ko`, in both `apps/mercato/src/i18n` and `packages/create-app/template/src/i18n`:

- `ui.forms.errors.nestedCount`: `Errors in this field: {{count}}`

The wording puts the number after a colon, so no locale needs plural forms. It says "errors" and not "items", because the value may be an object. Nested messages use the existing translation path.

## UI/UX

- The hint uses the existing wrapper error node with `text-xs text-status-error-text`. There is no new component and no new token.
- The hint appears only when the field has nested errors, no field-level message is shown, and neither ownership flag is set.
- Nested errors disappear when the value changes (D8). A custom field has no validation on blur, so the remaining invalid rows are marked again at the next submit. This is the current behavior of `errors`.

### Accessibility

- The hint is the wrapper's own message, so it uses the existing polite live region and is linked to the field group through `aria-describedby`.
- A component with `rendersNestedErrors` must set `aria-invalid` on the failing control and link its message with `aria-describedby`. `FormField` does both.
- Row messages must not be assertive live regions. After a rejected submit focus moves to the banner, and several alerts at once would talk over it.

## Edge Cases

| Case | Result |
| --- | --- |
| Row removed or reordered after a rejection | All nested errors of the field are cleared by the same `setValue`. |
| Row removed by an injected widget through `onDataChange` | The layout effect clears the nested errors of that field. Other fields keep theirs. |
| Row edited while the submit is in flight | `filterCurrentFieldErrors` already drops errors under a changed field id, nested keys included. |
| Nested error on a field that was already hidden at submit | The banner names it. |
| Field hidden after the rejection | Its nested errors drop out of the banner, as its own error does today. |
| Nested error with no declared owner | It stays in `errors` for group components, and the banner names it. |
| `transformValidation` widget rewrites or removes a key | The grouping runs after the widget, so the component receives the rewritten map. A rewritten collapsed message counts as the field's own. |
| The response has both `fieldErrors.items` and `details` for `items.1.name` | `details` overwrites `fieldErrors.items` in the helper today, and that stays. To send both messages, report the list error in `details` with the path `['items']`. |
| `errors` is an array of issues in the response body | The same `mapIssueArray` handles it. The numeric keys that `coerceFieldErrors` adds for such arrays today are left as they are. |

## Future work this design allows

A built-in array field would use the same map. It takes the `nestedErrors` of its own id, and `groupNestedErrors` applied to that map with the row indexes as field ids gives each row its slice. No key format or prop would have to change. That field needs its own spec.

## Migration & Backward Compatibility

All type changes are new optional members on STABLE types (`BACKWARD_COMPATIBILITY.md` §2). No member is removed, renamed or narrowed, and no import path changes. `fieldErrors`, `fieldIssues` and `message` from both server helpers keep their keys and values.

Visible behavior changes, all limited to forms that receive nested errors:

| # | Change | Who notices |
| --- | --- | --- |
| B1 | A declared dot-path field is marked by server `details`, and the banner shows the summary instead of the message. If its parent is declared too, the message moves from the parent to the field. | Forms with fields such as `metadata.category`. |
| B2 | When server `details` reject both a field and something inside it, the field shows its own message and the banner names the nested one, or shows the summary if the field sets `rendersNestedErrors`. Today the later message wins. | Custom and built-in fields with nested `details`. |
| B3 | After a server rejection, `errors` in group components and the input of `transformValidation` widgets contain full paths in addition to the collapsed keys. | Code that iterates over the map or counts its keys. Lookups by key are unaffected. |
| B4 | Collapsed groups open and count fields for nested client errors. | Forms with `collapsibleGroups`. |
| B5 | The count hint appears under a field that has nested errors and no other message. | Custom fields that validate their rows themselves and also have an element schema. They can set `rendersNestedErrors`. |
| B6 | Nested errors and their stand-in are cleared when a widget changes the value of the field without `setValue`. Today the messages stay until the next edit or submit. | Forms whose widgets write values through `onDataChange` or `onFieldChange`. |

In-repo readers of the group `errors` map were checked for B3. The product create page maps keys to steps and shows a dot when a step has any error, so a second key does not change it. The checkout editors look up a path first and then its descendants, so an existing key wins as before.

Each phase adds a fragment to `upgrade-notes/unreleased/` for the changes it ships: B4 and B6 with Phase 1, B1 to B3 with Phase 2, B5 with Phase 3. Phase 2 also adds a `CrudCustomField` line to `BACKWARD_COMPATIBILITY.md` §2. No data migration, deprecation or feature flag is needed. Reverting the change restores the current behavior.

## Implementation Plan

Each phase leaves a working application and can ship as its own PR.

### Phase 1: nested errors for client validation

1. Add `fieldErrorPaths.ts` with unit tests.
2. Compute the grouped map in `CrudForm`, pass `nestedErrors` at both `FieldControl` call sites, and extend the memo comparison.
3. Apply ownership to group auto-expand and to both group error counts.
4. Clear nested errors when a field's value changes without `setValue`.
5. Document `nestedErrors` in the Validation section of `apps/docs/docs/framework/admin-ui/crud-form.mdx`, and add the upgrade note for B4 and B6.

### Phase 2: full server paths and presentation ownership

1. Move `serializeIssuePath` to `serverErrors.ts`; add `fieldIssuesByPath` and `collapsedFieldPaths`.
2. Merge the full paths in the server rejection branch, and write `errors` and the stand-ins through one helper.
3. Add `rendersNestedErrors`, the `error` rule from the table above, and the banner rule.
4. Document the ownership table and the example, and add the upgrade note for B1 to B3, the `BACKWARD_COMPATIBILITY.md` line, and a rule to the CrudForm guidelines in `packages/ui/AGENTS.md`: list and object editors read `nestedErrors` instead of validating rows a second time.

### Phase 3: count hint

1. Render the hint in the wrapper and add the key to the ten locale files.
2. Describe the hint in the documentation and add the upgrade note for B5.

### File manifest

| File | Phase | Action | Purpose |
| --- | --- | --- | --- |
| `packages/ui/src/backend/utils/fieldErrorPaths.ts` | 1 | Create | Ownership and grouping helpers |
| `packages/ui/src/backend/CrudForm.tsx` | 1, 2, 3 | Modify | Prop, flag, merge, groups, banner, hint |
| `packages/ui/src/backend/utils/serverErrors.ts` | 2 | Modify | Full-path issues, shared path serializer |
| `packages/ui/src/backend/__tests__/*` | 1, 2, 3 | Create / Modify | Tests listed below |
| `apps/mercato/src/i18n/*.json`, `packages/create-app/template/src/i18n/*.json` | 3 | Modify | `ui.forms.errors.nestedCount` |
| `apps/docs/docs/framework/admin-ui/crud-form.mdx` | 1, 2, 3 | Modify | Developer documentation |
| `packages/ui/AGENTS.md`, `BACKWARD_COMPATIBILITY.md` | 2 | Modify | Rules |
| `upgrade-notes/unreleased/*` | 1, 2, 3 | Create | Upgrade note of the phase |

## Testing Strategy

Unit tests:

- `resolveErrorOwner`: exact id, prefix, longest match with `metadata` and `metadata.category`, no match, `item` does not own `items.1`.
- `groupNestedErrors`: relative keys, element-level key `1`, shared empty map. `sameNestedErrors`: equal content in different objects.
- `serverErrors.test.ts`: flat `details` produce no new members; two rows are both kept; an own message survives next to a row message; a path that starts with an index; a first segment that contains a dot; no stand-in for a key with its own issue; `cf:` prefix; section payload path; `fieldErrors` and `message` are unchanged in all of these.

Component tests (React Testing Library):

- P1 to P5, each against the expected results table.
- The four rows of the ownership table, for client errors, for server errors, and for a server own error combined with nested ones.
- A Zod default message on a row is localized.
- Banner: summary with `rendersNestedErrors`; named message for a dotted `fieldErrors` key without the flag; named message when the owner is hidden at submit; own `metadata` message named when only `metadata.category` is declared.
- `setValue` clears nested errors and the banner. `onDataChange` from a widget clears the nested errors of the changed field only.
- `metadata` and `metadata.category` both declared: only the rejected one shows a message.
- A widget that rewrites the collapsed message, or removes the row keys, turns it into an own message.
- A widget rejection on delete after a rejected submit shows its message in a field with `rendersNestedErrors`.
- A sibling field without nested errors does not re-render when nested errors change; an equal but new map does not re-render its field.
- `rendersOwnError` without the new flag still receives the collapsed server message.
- Accessibility: the hint is linked to the field group; it is absent when either flag is set.

No Playwright test is planned, because no shipped page adopts the prop in these phases. The first module that does should cover its list editor in the browser.

## Risks & Impact Review

This change has no writes, network calls, persistence, tenant boundary, secrets, events, caches or workers. A failure affects how validation messages are shown in one form.

#### A message is no longer visible anywhere

- **Scenario**: A component sets `rendersNestedErrors` but does not render some keys. The banner shows only the summary, and the message is lost for the user.
- **Severity**: Medium
- **Affected area**: Custom fields that set the flag.
- **Mitigation**: The flag is opt-in and its JSDoc states the obligation. Without it the banner behaves as today.
- **Residual risk**: A wrong opt-in hides a message in that field, as with `rendersOwnError`. The submit is still blocked.

#### Code that iterates over the error map sees more keys

- **Scenario**: A downstream group component or `transformValidation` widget counts or lists all entries and shows the same problem twice after a server rejection.
- **Severity**: Low
- **Affected area**: Group components and validation widgets in downstream apps.
- **Mitigation**: The client path already produces such keys, so the component meets them today. The upgrade note names the change. The server helpers, which have more callers, do not change their `fieldErrors`.
- **Residual risk**: Duplicate text in a custom summary until that component filters by key.

#### A message appears on the wrong row

- **Scenario**: A user removes row 1 after a rejection, and the error keyed `2.name` now points at another row.
- **Severity**: Medium
- **Affected area**: List editors.
- **Mitigation**: Every new value clears all nested errors of the field, including values written by widgets.
- **Residual risk**: A component that keeps its own copy of `nestedErrors`, or mutates the array in place, can still show a stale message.

#### Large lists slow the form down

- **Scenario**: A schema rejects thousands of rows, and grouping runs on each change of `errors`.
- **Severity**: Low
- **Affected area**: Forms with very long inline lists.
- **Mitigation**: Grouping is linear in the number of errors, memoized, and skipped when there are none. Clearing on the first edit empties the map.
- **Residual risk**: Rendering the rows costs more than grouping their errors. That cost belongs to the component.

#### The count hint repeats what a component already shows

- **Scenario**: An existing custom field validates its rows itself and shows its own messages; the hint adds a line below.
- **Severity**: Low
- **Affected area**: Custom fields with an element schema and local validation.
- **Mitigation**: The hint ships last and separately, and either flag turns it off.
- **Residual risk**: One extra, correct line of text until the field sets a flag.

## Open Questions (recommended defaults applied)

The spec is written with the recommended answers, so it can be reviewed as a whole. Q1 to Q4 fix public contracts or visible behavior and need a maintainer decision before implementation. Q5 and Q6 can be changed later without breaking anyone.

- **Q1: Is `nestedErrors` the right prop name, or should it be `fieldErrors` as in the issue?** *Recommended: `nestedErrors` (D1).*
- **Q2: Is a second flag, `rendersNestedErrors`, acceptable?** *Recommended: yes.* Extending `rendersOwnError` would take the collapsed server message away from fields that set it today.
- **Q3: Should full server paths live in a new `fieldIssuesByPath` output, or as extra keys in `fieldErrors`?** *Recommended: the new output (D6).* Extra keys change results for every caller of the helpers.
- **Q4: Should the count hint be on by default?** *Recommended: yes, as Phase 3.* It is the only part that adds text to existing forms. If maintainers prefer no new text, Phase 3 can be dropped without changes to the others.
- **Q5: Should editing one row keep the errors of the other rows?** *Recommended: not now.* A later version could keep errors of elements that are still the same object at the same index. That is safe only for components that update immutably.
- **Q6: Should the first message win when several issues share a path?** *Recommended: keep the last.* The first is often more useful, but the change concerns all fields and belongs in its own issue.

## Final Compliance Report — 2026-12-27

### AGENTS.md Files Reviewed

- `AGENTS.md`
- `.ai/specs/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/ui/src/backend/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
| --- | --- | --- | --- |
| `BACKWARD_COMPATIBILITY.md` | STABLE types may gain optional members | Compliant | Every addition is optional |
| `BACKWARD_COMPATIBILITY.md` | A contract change references a spec with a "Migration & Backward Compatibility" section | Compliant | B1 to B6 list the visible changes |
| `packages/ui/AGENTS.md` | Ask before changing `CrudForm` contracts | Pending | Requested in #13340; Q1 to Q4 ask for the decision |
| `packages/ui/AGENTS.md` | Drive validation with Zod and surface field errors via `createCrudFormError` | Compliant | Both paths are used and extended |
| `packages/ui/src/backend/AGENTS.md` | No hard-coded user-facing strings | Compliant | One key in five locales, app and template |
| Design System Rules | Semantic status tokens, text scale | Compliant | The existing error node is reused |
| `packages/core/AGENTS.md` | API, ORM, tenant, encryption, cache and event rules | N/A | No server code, data or events |

### Internal Consistency Check

| Check | Status | Notes |
| --- | --- | --- |
| Data models match API contracts | N/A | No data model |
| API contracts match UI/UX | Pass | The ownership table covers every flag combination |
| Risks cover all write operations | N/A | No writes |
| Commands defined for all mutations | N/A | No mutations |
| Cache strategy covers all read APIs | N/A | No reads or cache |

### Non-Compliant Items

None.

### Verdict

Ready for maintainer review. Implementation starts after Q1 to Q4 are answered.

## Changelog

### 2026-12-27

- Initial specification for #13340, checked against `main` at `0789c404de`.
- The behavior in the problem statement and the rejected `fieldErrors` variant were reproduced with a local Jest test. The proposed rules were tried in a throwaway prototype, which is not part of this change.

### Review — 2026-12-27

- **Reviewer**: Agent (independent, fresh context); scope verdict: cohesive
- **Security**: N/A, no data or permissions
- **Performance**: Passed
- **Cache**: N/A
- **Commands**: N/A
- **Risks**: Gaps found and closed: when a collapsed message counts as a stand-in, declared parent and child fields, values written without `setValue`, upgrade notes per phase
- **Verdict**: Ready for maintainer review
