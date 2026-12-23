import { CDPClient } from './client.js';
import {
  findTab,
  listTargets,
  openTab,
} from './targets.js';
import { type CDPTarget } from './types.js';

/**
 * Opens (or reuses) a tab for `url` and waits for its load event — `tab open`'s
 * load-wait helper. Navigation of an existing tab lives in
 * `./commands/page/navigate.ts` via ordinary page targeting.
 */
function isMissingDefaultExecutionContext(err: unknown): boolean {
  return err instanceof Error && err.message === 'Cannot find default execution context';
}

/**
 * Arc can report the page load before it has installed the default execution
 * context (notably for hash-routed Gmail URLs). Retry only that known transient
 * CDP error; every other Runtime.evaluate failure remains fatal.
 */
export async function readReadyStateWithRetry(
  client: Pick<CDPClient, 'send'>,
  timeout: number,
): Promise<unknown> {
  const deadline = Date.now() + timeout;
  let lastRetryableError: unknown;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (lastRetryableError) throw lastRetryableError;
      throw new Error('Runtime.evaluate deadline exceeded');
    }
    try {
      const result = await client.send('Runtime.evaluate', {
        // Until the server answers, a new tab still holds its initial about:blank, which is already complete.
        expression: "location.href === 'about:blank' ? 'loading' : document.readyState",
        returnByValue: true,
      }, remaining);
      return (result as { result?: { value?: unknown } } | undefined)?.result?.value;
    } catch (err) {
      const remainingAfterAttempt = deadline - Date.now();
      if (!isMissingDefaultExecutionContext(err) || remainingAfterAttempt <= 0) throw err;
      lastRetryableError = err;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, remainingAfterAttempt)));
    }
  }
}

async function waitForLoad(client: CDPClient, url: string, timeout: number): Promise<boolean> {
  await client.waitReady();
  // Arm the event before checking readyState: the load event may fire while
  // the readiness query is in flight.
  const loadEvent = new Promise<void>((resolve) => client.on('Page.loadEventFired', () => resolve()));
  await client.send('Page.enable');
  if (url !== 'about:blank' && (await readReadyStateWithRetry(client, timeout)) !== 'complete') await loadEvent;
  return true;
}

export async function navigateAndWait(
  port: number,
  url: string,
  options: { timeout?: number; forceNew?: boolean } = {},
): Promise<{ tab: CDPTarget; loading: boolean }> {
  const timeout = options.timeout ?? 10000;

  // Check if tab already exists (unless forceNew requested)
  if (!options.forceNew) {
    const existing = await findTab(port, url);
    if (existing) {
      return { tab: existing, loading: false };
    }
  }

  // Open new tab
  const tab = await openTab(port, url);
  if (!tab.webSocketDebuggerUrl) {
    throw new Error('New tab has no WebSocket debugger URL');
  }

  // Wait for page load. A page that has not loaded in time is still an open tab,
  // so the wait ends without an error and the caller gets the tab either way.
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeout);
  });
  // The connect limit is longer than the wait, so a slow connect ends the wait too.
  const client = new CDPClient(tab.webSocketDebuggerUrl, timeout * 2);
  let loaded: boolean;
  try {
    loaded = await Promise.race([timedOut, waitForLoad(client, url, timeout)]);
  } finally {
    clearTimeout(timer);
    client.close();
  }

  // Refresh target info — find by ID to avoid returning a different tab with same URL
  const targets = await listTargets(port);
  const refreshed = targets.find((t) => t.id === tab.id);
  // Some browsers (Arc) acknowledge Target.createTarget and then drop the page.
  // Reporting an id the browser no longer lists hands the caller a target every
  // later command rejects, so the open itself fails instead.
  if (!refreshed) {
    throw new Error(`the browser accepted the new tab ${tab.id} but no longer lists it — it dropped the tab. Open it again.`);
  }
  return { tab: refreshed, loading: !loaded };
}
