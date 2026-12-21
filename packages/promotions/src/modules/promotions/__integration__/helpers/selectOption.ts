export type SelectTriggerLike = {
  getAttribute: (name: string, options?: { timeout?: number }) => Promise<string | null>;
  click: (options?: { timeout?: number }) => Promise<void>;
};

export type OpenSelectOptions = {
  timeoutMs?: number;
  retryDelayMs?: number;
  attemptTimeoutMs?: number;
  waitForVisible?: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export const DEFAULT_SELECT_OPEN_TIMEOUT_MS = 15_000;
export const DEFAULT_SELECT_RETRY_DELAY_MS = 250;
export const DEFAULT_SELECT_ATTEMPT_TIMEOUT_MS = 5_000;

/**
 * Opens a Radix `Select` trigger reliably after a full navigation.
 *
 * Next.js SSR renders the closed `<button role="combobox" aria-expanded="false">`
 * before React attaches Radix's `onPointerDown` listener. A click during that
 * hydration window moves DOM focus to the trigger without opening the listbox.
 * Re-checking `aria-expanded` before every retry avoids toggling an already
 * open listbox closed, while keeping the wait strictly bounded.
 */
export async function openSelectUntilExpanded(
  trigger: SelectTriggerLike,
  label: string,
  options: OpenSelectOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SELECT_OPEN_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_SELECT_RETRY_DELAY_MS;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_SELECT_ATTEMPT_TIMEOUT_MS;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());

  if (options.waitForVisible) {
    await options.waitForVisible();
  }

  // Start the expansion budget after visibility resolves so a slow initial render
  // cannot starve the click retry loop down to a 1ms attempt or zero attempts.
  const deadline = now() + timeoutMs;

  while (true) {
    const preRemaining = deadline - now();
    const preTimeout = Math.max(1, Math.min(attemptTimeoutMs, preRemaining > 0 ? preRemaining : 1));
    if ((await trigger.getAttribute('aria-expanded', { timeout: preTimeout })) === 'true') {
      return;
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(`Select "${label}" did not expand within ${timeoutMs}ms`);
    }

    const clickTimeout = Math.max(1, Math.min(attemptTimeoutMs, remaining));
    await trigger.click({ timeout: clickTimeout });

    const postRemaining = deadline - now();
    const postTimeout = Math.max(1, Math.min(attemptTimeoutMs, postRemaining > 0 ? postRemaining : 1));
    if ((await trigger.getAttribute('aria-expanded', { timeout: postTimeout })) === 'true') {
      return;
    }

    const afterClickRemaining = deadline - now();
    if (afterClickRemaining <= 0) {
      throw new Error(`Select "${label}" did not expand within ${timeoutMs}ms`);
    }

    await sleep(Math.min(retryDelayMs, afterClickRemaining));
  }
}
