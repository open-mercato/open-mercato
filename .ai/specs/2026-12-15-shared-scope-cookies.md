# Shared scope cookies

The directory, shared auth, CRUD, and browser request tracking read the same organization and tenant cookies. Centralize their wire names, the all-organizations sentinel, and the header parsing in a dependency-free shared module.

The selection parsers return null for missing or blank cookies. Superadmin auth and browser request tracking use the raw reader when cookie presence matters. CRUD uses the raw value to preserve its nonempty-cookie check. The raw reader keeps the first matching cookie and the decoder preserves malformed percent encoding.

## Migration & Backward Compatibility

The shared import path is additive. Directory's existing constants and parser paths remain available as re-exports with the same values and signatures. Cookie writers and runtime behavior require no migration.

## Verification

Run the shared cookie, auth, CRUD, browser scope tracking, and directory scope unit tests.

## Changelog

- 2026-12-15 — Consolidated the scope cookie values and parsers for #5713.
