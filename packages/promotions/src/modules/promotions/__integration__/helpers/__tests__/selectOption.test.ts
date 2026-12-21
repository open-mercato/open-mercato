import { openSelectUntilExpanded, type SelectTriggerLike } from '../selectOption';

describe('openSelectUntilExpanded', () => {
  it('clicks once and returns immediately when the trigger expands on first click', async () => {
    let expanded = false;
    const clicks: Array<{ timeout?: number } | undefined> = [];
    const trigger: SelectTriggerLike = {
      getAttribute: async (name) => (name === 'aria-expanded' ? String(expanded) : null),
      click: async (options) => {
        clicks.push(options);
        expanded = true;
      },
    };

    await openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
      now: () => 0,
      sleep: async () => {
        throw new Error('sleep must not be called when the first click succeeds');
      },
    });

    expect(clicks).toHaveLength(1);
  });

  it('retries clicks dropped before hydration until aria-expanded becomes true', async () => {
    // Models the run 40589828259 / artifact 12778120115 failure: the first click hits
    // the SSR-rendered Radix Select trigger before React attaches onPointerDown, so the
    // trigger stays aria-expanded="false"; once hydrated, the next click opens it.
    let expanded = false;
    let time = 0;
    const clicks: number[] = [];
    const sleeps: number[] = [];
    const trigger: SelectTriggerLike = {
      getAttribute: async (name) => (name === 'aria-expanded' ? String(expanded) : null),
      click: async () => {
        clicks.push(time);
        if (clicks.length >= 3) expanded = true;
      },
    };

    await openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
      timeoutMs: 2_000,
      retryDelayMs: 250,
      now: () => time,
      sleep: async (ms) => {
        sleeps.push(ms);
        time += ms;
      },
    });

    expect(clicks).toEqual([0, 250, 500]);
    expect(sleeps).toEqual([250, 250]);
  });

  it('does not click again if aria-expanded flips true asynchronously after a click', async () => {
    let readCount = 0;
    let time = 0;
    let clickCount = 0;
    const trigger: SelectTriggerLike = {
      getAttribute: async () => {
        readCount += 1;
        // 1st read (before click): false
        // 2nd read (immediately after click, before React commit): false
        // 3rd read (top of next iteration after sleep): true
        return readCount >= 3 ? 'true' : 'false';
      },
      click: async () => {
        clickCount += 1;
      },
    };

    await openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
      timeoutMs: 2_000,
      retryDelayMs: 250,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    });

    expect(clickCount).toBe(1);
  });

  it('returns without clicking when the trigger is already expanded', async () => {
    const trigger: SelectTriggerLike = {
      getAttribute: async () => 'true',
      click: async () => {
        throw new Error('click must not be called when already expanded');
      },
    };

    await openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes');
  });

  it('bounds attempt timeouts to the remaining budget and fails loudly when never expanded', async () => {
    let time = 0;
    const attemptTimeouts: Array<number | undefined> = [];
    const trigger: SelectTriggerLike = {
      getAttribute: async () => 'false',
      click: async (options) => {
        attemptTimeouts.push(options?.timeout);
        time += 300;
      },
    };

    await expect(
      openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
        timeoutMs: 1_000,
        retryDelayMs: 250,
        attemptTimeoutMs: 5_000,
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
      }),
    ).rejects.toThrow('Select "Dynamic — a generated pool of codes" did not expand within 1000ms');

    expect(attemptTimeouts).toEqual([1000, 450]);
  });

  it('runs waitForVisible before the first expansion check', async () => {
    const events: string[] = [];
    const trigger: SelectTriggerLike = {
      getAttribute: async () => {
        events.push('getAttribute');
        return 'false';
      },
      click: async () => {
        events.push('click');
        throw new Error('stop');
      },
    };

    await expect(
      openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
        waitForVisible: async () => {
          events.push('waitForVisible');
        },
        now: () => 0,
      }),
    ).rejects.toThrow('stop');

    expect(events).toEqual(['waitForVisible', 'getAttribute', 'click']);
  });

  it('starts the expansion budget after waitForVisible resolves', async () => {
    let time = 0;
    let expanded = false;
    const attemptTimeouts: Array<number | undefined> = [];
    const trigger: SelectTriggerLike = {
      getAttribute: async () => String(expanded),
      click: async (options) => {
        attemptTimeouts.push(options?.timeout);
        if (attemptTimeouts.length === 2) expanded = true;
      },
    };

    await openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
      timeoutMs: 1_000,
      retryDelayMs: 250,
      attemptTimeoutMs: 5_000,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      waitForVisible: async () => {
        // Consumes nearly the full timeoutMs before the trigger becomes visible.
        time += 999;
      },
    });

    expect(attemptTimeouts).toEqual([1000, 750]);
  });

  it('passes bounded timeouts to getAttribute so aria-expanded reads cannot hang past the budget', async () => {
    let time = 0;
    let expanded = false;
    const readTimeouts: Array<number | undefined> = [];
    const trigger: SelectTriggerLike = {
      getAttribute: async (_name, options) => {
        readTimeouts.push(options?.timeout);
        return String(expanded);
      },
      click: async () => {
        time += 150;
        expanded = true;
      },
    };

    await openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
      timeoutMs: 1_000,
      retryDelayMs: 250,
      attemptTimeoutMs: 600,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    });

    expect(readTimeouts).toEqual([600, 600]);
  });

  it('caps post-click getAttribute timeout to remaining budget', async () => {
    let time = 0;
    let expanded = false;
    const readTimeouts: Array<number | undefined> = [];
    const trigger: SelectTriggerLike = {
      getAttribute: async (_name, options) => {
        readTimeouts.push(options?.timeout);
        return String(expanded);
      },
      click: async () => {
        time += 900;
        expanded = true;
      },
    };

    await openSelectUntilExpanded(trigger, 'Dynamic — a generated pool of codes', {
      timeoutMs: 1_000,
      retryDelayMs: 250,
      attemptTimeoutMs: 600,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
    });

    expect(readTimeouts).toEqual([600, 100]);
  });
});
