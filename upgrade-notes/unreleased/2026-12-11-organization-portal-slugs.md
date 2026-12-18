---
pr: 13028
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Organization portal slugs are globally unique (#13028)

The directory reserves each undeleted organization slug case-insensitively across tenants. The migration keeps each shared slug on the oldest organization and adds a numeric suffix to the others. Review existing collisions before deploying. After the migration, check the affected organizations in the directory and update their shared portal links, bookmarks, and integrations to use the new slugs. Refresh the domain-routing caches during rollout so mapped domains use the updated slugs. An undo or redo that would restore an occupied slug returns a conflict. Dropping the index during rollback leaves the renamed slugs in place.
