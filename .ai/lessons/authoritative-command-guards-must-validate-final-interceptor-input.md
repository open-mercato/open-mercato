---
title: "Authoritative command guards must validate final interceptor input"
modules: ["example","customers","shared","sales","warranty_claims","staff"]
areas: ["module-data","architecture","testing"]
topics: ["command-pattern","data-integrity","concurrency","api-interceptors","testing","replay-authorization"]
---

# Authoritative command guards must validate final interceptor input

**Context**: A Visit availability interceptor validated working hours early in the command pipeline, while a later supported interceptor could still change the scheduled interval or assigned subject. The transaction callback correctly received the final input but initially rechecked booking overlap only.

**Problem**: Splitting one invariant across pipeline stages leaves a bypass whenever later modifiers can change fields that the early stage validated. Locking and conflict checks do not protect omitted parts of the invariant; a no-conflict Visit moved outside working hours could still commit.

**Rule**: The last transaction-bound guard before persistence must revalidate the complete write invariant from the final post-interceptor input. Use the same transaction-aware query surface for mutable data, and add a real interceptor-pipeline regression where a late modifier changes the guarded fields without relying on a separate conflict to reject the write.

**Applies to**: Command interceptors with `modifiedInput`, transaction callbacks, availability/reservation checks, and any staged validation whose authoritative fields can change after preflight.

**Direct command dispatch**: Forwarding an expected-version header does not enforce it. Nested `commandBus.execute` calls bypass HTTP CRUD guards, so the receiving command must consume the token against a refreshed, row-locked record in the same transaction as deletion. Test a version advance between preflight and transaction entry with the real receiving handler; a mocked command bus can prove header forwarding while missing the destructive race.

**Replay field parity (#14782)**: Historical own values and identity do not replace current writable-field and feature permissions. Guard every field that undo/redo restores, including custom snapshots. When the self-profile route strips custom fields, self-only Staff replay must reject nonempty `customAfter` after `staff.manage_team` is revoked. Cover both operations and preserve manager, trusted system-actor, and empty/null-snapshot positive cases.
