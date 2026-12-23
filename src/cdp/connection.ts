import * as fs from 'fs';
import { performance } from 'node:perf_hooks';
import { CDPClient } from './client.js';
import { touchOwnedBrowser } from './browser-process.js';
import { detectCdpPortsAsync } from './detect.js';
import { AmbiguousPageTargetError, findTabByIdAcrossEndpoints, findTabByUrlAcrossEndpoints, findUnambiguousPageTabInPorts } from './targets.js';
import { type CDPTarget, type ParsedArgs } from './types.js';
import { ConsoleRecorder, printConsoleSummary } from './console-recorder.js';
import { HARRecorder } from './har-recorder.js';
import {
  harFilePath,
  appendToHarRecording as appendToHar,
} from '../har-manager.js';
import { getActiveSession, sessionUsesPort, updateActiveSession, type ActiveSessionState } from '../session-context.js';
import { withSessionScopeLifecycle } from '../session/coordinator.js';
import { MotionHeldClient, isMotionHeldClient } from './host/held-client.js';
import { scanCollectorHost } from './host/handle.js';
import { sendBridgeRequest } from './bridge/client.js';
import { captureError } from '../errors.js';

function getPortFromWebSocketDebuggerUrl(url?: string): number | null {
  if (!url) return null;
  try {
    return Number(new URL(url).port);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Injectable seams — the external effects `connectForCommand`/`withConnection`/
// `withPageAction` depend on, gathered into one module-level object so the
// deterministic tests (`test/connection-settle-har.test.ts`) can drive the
// full lifecycle against fake clocks, a spy metadata writer, and a stub CDP
// client without any wall-time waits or real sockets. Production uses the
// defaults; only tests call `__setConnectionSeamsForTest`.
// ---------------------------------------------------------------------------

export interface ConnectionSeams {
  getActiveSession: () => ActiveSessionState | null;
  updateActiveSession: (patch: Partial<ActiveSessionState>) => Promise<ActiveSessionState | null>;
  withSessionScopeLifecycle: <T>(action: () => Promise<T>) => Promise<T>;
  resolveTab: (parsed: ParsedArgs) => Promise<{ port: number; tab: CDPTarget } | null>;
  createClient: (wsUrl: string) => CDPClient;
  appendHar: typeof appendToHar;
  /** Motion-routed actions only: the collector host's `har-flush` health
   * barrier (`MotionHeldClient.flushHar()`) — resolves once every HAR
   * entry/body/append the recorder's streaming collector had completed at
   * call time is durably in the owning session's live HAR; throws on a
   * latched fatal store failure. Never invoked for a non-recorder action. */
  flushRecorderHar: (client: MotionHeldClient) => Promise<void>;
  /** Monotonic clock (ms) — measured settle facts derive from it, never from wall time. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

async function defaultResolveTab(parsed: ParsedArgs): Promise<{ port: number; tab: CDPTarget } | null> {
  if (parsed.target) return findTabByIdAcrossEndpoints(parsed.target, parsed.port);
  if (parsed.url) return findTabByUrlAcrossEndpoints(parsed.url, parsed.port);
  return findUnambiguousPageTabInPorts(parsed.port === undefined ? (await detectCdpPortsAsync()).map((endpoint) => endpoint.port) : [parsed.port]);
}

let seams: ConnectionSeams = {
  getActiveSession: () => getActiveSession(),
  updateActiveSession,
  withSessionScopeLifecycle,
  resolveTab: defaultResolveTab,
  createClient: (wsUrl) => new CDPClient(wsUrl),
  appendHar: appendToHar,
  flushRecorderHar: (client) => client.flushHar(),
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export function __setConnectionSeamsForTest(overrides: Partial<ConnectionSeams>): () => void {
  const previous = seams;
  seams = { ...seams, ...overrides };
  return () => { seams = previous; };
}

/**
 * CDP network emulation belongs to a connection. Reissue the active
 * session's requested state whenever a command opens a fresh connection to
 * that session's target so `network offline` remains true until `online`.
 */
export async function applyActiveSessionNetworkConditions(
  client: Pick<CDPClient, 'send'>,
  session: ActiveSessionState | null,
  targetId: string,
): Promise<void> {
  if (!session || session.targetId !== targetId || session.networkOffline === undefined) return;
  const offline = session.networkOffline;
  await client.send('Network.enable');
  await client.send('Network.emulateNetworkConditions', {
    offline,
    latency: offline ? -1 : 0,
    downloadThroughput: offline ? 0 : -1,
    uploadThroughput: offline ? 0 : -1,
  });
}

/**
 * Makes the page visible and focused to itself until this connection closes.
 * Never switched off by hand: that hides a background tab again, and Chrome
 * then drops its drawn tiles, so the next screenshot has missing rectangles.
 */
async function emulateFocus(client: Pick<CDPClient, 'send'>, tab: CDPTarget): Promise<void> {
  // Workers and frames have no focus emulation.
  if (tab.type === 'page') await client.send('Emulation.setFocusEmulationEnabled', { enabled: true });
}

// ---------------------------------------------------------------------------
// Command deadline — a page that stops answering CDP (blocked main thread,
// throttled background tab) never replies to anything, so every wait on it
// must be bounded by capture itself.
// ---------------------------------------------------------------------------

/** Bound on connecting to a tab and starting its collectors when the caller declares no `--timeout`. */
export const DEFAULT_SETUP_DEADLINE_MS = 30_000;

/** The deadline for connecting a page command to its tab: the declared `--timeout`, else the default. */
function setupDeadlineMs(parsed: ParsedArgs): number {
  return parsed.timeoutMs ?? DEFAULT_SETUP_DEADLINE_MS;
}

/**
 * Races `work` against `ms`. On expiry it rejects with `command_deadline_exceeded`
 * naming the phase; the caller's `finally` closes the client, which rejects the
 * abandoned work's pending requests.
 */
async function withinDeadline<T>(ms: number, phase: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(captureError(
      'world',
      'command_deadline_exceeded',
      `${phase} did not finish within ${ms}ms — the tab is not answering CDP (its main thread may be blocked, or the tab throttled). Raise --timeout to wait longer.`,
    )), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds a short, human-readable label for this command invocation, used to
 * tag every marked (`Input.dispatch*`) CDP call the recorder-held adapter
 * makes on its behalf — e.g. `click:Send`, `type:another message`,
 * `navigate:https://...` — matching the design's "labeled input landmark"
 * shape in `events.jsonl`. Derived generically from the command name plus
 * its primary target rather than per-leaf, so this stays a `connection.ts`
 * concern instead of every intervening command having to supply one.
 */
function deriveActionLabel(parsed: ParsedArgs): string {
  // The label names the action's TARGET. For `type` the target is the
  // `--into` field (or 'focused element'), not the typed text — the payload
  // is preserved in the command's own result and evidence, while the label
  // lands in events.jsonl as the input-landmark record identifying where
  // input landed (it never touches the page — see `../timing.ts`'s
  // `withDocumentPerformanceNow`).
  if (parsed.command === 'type') {
    return `type:${parsed.into ?? 'focused element'}`;
  }
  const target = parsed.positional[0] ?? parsed.into ?? parsed.url ?? '';
  return target ? `${parsed.command}:${target}` : parsed.command;
}

/**
 * Does this command MUST route through the session's active composed
 * recording (`motion rec --start` ... `--stop`)? True when the session has a
 * live recording AND the caller did not explicitly divert to a parallel tab
 * (`--url`) or a distinct target (`--target` naming a tab other than the
 * recorder's own). When true, `connectToActiveRecorder` is authoritative and
 * NEVER falls back to a fresh direct connection — a missing/malformed/
 * wrong-state recorder handle is a structured `recorder_unavailable`, not a
 * silent direct-CDP substitution (A2).
 */
function shouldRouteToRecorder(session: ActiveSessionState, parsed: ParsedArgs): boolean {
  if (!session.activeRecId) return false;
  if (parsed.url) return false;
  if (parsed.target && parsed.target !== session.targetId) return false;
  if (!sessionUsesPort(session, parsed.port)) return false;
  return true;
}

/**
 * Connects a must-route command through the ACTIVE recording's held socket.
 * The caller (`connectForCommand`) has already decided this command must
 * route (`shouldRouteToRecorder`), so any failure to obtain a usable
 * recorder handle is surfaced as `recorder_unavailable` and the command is
 * refused — it is NEVER answered by a direct CDP connection that would
 * silently escape the recording.
 */
function connectToActiveRecorder(
  session: ActiveSessionState,
  parsed: ParsedArgs,
): { client: CDPClient; tab: CDPTarget } {
  const recId = session.activeRecId!;
  const scanned = scanCollectorHost(session.dir);
  const collector = scanned.handle?.collectors.find(value => value.id === recId && value.kind === 'motion');
  if (scanned.classification !== 'live' || !scanned.handle || !collector) {
    throw captureError(
      'precondition',
      'recorder_unavailable',
      `The active session claims recording "${recId}" but its live collector-host handle is unavailable. Recover with: capture motion rec --stop.`,
    );
  }

  const actionLabel = deriveActionLabel(parsed);
  const client = new MotionHeldClient({ socketPath: scanned.handle.socketPath, nonce: scanned.handle.nonce, actionLabel });
  const tab: CDPTarget = {
    id: scanned.handle.targetId,
    title: '',
    url: session.url ?? '',
    type: 'page',
    webSocketDebuggerUrl: undefined,
  };

  console.error(`Routing via active motion collector ${recId} (collector-host tab connection, action "${actionLabel}")`);

  // Documented cast — MotionHeldClient only ever needs to satisfy the
  // structural send/on/onDisconnect/close surface every command leaf calls;
  // see held-client.ts and host/collectors/motion.ts's `asCDPClient()`.
  return { client: client as unknown as CDPClient, tab };
}

export async function connectForCommand(
  parsed: ParsedArgs,
): Promise<{ client: CDPClient; tab: CDPTarget }> {
  const activeSession = seams.getActiveSession();
  if (activeSession && shouldRouteToRecorder(activeSession, parsed)) {
    const routed = connectToActiveRecorder(activeSession, parsed);
    // The collector host owns its own persistent target connection, so the
    // persisted offline/online state must be reissued here too — the
    // ephemeral connection that ran `network offline` has since closed.
    await applyActiveSessionNetworkConditions(routed.client, activeSession, routed.tab.id);
    await withinDeadline(setupDeadlineMs(parsed), 'Emulating focus on the tab', emulateFocus(routed.client, routed.tab));
    // This path never lists the browser's tabs, which is what marks it in use.
    if (activeSession.port) touchOwnedBrowser(activeSession.port);
    return routed;
  }

  let resolved: { port: number; tab: CDPTarget } | null;
  try {
    resolved = await seams.resolveTab(parsed);
  } catch (error) {
    if (error instanceof AmbiguousPageTargetError) {
      throw captureError('precondition', 'target_unavailable', error.message, error);
    }
    throw error;
  }
  const tab = resolved?.tab ?? null;

  if (!tab) {
    const query = parsed.target ?? parsed.url;
    if (parsed.targetSource === 'session' && activeSession) {
      const where = activeSession.port ? ` on port ${activeSession.port}` : '';
      throw captureError(
        'precondition',
        'target_unavailable',
        `Session ${activeSession.sessionId}'s tab ${query}${where} is no longer listed — the browser closed or dropped it. Open a replacement with \`capture tab reset <url>${activeSession.port ? ` --port ${activeSession.port}` : ''}\` (repoints this session at it), or pick a live tab with \`capture tab list\` and pass \`--target <id>\`.`,
      );
    }
    throw captureError(
      'precondition',
      'target_unavailable',
      query === undefined
        ? 'No page tab found. Run "capture tab list" to see available tabs.'
        : `No tab found for ${parsed.target ? 'target' : 'URL pattern'} "${query}". Run "capture tab list" to see available tabs.`,
    );
  }

  if (!tab.webSocketDebuggerUrl) {
    throw captureError('precondition', 'target_unavailable', 'Tab has no WebSocket debugger URL');
  }

  // Derive the endpoint port once, from the authoritative resolution result
  // (falling back to the debugger URL) — never from ambient env, which
  // endpoint precedence already resolved before this leaf ran.
  const port = resolved?.port ?? getPortFromWebSocketDebuggerUrl(tab.webSocketDebuggerUrl);

  // Lazy target establishment shares the scope lifecycle boundary with tab
  // close and session start/stop. Re-read under that boundary so a stale
  // pre-resolution snapshot cannot repoint a replacement session.
  if (activeSession && !activeSession.targetId) {
    await seams.withSessionScopeLifecycle(async () => {
      const current = seams.getActiveSession();
      if (current?.sessionId === activeSession.sessionId && !current.targetId) {
        await seams.updateActiveSession({ targetId: tab.id, port: port ?? null });
      }
    });
  }

  console.error(
    `Using target ${tab.id.slice(0, 8)}${port ? ` on port ${port}` : ''}${tab.url ? ` (${tab.url})` : ''}`,
  );

  const client = seams.createClient(tab.webSocketDebuggerUrl);
  try {
    await client.waitReady();
    // Reissue the session's persisted offline/online state on this fresh
    // connection — network emulation belongs to a connection, not the tab.
    await withinDeadline(setupDeadlineMs(parsed), 'Restoring the session network state', applyActiveSessionNetworkConditions(client, seams.getActiveSession(), tab.id));
    await withinDeadline(setupDeadlineMs(parsed), 'Emulating focus on the tab', emulateFocus(client, tab));
    return { client, tab };
  } catch (err) {
    client.close();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Shared collector plumbing — the console/local-HAR capture both the
// observational wrapper (`withConnection`) and the action wrapper
// (`withPageAction`) start and finish. Extracted so there is exactly one
// implementation of each concern (no duplicate wrapper logic).
// ---------------------------------------------------------------------------

interface Collectors {
  routed: boolean;
  consoleRecorder?: ConsoleRecorder;
  harRecorder?: HARRecorder;
}

async function startCollectors(parsed: ParsedArgs, client: CDPClient): Promise<Collectors> {
  const routed = isMotionHeldClient(client);

  let consoleRecorder: ConsoleRecorder | undefined;
  if (!routed) {
    consoleRecorder = new ConsoleRecorder(client);
    await consoleRecorder.start();
  }

  let harRecorder: HARRecorder | undefined;
  if (parsed.har && !routed) {
    // Validate the local HAR recording file exists before starting capture —
    // a missing file is a structured precondition failure the root boundary
    // renders, never a process-wide exit.
    const harPath = harFilePath(parsed.har);
    if (!fs.existsSync(harPath)) {
      throw captureError(
        'precondition',
        'har_missing',
        `The active session's HAR recording file ("${parsed.har}") is missing on disk — traffic cannot be appended.`,
      );
    }
    harRecorder = new HARRecorder(client);
    await harRecorder.start();
  }

  if (routed) {
    console.error(
      '  [recorder] local console/HAR collectors skipped while routed — traffic streams into the session HAR via the recording\'s held connection.',
    );
  }

  return { routed, consoleRecorder, harRecorder };
}

/** Finishes and appends this action's own local HAR, when it owns one. */
async function finishLocalHar(parsed: ParsedArgs, collectors: Collectors): Promise<void> {
  if (!collectors.harRecorder || !parsed.har) return;
  const har = await collectors.harRecorder.finish();
  const batch = { entries: har.log.entries, incompleteLifecycles: har.incompleteLifecycles };
  if (batch.entries.length > 0 || batch.incompleteLifecycles.length > 0) {
    await seams.appendHar(parsed.har, batch);
    console.error(
      `  [har:${parsed.har}] +${batch.entries.length} entries +${batch.incompleteLifecycles.length} incomplete — incomplete lifecycles are retained as their own records (request plus whatever response was observed), separate from log.entries; read them with capture session har`,
    );
  }
}

function finishConsole(collectors: Collectors): void {
  if (collectors.consoleRecorder) {
    printConsoleSummary(collectors.consoleRecorder.finish());
  }
}

/**
 * Observational connection wrapper — used by the read-only commands
 * (`page elements`/`page shot`, `measure snap`/`sweep`, `tab network`). These
 * never settle on their own account (each passes `{ settle: 0 }`); the only
 * network wait here is the HAR-branch drain when a caller explicitly holds a
 * local HAR recording open across the observation.
 */
export async function withConnection<T>(
  parsed: ParsedArgs,
  fn: (client: CDPClient, tab: CDPTarget) => Promise<T>,
  opts: { settle?: number } = {},
): Promise<T> {
  const { client, tab } = await connectForCommand(parsed);

  try {
    const collectors = await withinDeadline(setupDeadlineMs(parsed), 'Starting page collectors', startCollectors(parsed, client));
    const result = await fn(client, tab);

    if (collectors.harRecorder && parsed.har) {
      const settle = opts.settle !== undefined ? opts.settle : 3000;
      if (settle > 0) {
        await new Promise((r) => setTimeout(r, settle));
      }
      await finishLocalHar(parsed, collectors);
    }

    finishConsole(collectors);
    return result;
  } finally {
    client.close();
    await restoreSessionViewport(tab.id);
  }
}

/**
 * `session start --viewport` holds a device-metrics override on the bridge
 * connection, but Chrome drops it when another connection's clipped
 * screenshot or own device-metrics override ends. Re-apply it after any
 * observational command so the session keeps the viewport it promised.
 */
export async function restoreSessionViewport(targetId: string): Promise<void> {
  const session = seams.getActiveSession();
  if (!session?.viewport || !session.bridgeSocket || session.targetId !== targetId) return;
  // Chrome ignores a set identical to the bridge's own last one even when another connection cleared the effective override, so clear first.
  await sendBridgeRequest(session.bridgeSocket, { method: 'Emulation.clearDeviceMetricsOverride', targetId });
  const resp = await sendBridgeRequest(session.bridgeSocket, {
    method: 'Emulation.setDeviceMetricsOverride',
    params: { width: session.viewport.width, height: session.viewport.height, deviceScaleFactor: 1, mobile: false },
    targetId,
  });
  if (!resp.ok) throw captureError('world', 'session_viewport_restore_failed', `could not restore the session viewport ${session.viewport.width}x${session.viewport.height}: ${resp.error ?? 'unknown bridge error'}`);
}

// ---------------------------------------------------------------------------
// Action lifecycle wrapper — the ONE settle/HAR lifecycle, used solely by the
// four mutating page verbs (`click`, `type`, `scroll`, `exec`).
// ---------------------------------------------------------------------------

/** Measured settle provenance returned to the leaf — requested is what the
 * caller asked for, waited is what the injected monotonic clock actually
 * observed elapsing, completed marks that the settle ran to completion. */
export interface SettleFacts {
  requestedMs: number;
  waitedMs: number;
  completed: boolean;
}

/**
 * Runs one mutating page action with its settle/HAR lifecycle. Success
 * ordering is exact and tested: connect → start collectors → action callback
 * → unconditional injected settle → local HAR finish/append (when this action
 * owns local HAR) → console summary → return.
 *
 * The settle is measured, not echoed: `requestedMs` is the caller's window,
 * `waitedMs` is what the injected `now()`/`sleep()` observed. A callback
 * rejection propagates WITHOUT any settle, HAR finish, flush, or settle claim
 * — the action failed, so there is no settle to report. Zero settle skips the
 * sleep but still reports a measured (`0`) wait, keeping the fact ordered and
 * truthful.
 *
 * Recorder-routed actions add one step after the settle: the recorder
 * bridge's non-attributing `har-flush` health barrier, awaited BEFORE success
 * output so traffic completed by action+settle time is durably in the session
 * HAR when the command returns. A flush failure fails the command with the
 * distinct `recorder_har_flush_failed` code — the page action itself had
 * already succeeded, and the error says so, preserving the primary-action-
 * failure vs fatal-HAR-failure distinction.
 */
export async function withPageAction<T>(
  parsed: ParsedArgs,
  opts: { settleMs: number },
  fn: (client: CDPClient, tab: CDPTarget) => Promise<T>,
): Promise<{ result: T; settle: SettleFacts }> {
  const { client, tab } = await connectForCommand(parsed);

  try {
    const collectors = await withinDeadline(setupDeadlineMs(parsed), 'Starting page collectors', startCollectors(parsed, client));
    // Action callback first — a rejection here claims no settle.
    const result = await fn(client, tab);

    // Unconditional, measured settle.
    const requestedMs = opts.settleMs;
    const t0 = seams.now();
    if (requestedMs > 0) {
      await seams.sleep(requestedMs);
    }
    const waitedMs = seams.now() - t0;
    const settle: SettleFacts = { requestedMs, waitedMs, completed: true };

    // Recorder-routed action: await the recorder's har-flush health barrier
    // AFTER the settle window, so its traffic is durably in the session HAR
    // before this command claims success. Non-recorder actions never send
    // this request.
    if (collectors.routed) {
      try {
        await seams.flushRecorderHar(client as unknown as MotionHeldClient);
      } catch (err) {
        throw captureError(
          'artifact',
          'recorder_har_flush_failed',
          `The page action completed, but the active recording's HAR flush failed — completed network evidence for this action is not verifiably appended to the session HAR: ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
    }

    // Local HAR drain happens AFTER settle so the settle window's traffic is
    // captured (only when this action owns a local HAR recording; a routed
    // action owns none — its traffic lands in the recording's own stream).
    await finishLocalHar(parsed, collectors);
    finishConsole(collectors);

    return { result, settle };
  } finally {
    client.close();
  }
}
