/**
 * Shared endpoint paths for the optional step-up sudo verification protocol.
 * Kept in `@open-mercato/shared` so OSS modules (such as `ai_assistant`) can
 * participate in the `sudo_required` challenge contract without coupling to
 * the optional Enterprise `security` module.
 */
export const SUDO_CHALLENGE_ENDPOINT = '/api/security/sudo'
export const SUDO_VERIFY_ENDPOINT = '/api/security/sudo/verify'
