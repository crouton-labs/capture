import { CDPClient } from './client.js';
import { CDP_LOOPBACK_HOST } from './loopback.js';
import { detectCdpPortsAsync } from './detect.js';
import { touchOwnedBrowser } from './browser-process.js';
import { type CDPTarget } from './types.js';
import { captureError } from '../errors.js';

/** A browser that accepts the connection but never answers `/json/version` or `/json/list` must fail the command, not stall it. */
const BROWSER_PROBE_TIMEOUT_MS = 10_000;

/** The browser-level websocket of the browser on this port; throws when the port serves no browser. */
async function resolveBrowserWsUrl(port: number): Promise<string> {
  const versionResp = await fetch(`http://${CDP_LOOPBACK_HOST}:${port}/json/version`, { signal: AbortSignal.timeout(BROWSER_PROBE_TIMEOUT_MS) });
  if (!versionResp.ok) {
    throw new Error(
      `Failed to connect to CDP on port ${port}: ${versionResp.status}`,
    );
  }
  const version = (await versionResp.json()) as {
    webSocketDebuggerUrl?: string;
  };
  if (!version.webSocketDebuggerUrl) {
    throw new Error(
      `Port ${port} answers CDP's /json/version but has no browser-level WebSocket debugger URL — ` +
        `it's not a real browser (e.g. a Node/workerd inspector), so it can't host tabs. ` +
        `Run "capture tab list" to find a real browser endpoint, or pass --port explicitly.`,
    );
  }
  const browserWsUrl = new URL(version.webSocketDebuggerUrl);
  browserWsUrl.hostname = CDP_LOOPBACK_HOST;
  // A command that finds its browser by detection names no port up front, so
  // this is where its use is recorded.
  touchOwnedBrowser(port);
  return browserWsUrl.toString();
}

/**
 * Connects to the BROWSER-level CDP websocket (not a page/tab target).
 * Browser-scoped domains (`Browser.grantPermissions`, `ServiceWorker.*`,
 * `Target.*`) only take effect on this connection — and only for as long as
 * it stays open, which is why `capture cdp --browser` routes through the
 * session bridge (`src/cdp/bridge/`) instead of opening a fresh one per call.
 */
export async function getBrowserClient(
  port: number,
): Promise<{ client: CDPClient; browserWsUrl: string }> {
  const browserWsUrl = await resolveBrowserWsUrl(port);
  const client = new CDPClient(browserWsUrl);
  await client.waitReady();
  return { client, browserWsUrl };
}

const HTML_ESCAPES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

export async function listTargets(port: number): Promise<CDPTarget[]> {
  await resolveBrowserWsUrl(port);
  const resp = await fetch(`http://${CDP_LOOPBACK_HOST}:${port}/json/list`, { signal: AbortSignal.timeout(BROWSER_PROBE_TIMEOUT_MS) });
  if (!resp.ok) throw new Error(`Failed to list targets on port ${port}: ${resp.status}`);
  const targets = (await resp.json()) as Array<{ id: string; type: string; title: string; url: string }>;
  return targets.map((t) => ({
    id: t.id,
    // Chromium HTML-escapes titles, and only titles, in this list.
    title: t.title.replace(/&(?:amp|lt|gt|quot|#39);/g, (escaped) => HTML_ESCAPES[escaped]),
    url: t.url,
    type: t.type,
    webSocketDebuggerUrl: `ws://${CDP_LOOPBACK_HOST}:${port}/devtools/page/${t.id}`,
  }));
}

export async function findTab(
  port: number,
  urlPattern?: string,
): Promise<CDPTarget | null> {
  const targets = await listTargets(port);
  const pages = targets.filter((t) => t.type === 'page');

  if (!urlPattern) {
    // Return first page
    return pages[0] ?? null;
  }

  // Find by URL pattern
  const pattern = urlPattern.toLowerCase();
  return pages.find((t) => t.url.toLowerCase().includes(pattern)) ?? null;
}

export async function findTabById(
  port: number,
  targetId: string,
): Promise<CDPTarget | null> {
  const targets = await listTargets(port);
  // Exact match first
  const exact = targets.find((t) => t.id === targetId);
  if (exact) return exact;
  // Prefix match (min 4 chars to avoid ambiguity)
  if (targetId.length >= 4) {
    const prefix = targetId.toUpperCase();
    const matches = targets.filter((t) => t.id.toUpperCase().startsWith(prefix));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous target prefix "${targetId}" matches ${matches.length} tabs:\n` +
          matches.map((t) => `  ${t.id.slice(0, 8)}  ${t.url}`).join('\n'),
      );
    }
  }
  return null;
}

/**
 * A selector that matched nothing while some endpoint failed to list its tabs
 * is not "no such tab": the failure is the answer. `tab list` reports the same
 * failure as an unreachable endpoint, so the two commands name the same fact.
 */
function unlistedTargetError(query: string, failures: ReadonlyArray<{ port: number; error: unknown }>): Error {
  const detail = failures.map(({ port, error }) => `port ${port}: ${error instanceof Error ? error.message : String(error)}`).join('; ');
  return captureError(
    'precondition',
    'target_unavailable',
    `No tab found for "${query}", and ${failures.length} endpoint(s) could not list their tabs (${detail}). Run "capture tab list" to see which endpoints answer.`,
    failures[0]?.error,
  );
}

export async function findTabByIdInPorts(
  targetId: string,
  ports: number[],
  finder: (port: number, targetId: string) => Promise<CDPTarget | null> = findTabById,
): Promise<{ port: number; tab: CDPTarget } | null> {
  const failures: Array<{ port: number; error: unknown }> = [];
  for (const port of ports) {
    try {
      const tab = await finder(port, targetId);
      if (tab) return { port, tab };
    } catch (error) {
      failures.push({ port, error });
    }
  }
  if (failures.length > 0) throw unlistedTargetError(targetId, failures);
  return null;
}

export class AmbiguousPageTargetError extends Error {
  constructor(candidates: readonly { readonly port: number; readonly tab: CDPTarget }[]) {
    super(`More than one page tab is available:\n${candidates.map(({ port, tab }) => `  ${tab.id.slice(0, 8)}  port ${port}  ${tab.url}`).join('\n')}\nUse --target <tabId> or --url <pattern> to target a tab.`);
    this.name = 'AmbiguousPageTargetError';
  }
}

/** Resolves an omitted target only when all selected endpoints expose one page tab. */
export async function findUnambiguousPageTabInPorts(
  ports: readonly number[],
  lister: (port: number) => Promise<CDPTarget[]> = listTargets,
): Promise<{ port: number; tab: CDPTarget } | null> {
  const candidates: Array<{ port: number; tab: CDPTarget }> = [];
  const failures: Array<{ port: number; error: unknown }> = [];
  for (const port of ports) {
    try {
      for (const tab of await lister(port)) if (tab.type === 'page') candidates.push({ port, tab });
    } catch (error) {
      failures.push({ port, error });
    }
  }
  if (candidates.length > 1) throw new AmbiguousPageTargetError(candidates);
  // One page tab on a reachable endpoint is only "the" tab when no other endpoint hid a second one.
  if (candidates.length === 0 && failures.length > 0) throw unlistedTargetError('(any page tab)', failures);
  return candidates[0] ?? null;
}

function normalizeUrlForMatch(value: string): { full: string; origin: string; path: string } | null {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const hostname = url.hostname.toLowerCase();
    // Electron may expose a localhost page when the caller uses its equivalent IPv4 loopback URL.
    const loopback = hostname === 'localhost' || hostname === '127.0.0.1';
    const port = url.port || (url.protocol === 'http:' ? '80' : url.protocol === 'https:' ? '443' : '');
    return {
      full: `${url.origin}${path}${url.search}${url.hash}`.toLowerCase(),
      origin: `${url.protocol}//${loopback ? 'loopback' : hostname}:${port}`,
      path: path.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function scoreTabUrlMatch(tabUrl: string, requestedUrl: string): number {
  const tab = normalizeUrlForMatch(tabUrl);
  const requested = normalizeUrlForMatch(requestedUrl);

  if (tab && requested) {
    if (tab.full === requested.full) return 100;
    if (tab.origin !== requested.origin) return 0;
    if (tab.path === requested.path) return 95;
    if (tab.path.startsWith(requested.path)) return 90;
    if (requested.path.startsWith(tab.path)) return 85;
    return 70;
  }

  const tabLower = tabUrl.toLowerCase();
  const requestedLower = requestedUrl.toLowerCase();
  if (tabLower === requestedLower) return 100;
  if (tabLower.includes(requestedLower)) return 60;
  if (requestedLower.includes(tabLower)) return 40;
  return 0;
}

async function resolveSearchPorts(preferredPort?: number): Promise<number[]> {
  if (preferredPort) return [preferredPort];
  return (await detectCdpPortsAsync()).map((endpoint) => endpoint.port);
}

export async function findTabByIdAcrossEndpoints(
  targetId: string,
  preferredPort?: number,
): Promise<{ port: number; tab: CDPTarget } | null> {
  const ports = await resolveSearchPorts(preferredPort);
  return findTabByIdInPorts(targetId, ports);
}

export async function findResponsivePageTabByUrl(port: number, url: string): Promise<CDPTarget | null> {
  const pages = (await listTargets(port)).filter((target) => target.type === 'page');
  const scores = pages.map((target) => scoreTabUrlMatch(target.url, url));
  const bestScore = Math.max(0, ...scores);
  if (bestScore === 0) return null;

  for (const target of pages.filter((_, index) => scores[index] === bestScore)) {
    if (!target.webSocketDebuggerUrl) continue;
    const client = new CDPClient(target.webSocketDebuggerUrl);
    try {
      await client.waitReady();
      await client.send('Page.captureScreenshot', { format: 'png' }, 5_000);
      return target;
    } catch {
      // Electron can expose a page target that never answers screenshot requests.
    } finally {
      client.close();
    }
  }
  return null;
}

export async function findTabByUrlAcrossEndpoints(
  url: string,
  preferredPort?: number,
): Promise<{ port: number; tab: CDPTarget } | null> {
  const ports = await resolveSearchPorts(preferredPort);
  let best: { port: number; tab: CDPTarget; score: number } | null = null;
  const failures: Array<{ port: number; error: unknown }> = [];

  for (const port of ports) {
    try {
      const targets = await listTargets(port);
      for (const tab of targets.filter((t) => t.type === 'page')) {
        const score = scoreTabUrlMatch(tab.url, url);
        if (score <= 0) continue;
        if (!best || score > best.score || (score === best.score && port < best.port)) {
          best = { port, tab, score };
        }
      }
    } catch (error) {
      failures.push({ port, error });
    }
  }

  if (best) return { port: best.port, tab: best.tab };
  if (failures.length > 0) throw unlistedTargetError(url, failures);
  return null;
}

export function requireTargetId(
  targetId: string | null | undefined,
  url: string,
): string {
  if (!targetId) {
    throw new Error(
      `Target.createTarget returned no targetId for ${url}. Reuse an existing tab with --target.`,
    );
  }
  return targetId;
}

/**
 * Closes exactly one target through the browser-level connection, the mirror of
 * `openTab`. Transactional owners (session-start rollback) call this to release
 * ONLY the target this attempt opened; it never touches foreign/pre-existing
 * tabs. A target that is already gone counts as closed; throws when
 * `Target.closeTarget` reports the target was not closed.
 */
export async function closeTarget(port: number, targetId: string): Promise<void> {
  const { client } = await getBrowserClient(port);
  try {
    const result = (await client.send('Target.closeTarget', { targetId })) as {
      success?: boolean;
    };
    if (result?.success === false) {
      throw new Error(`Target.closeTarget reported no close for target ${targetId} on port ${port}.`);
    }
  } catch (error) {
    if (!(error instanceof Error && error.message === 'No target with given id found')) throw error;
  } finally {
    client.close();
  }
}

export async function openTab(port: number, url: string): Promise<CDPTarget> {
  const { client } = await getBrowserClient(port);

  try {
    // Create new target in background to avoid stealing user's focus
    const result = (await client.send('Target.createTarget', {
      url,
      background: true,
    })) as {
      targetId: string | null;
    };
    const targetId = requireTargetId(result.targetId, url);

    // Return target info
    return {
      id: targetId,
      title: '',
      url,
      type: 'page',
      webSocketDebuggerUrl: `ws://${CDP_LOOPBACK_HOST}:${port}/devtools/page/${targetId}`,
    };
  } finally {
    client.close();
  }
}
