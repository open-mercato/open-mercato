## Staff leave decision author comes from authentication

The optional **decidedByUserId** member of the Staff leave approval and rejection schema and TypeScript input is deprecated. Clients can still supply it during the compatibility period. The server discards it and records the authenticated principal's user ID where one is available. The earliest removal is 0.13.0.

Omit **decidedByUserId** and authenticate with the principal authorized to make the decision. Existing decisions need no data migration or operator action. See [Staff leave decision authorization](../../.ai/specs/2026-11-06-staff-message-decision-authorization-8884.md).
