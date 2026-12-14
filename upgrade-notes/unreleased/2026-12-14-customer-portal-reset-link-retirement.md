---
pr: 12569
spec: .ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md
---

## Customer portal password changes retire outstanding reset links (#12569)

When a customer portal password is set — by the customer in the portal, by staff through the admin reset-password action, or through a reset link — previously issued unused password reset links for that customer stop working. Issuing a new reset link, by the customer or by staff, also retires the customer's earlier unused links, so only the most recent link works for sequential requests. Simultaneous requests can each leave a valid link. Customers who still need recovery can request a new link.

Links already issued before the upgrade are retired on the customer's next password change or reset-link request. No database migration, configuration change or API change is required. Magic links are not affected.

Custom code that calls `CustomerUserService.updatePassword` should keep passing its transactional `EntityManager`, so the link retirement commits or rolls back together with the password write.
