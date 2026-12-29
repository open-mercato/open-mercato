---
title: "Preserve intentional development bootstrap credential summaries"
modules: ["cli"]
areas: ["testing", "architecture"]
topics: ["credentials", "development", "backward-compatibility", "regression-testing"]
---

# Preserve intentional development bootstrap credential summaries

PR #13063 initially masked successful initialization summaries in every environment. The maintainer clarified that development credentials were intentionally displayed for login. Base tests also distinguish the hidden production owner password from generated admin/employee passwords printed once.

Scope summary hardening by environment: preserve actual non-production credentials, hide production derived passwords and retain the production owner marker, and let integration-test redaction take precedence. Keep command/error sanitization independent of this intentional success-summary behavior. Test defaults, distinct overrides, normalized production environments, development failures and development plus integration mode through the real CLI.
