# Installation monitoring and production configuration (#12212)

**Surfaces**. Stable HTTP authorization for `GET /api/configs/system-status` and `GET /api/configs/queues-status`. Production deployment defaults for startup, autologin, and plaintext fallback.

**Monitoring exception proposed**. Both routes return installation-wide information so retaining the previous tenant feature-only authorization would retain cross-tenant exposure. The proposed exception is limited to these two reads. Named core-team acknowledgment is pending.

**Production configuration**. The rollout changes startup and production defaults. These changes require a separate compatibility decision. The monitoring exception does not cover them.

**Migration**. See the [operator upgrade note](../unreleased/2026-12-10-platform-operator-access.md) and [rollout spec](../../.ai/specs/2026-12-10-platform-operator-access-rollout.md#migration--backward-compatibility).
