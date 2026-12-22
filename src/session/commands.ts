import * as fs from 'fs';
import * as path from 'path';
import {
  createHarRecording,
  readHarRecording,
  exportHarRecording,
  deleteHarRecording,
  harFilePath,
  validateHarFile,
  type HarFile,
  type HAREntry,
  type HttpHAREntry,
  type Header,
  type IncompleteLifecycle,
} from '../har-manager.js';
import {
  getActiveSession,
  activeSessionScopeKey,
  setActiveSession,
  clearActiveSessionIf,
  updateSessionState,
  isActiveStateCandidate,
  type ActiveSessionState,
} from '../session-context.js';
import { type ParsedArgs, type CDPTarget } from '../cdp/types.js';
import { startBridge, stopBridge } from '../cdp/bridge/spawn.js';
import { sendBridgeRequest } from '../cdp/bridge/client.js';
import { parseViewport } from '../cdp/viewport.js';
import { normalizeFailure, failureResult, captureError, worldFailure, invalidInput } from '../errors.js';
import {
  startSessionLogTailer,
  stopSessionLogTailers,
} from './log-tailer.js';
import { stopAndReapCollectorHostAtSessionStop } from '../cdp/host/lifecycle.js';
import {
  emitResult,
  fact,
  text,
  line,
  lineList,
  data,
  capped,
  type FactLine,
} from '../output/render.js';
import {
  CAPTURE_ROOT,
  MAX_LOG_LABEL_BYTES,
  ensurePrivateDir,
  rejectLogLabel,
  writeJsonPrivate,
  readPrivateFile,
  registerArtifactRoot,
  registeredArtifactRoots,
  removeArtifactTree,
  type SnapMeta,
  type RecMeta,
} from './artifacts.js';
import { beginSessionStop, admitSessionOperation, withSessionLifecycle, withSessionScopeLifecycle } from './coordinator.js';
import { parseStatusFilter, type StatusPredicate } from './har-filter.js';
import { redactHeaderCredential, redactUrlCredentials } from './har-redact.js';

type Session = ActiveSessionState;

interface BundleManifest {
  id: string;
  startedAt: string;
  stoppedAt: string;
  duration: number;
  url: string | null;
  shots: Array<{ name: string; path: string }>;
  har: { id: string; path: string; entryCount: number } | null;
  /** Set only when the HAR could not be exported at stop: the failure, and that the live store was kept. */
  harExportError?: string;
  logs: Array<{ name: string; path: string; lines: number }>;
  reports: Array<{ id: string; path: string; url: string; finalUrl: string; preset: 'mobile' | 'desktop'; categories: string[]; lighthouse: string | null; axe: string | null }>;
  other: Array<{ name: string; path: string }>;
  /** `measure snap` artifacts collected from `measure/snaps/{id}/meta.json`. */
  snaps: Array<{ id: string; path: string; url: string | null; viewport: string | null; settled: boolean; capturedAt: string }>;
  /** `motion rec` artifacts collected from `motion/recs/{id}/meta.json`. */
  recs: Array<{ id: string; path: string; action: string | null; frames: number; durationMs: number; state: string; viewportRestored: boolean | null }>;
  /** Finalized network mocks collected from `network/mocks/{id}/meta.json`. */
  mocks?: Array<{ id: string; path: string; completion: string; rules: number; paused: number; matched: number; releasedUnmatched: number }>;
  /** Retry outcomes for viewport obligations retained by failed recorder starts. */
  pendingViewportRestorations: Array<{ recId: string; viewportRestored: boolean | null }>;
}

function isNamedPathEntry(value: unknown): value is { name: string; path: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.name === 'string' && typeof record.path === 'string';
}

/** The one schema check for a persisted `bundle.json` manifest. A manifest is
 * committed once and immutable, so any record failing this shape was written
 * by an incompatible version or corrupted — never something to structurally
 * trust into the renderer. */
function isBundleManifest(value: unknown): value is BundleManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const validHar = record.har === null
    || (!!record.har && typeof record.har === 'object' && !Array.isArray(record.har)
      && typeof (record.har as Record<string, unknown>).id === 'string'
      && typeof (record.har as Record<string, unknown>).path === 'string'
      && typeof (record.har as Record<string, unknown>).entryCount === 'number');
  return (record.harExportError === undefined || typeof record.harExportError === 'string')
    && typeof record.id === 'string'
    && typeof record.startedAt === 'string'
    && typeof record.stoppedAt === 'string'
    && typeof record.duration === 'number'
    && (record.url === null || typeof record.url === 'string')
    && Array.isArray(record.shots) && record.shots.every(isNamedPathEntry)
    && validHar
    && Array.isArray(record.logs) && record.logs.every(item => isNamedPathEntry(item) && typeof (item as unknown as Record<string, unknown>).lines === 'number')
    && Array.isArray(record.reports) && record.reports.every(item => !!item && typeof item === 'object'
      && typeof (item as Record<string, unknown>).id === 'string'
      && typeof (item as Record<string, unknown>).path === 'string'
      && typeof (item as Record<string, unknown>).url === 'string'
      && typeof (item as Record<string, unknown>).finalUrl === 'string'
      && ((item as Record<string, unknown>).preset === 'mobile' || (item as Record<string, unknown>).preset === 'desktop')
      && Array.isArray((item as Record<string, unknown>).categories) && ((item as Record<string, unknown>).categories as unknown[]).every(category => typeof category === 'string')
      && ((item as Record<string, unknown>).lighthouse === null || typeof (item as Record<string, unknown>).lighthouse === 'string')
      && ((item as Record<string, unknown>).axe === null || typeof (item as Record<string, unknown>).axe === 'string'))
    && Array.isArray(record.other) && record.other.every(isNamedPathEntry)
    && Array.isArray(record.snaps) && record.snaps.every(item => !!item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string' && typeof (item as Record<string, unknown>).path === 'string')
    && Array.isArray(record.recs) && record.recs.every(item => !!item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string' && typeof (item as Record<string, unknown>).path === 'string')
    && (record.mocks === undefined || Array.isArray(record.mocks) && record.mocks.every(item => !!item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string' && typeof (item as Record<string, unknown>).path === 'string' && typeof (item as Record<string, unknown>).completion === 'string'))
    && Array.isArray(record.pendingViewportRestorations);
}

/** Reads and VALIDATES one immutable `bundle.json`. The read is contained and
 * no-follow (`readPrivateFile`); ENOENT propagates for callers that treat a
 * missing bundle as "not stopped yet". Unparsable bytes or a schema failure
 * throw a typed `invalid_bundle_manifest` artifact error instead of letting a
 * structurally-trusted cast reach the renderer. */
function readBundleManifest(bundlePath: string): BundleManifest {
  const raw = readPrivateFile(bundlePath).toString('utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw captureError('artifact', 'invalid_bundle_manifest', `bundle manifest at ${bundlePath} is not valid JSON; the record is corrupt and cannot be read as a capture bundle.`, cause);
  }
  if (!isBundleManifest(parsed)) {
    throw captureError('artifact', 'invalid_bundle_manifest', `bundle manifest at ${bundlePath} does not match the capture bundle schema; it was written by an incompatible version or corrupted.`);
  }
  return parsed;
}

/** The bundle-manifest section keys `session view --filter` can address. */
type SectionKey = 'shots' | 'har' | 'logs' | 'reports' | 'snaps' | 'recs' | 'mocks' | 'other';

// The `--filter <name>` query names map onto manifest section keys. Most are
// identical; `measure`/`motion` are the query-facing names for the `snaps`/
// `recs` keys (matching the `measure`/`motion` command branches rather than
// the artifact-file naming), so they get an explicit mapping.
const VIEW_FILTERS: Record<string, SectionKey> = {
  shots: 'shots',
  har: 'har',
  logs: 'logs',
  lighthouse: 'reports',
  measure: 'snaps',
  motion: 'recs',
  mocks: 'mocks',
  other: 'other',
};

/** User-facing label for each manifest section in the unfiltered view. */
const SECTION_LABELS: Record<SectionKey, string> = {
  shots: 'shots',
  har: 'har',
  logs: 'logs',
  reports: 'lighthouse',
  snaps: 'measure',
  recs: 'motion',
  mocks: 'mocks',
  other: 'other',
};

function sessionDir(id: string, artifactRoot = CAPTURE_ROOT): string {
  return path.join(artifactRoot, id);
}

function isSessionStopped(session: Session): boolean {
  return Boolean(session.stoppedAt) || fs.existsSync(path.join(session.dir, 'bundle.json'));
}

/** One-shot artifact session outside an active session — see `createOneshotSession`. */
export interface OneshotSession {
  /** `oneshot-{id}`; also the dir name under `CAPTURE_ROOT`. */
  id: string;
  /** `{CAPTURE_ROOT}/oneshot-{id}` */
  dir: string;
  kind: 'measure' | 'motion' | 'page';
  /** `{dir}/measure/snaps`, `{dir}/motion/recs`, or `{dir}/page`, already created private. */
  artifactsDir: string;
}

/**
 * Creates the ephemeral artifact dir a URL-target `measure`/`motion`/`page`
 * leaf writes into when there is no active session: `oneshot-{id}/measure/snaps`,
 * `oneshot-{id}/motion/recs`, or `oneshot-{id}/page` under `CAPTURE_ROOT`.
 * Holds only the one subtree the caller needs — no HAR, no held bridge, no
 * `.session.json` — and is never registered as the active session. It is not
 * bundled/torn down by `session stop`; it accumulates under `/tmp` the same as
 * any other session dir until the OS reaps `/tmp`.
 */
export function createOneshotSession(kind: 'measure' | 'motion' | 'page', artifactDir?: string): OneshotSession {
  const id = `oneshot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = sessionDir(id, artifactDir === undefined ? CAPTURE_ROOT : registerArtifactRoot(artifactDir));
  const artifactsDir = kind === 'measure'
    ? path.join(dir, 'measure', 'snaps')
    : kind === 'motion'
      ? path.join(dir, 'motion', 'recs')
      : path.join(dir, 'page');
  ensurePrivateDir(artifactsDir);
  return { id, dir, kind, artifactsDir };
}

/** Reads one `measure/snaps/{id}/meta.json` and shapes it into a manifest `snaps[]` entry. */
function readSnapMeta(snapDir: string, fallbackId: string): BundleManifest['snaps'][number] {
  const meta = JSON.parse(fs.readFileSync(path.join(snapDir, 'meta.json'), 'utf-8')) as Partial<SnapMeta>;
  return {
    id: meta.id ?? fallbackId,
    path: snapDir,
    url: meta.url ?? null,
    viewport: meta.viewport ?? null,
    settled: meta.settled ?? false,
    capturedAt: meta.capturedAt ?? '',
  };
}

/** Reads one `motion/recs/{id}/meta.json` and shapes it into a manifest `recs[]` entry. */
function readRecMeta(recDir: string, fallbackId: string): BundleManifest['recs'][number] {
  const meta = JSON.parse(fs.readFileSync(path.join(recDir, 'meta.json'), 'utf-8')) as Partial<RecMeta>;
  return {
    id: meta.id ?? fallbackId,
    path: recDir,
    action: meta.action ?? null,
    frames: meta.frames ?? 0,
    durationMs: meta.durationMs ?? 0,
    state: meta.state ?? 'unknown',
    viewportRestored: typeof meta.viewportRestored === 'boolean' ? meta.viewportRestored : null,
  };
}

/** Collects finalized snapshots under `{session.dir}/measure/snaps/{id}/meta.json`. */
function collectSnaps(dir: string): BundleManifest['snaps'] {
  const snapsRoot = path.join(dir, 'measure', 'snaps');
  if (!fs.existsSync(snapsRoot)) return [];
  return fs.readdirSync(snapsRoot)
    .filter((name) => fs.existsSync(path.join(snapsRoot, name, 'meta.json')))
    .map((name) => readSnapMeta(path.join(snapsRoot, name), name));
}

/** Collects finalized recordings under `{session.dir}/motion/recs/{id}/meta.json`. */
function collectRecs(dir: string): BundleManifest['recs'] {
  const recsRoot = path.join(dir, 'motion', 'recs');
  if (!fs.existsSync(recsRoot)) return [];
  return fs.readdirSync(recsRoot)
    .filter((name) => fs.existsSync(path.join(recsRoot, name, 'meta.json')))
    .map((name) => readRecMeta(path.join(recsRoot, name), name));
}

function collectMocks(dir: string): NonNullable<BundleManifest['mocks']> {
  const mocksRoot = path.join(dir, 'network', 'mocks');
  if (!fs.existsSync(mocksRoot)) return [];
  return fs.readdirSync(mocksRoot).flatMap((name) => {
    const mockDir = path.join(mocksRoot, name);
    const metaPath = path.join(mockDir, 'meta.json');
    if (!fs.existsSync(metaPath)) return [];
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    return [{ id: typeof meta.id === 'string' ? meta.id : name, path: mockDir, completion: typeof meta.completion === 'string' ? meta.completion : 'partial', rules: typeof meta.rules === 'number' ? meta.rules : 0, paused: typeof meta.paused === 'number' ? meta.paused : 0, matched: typeof meta.matched === 'number' ? meta.matched : 0, releasedUnmatched: typeof meta.releasedUnmatched === 'number' ? meta.releasedUnmatched : 0 }];
  });
}

function readLighthouseReportMeta(reportDir: string, fallbackId: string): BundleManifest['reports'][number] {
  const meta = JSON.parse(fs.readFileSync(path.join(reportDir, 'meta.json'), 'utf-8')) as Partial<BundleManifest['reports'][number]>;
  if (typeof meta.url !== 'string' || typeof meta.finalUrl !== 'string' || (meta.preset !== 'mobile' && meta.preset !== 'desktop') || !Array.isArray(meta.categories) || !meta.categories.every(category => typeof category === 'string') || (meta.lighthouse !== null && typeof meta.lighthouse !== 'string') || (meta.axe !== null && typeof meta.axe !== 'string')) {
    throw captureError('artifact', 'invalid_lighthouse_report_metadata', `Lighthouse report metadata at ${reportDir} is invalid.`);
  }
  return { id: typeof meta.id === 'string' ? meta.id : fallbackId, path: reportDir, url: meta.url, finalUrl: meta.finalUrl, preset: meta.preset, categories: meta.categories, lighthouse: meta.lighthouse, axe: meta.axe };
}

function collectLighthouseReports(dir: string): BundleManifest['reports'] {
  const reportsRoot = path.join(dir, 'lighthouse', 'reports');
  if (!fs.existsSync(reportsRoot)) return [];
  return fs.readdirSync(reportsRoot)
    .filter((name) => fs.existsSync(path.join(reportsRoot, name, 'meta.json')))
    .map((name) => readLighthouseReportMeta(path.join(reportsRoot, name), name));
}

function sessionMetaPath(id: string, artifactRoot = CAPTURE_ROOT): string {
  return path.join(sessionDir(id, artifactRoot), '.session.json');
}

/** Outcome of reading one persisted record without failing the caller: either
 * the validated session or the short reason its `.session.json` is unreadable. */
type SessionRead =
  | { ok: true; session: Session }
  | { ok: false; id: string; metaPath: string; reason: string };

/**
 * Reads one record without throwing. A listing is what an agent reaches for
 * precisely when it is working out what state it is in, so one corrupt or
 * legacy-schema record on a shared capture root must not make every other
 * session invisible — `list` renders the reason as its own unreadable row.
 * A missing file is not a read outcome here; only `readSession` (targeted
 * commands) turns that into `unknown_session`.
 */
function tryReadSession(id: string, artifactRoot = CAPTURE_ROOT): SessionRead {
  const metaPath = sessionMetaPath(id, artifactRoot);
  const bad = (reason: string): SessionRead => ({ ok: false, id, metaPath, reason });
  let parsed: unknown;
  try {
    parsed = JSON.parse(readPrivateFile(metaPath).toString('utf-8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    return bad('not valid JSON; the record is corrupt');
  }
  if (!isActiveStateCandidate(parsed)) return bad('does not match the session record schema; written by an incompatible version or corrupted');
  return { ok: true, session: parsed };
}

/**
 * Reads and VALIDATES one persisted `.session.json` for a command that named
 * this session. A missing file throws a typed `unknown_session` precondition
 * error; unparsable bytes or a record failing the shared
 * `isActiveStateCandidate` schema throw a typed `invalid_session_record`
 * artifact error instead of letting a structurally-trusted cast reach the
 * renderer (where a legacy-schema record used to crash `session list`
 * unbranded via `fact` interpolation of undefined fields).
 */
function readSession(id: string): Session {
  const active = getActiveSession();
  if (active?.sessionId === id) return active;
  for (const artifactRoot of registeredArtifactRoots()) {
    const metaPath = sessionMetaPath(id, artifactRoot);
    let read: SessionRead;
    try {
      read = tryReadSession(id, artifactRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!read.ok) throw captureError('artifact', 'invalid_session_record', `session metadata at ${metaPath} ${read.reason}.`);
    return read.session;
  }
  throw captureError('precondition', 'unknown_session', `No capture session found: ${id}`);
}

function generateId(): string {
  return `cap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** A fresh target must acknowledge Page.enable promptly. Target.createTarget
 * already succeeded; waiting a full CDP request timeout here only postpones a
 * failed session start before it can publish or roll back its target. */
export const SESSION_TAB_ATTACH_TIMEOUT_MS = 5_000;

export async function waitForPageLoad(
  client: { waitReady(): Promise<void>; send(method: string, params?: Record<string, unknown>, timeout?: number): Promise<unknown>; on(event: string, handler: (params: unknown) => void): void; },
  timeoutMs: number,
  attachTimeoutMs = SESSION_TAB_ATTACH_TIMEOUT_MS,
): Promise<boolean> {
  await client.waitReady();
  await client.send('Page.enable', {}, attachTimeoutMs);

  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), timeoutMs);
    const done = (timedOut: boolean) => {
      clearTimeout(timer);
      resolve(timedOut);
    };
    client.on('Page.loadEventFired', () => done(false));
    // A page that finished loading before we attached (about:blank, cached
    // instant loads) never fires loadEventFired — check readyState directly.
    client
      .send('Runtime.evaluate', {
        expression: 'document.readyState',
        returnByValue: true,
      })
      .then((r) => {
        const value = (r as { result?: { value?: unknown } } | undefined)?.result?.value;
        if (value === 'complete') done(false);
      })
      .catch(() => {});
  });
}

/** Root-help representation of this branch, assembled by `src/capture.ts`. */
export const COMMAND_BLOCK = `<command name="session">
the work's evidence bundle — \`start\` opens or adopts a tab, records its network traffic (HAR) and external logs, and collects every artifact into one directory; while running, every command auto-targets its tab
use when collecting or reading the traffic, logs, and artifacts of scoped work against one page
</command>`;

const START_USAGE = `capture session start [--url <url> | --target <tab-id>] [--hold] [--viewport <WxH>] [--port <n>] [--artifact-dir <path>] — open or adopt a tab, record HAR, and set the active capture context.

input:
  --url <url>       Absolute URL to open in a fresh tab through CDP's
                    Target.createTarget. If an endpoint, including Electron,
                    rejects Target.createTarget, capture adopts the matching
                    existing page target that answers a screenshot. Conflicts
                    with --target.
  --target <tab-id>  Existing page tab to adopt. Resolves a full target id or
                    an unambiguous prefix of at least four characters at the
                    selected CDP endpoint; start fails if it does not resolve.
                    CDP_TARGET does not select a tab for session start. Conflicts
                    with --url.
  --hold             Hold one CDP browser connection open for the session's
                    lifetime, so browser-level state (permission grants,
                    ServiceWorker enablement) survives across separate commands.
  --viewport <WxH>   Set the tab's real viewport (e.g. 390x844) for the session's lifetime via Emulation.setDeviceMetricsOverride on the held connection, so page exec, clicks and touch all see it. Implies --hold; the override ends when the session stops. Needs --url or --target.
  --port <n>         CDP port to attach to; default is auto-detected across localhost.
  --artifact-dir <path>  Absolute root for this session bundle and every later session-owned artifact.

Output:
  One <session id=… path=… [url=…] [target=… port=…]> block: the session id,
  bundle dir, opened or adopted tab, HAR recording id, and held-bridge pid when
  applicable. --json mirrors the same fields.

effects:
  Creates a private session dir under --artifact-dir when supplied (otherwise the configured capture root), with shots/, starts a HAR recording, opens a
  fresh tab only when --url is supplied or adopts the resolved --target tab,
  optionally holds a CDP bridge, and registers the session as the active capture
  context so subsequent commands auto-target its tab.`;

const STOP_USAGE = `capture session stop <session-id> — finalize a session and write its bundle manifest.

input:
  <session-id>   The session to stop (from \`capture session list\`).

Output:
  One <session-stopped id=… path=…> block: the bundle manifest path plus
  counts (shots, HAR entries, logs, lighthouse reports, measure snaps, motion recs, mocks, other). --json
  mirrors the same fields.

effects:
  Kills log tailers, tears down the held CDP bridge, finalizes any live
  recorder, collects every artifact into bundle.json, and clears the active
  capture context. The HAR is streamed into har.json; if it cannot be exported
  the session is still finalized, bundle.json records the error, and the live
  HAR store is kept.`;

const LIST_USAGE = `capture session list — list active and stopped capture sessions.

input:
  (none)

output:
  One <sessions count=… unreadable=…> block, one row per session: id, status
  (active|stopped), start time, and URL when set. --json mirrors the same rows.
  A record that is corrupt or written by an incompatible version lists as its
  own "<id> — unreadable — <path> — <reason>" row and is excluded from count;
  one bad record never hides the others.

effects:
  None — reads session metadata only.`;

const VIEW_USAGE = `capture session view <session-id> [--filter <section>] — read back a stopped session's bundle manifest.

input:
  <session-id>        A stopped session (from \`capture session list\`).
  --filter <section>  Show only one section: shots, har, logs, lighthouse, measure, motion, mocks, or other. lighthouse -> manifest reports, measure -> manifest snaps, motion -> manifest recs.

Output:
  One <session id=… path=… [filter=…]> block: the manifest sections (shots, har, logs, lighthouse reports, measure snaps, motion recs, mocks, other), or a single section under
  --filter. --json mirrors the same fields.

effects:
  None — reads bundle.json only.`;

/** Default row bound for one `session har` read. A busy page produces
 * thousands of records; an unbounded list buries the row the agent came for.
 * `--limit` overrides it in either direction. */
const DEFAULT_HAR_ROWS = 100;
/** `--full` includes capped body detail, so its unfiltered selection has a lower bound. */
const DEFAULT_FULL_HAR_ROWS = 10;

const HAR_USAGE = `capture session har [<session-id>] — read a session's recorded HTTP traffic as a selection list.

input:
  <session-id>              session to read; defaults to the active session. A
                            running session reads its live accumulating HAR; a
                            stopped one reads the bundled har.json.
  --filter-url <pattern>    substring or regex match on the request URL (matched
                            against the URL as captured, before redaction)
  --body <url> --out <path> write one exact, complete captured response body to
                            the caller-owned file. <url> matches exactly one
                            completed transaction by its captured URL; the result
                            reports its transaction id, byte count, and encoding.
  --filter-status <spec>    exact status (100-599), one-digit class prefix
                            (1-5, e.g. 4 = every 4xx), or ordered range
                            (e.g. 400-499); any other token is invalid_filter.
                            A record with no observed response never matches.
  --filter-method <method>  HTTP method (GET, POST, …)
  --limit <n>               list at most n matching rows; default ${DEFAULT_HAR_ROWS} (${DEFAULT_FULL_HAR_ROWS} with --full)
  --full                    inline full detail (headers, post data, response body — escaped and capped); filters resolve first, then structured responses sort before unstructured records so the bounded selection reaches API-shaped bodies before page assets; identical headers shared by every rendered record are listed once, while differing headers stay with their record; bodies are never inlined without it

output:
  One <session-har id=… path=… source=live|bundle entries=… incomplete=…
  total=… total-incomplete=… [truncated=true]> block listing BOTH populations
  in chronological order by default (or structured responses first under \`--full\`): completed entries (method, status, URL, body
  size, start time, HAR duration, response-end time) and the incomplete
  lifecycle records the recorder retained for requests whose response never
  completed — rendered as "incomplete: <kind>" plus their honest unavailable
  timing state (an out-of-order request clock also names its violation, e.g.
  invalid_clock_order/terminal_before_request). The path attribute is the HAR
  file's absolute path — the full-fidelity pointer, which holds every record
  including the ones this list bounds away. A live HAR file is line-delimited
  JSON (NDJSON): one header record followed by entry batches; read it one line
  at a time. A stopped session's bundled har.json is one ordinary JSON document.
  \`--body\` writes one complete body to
  \`--out\` instead of listing rows; it refuses an ambiguous, absent, or truncated
  body rather than writing a partial result. --json mirrors the same fields.
  Credential-like query parameter values (key, token, secret, signature, auth,
  password, oauth code, …) render as REDACTED; credential-valued headers render
  as redacted · <N> chars. The HAR file keeps the real values. WebSockets opened
  while a command was recording appear as entries with
  _resourceType "websocket" and their frames in _webSocketMessages (capped at
  200 frames/socket, 4KB/frame); sockets opened before recording started are
  not visible.

boundary:
  Reports recorded transactions and does not change responses. For a counterfactual response, use \`capture tab mock start\`.

effects:
  None — reads recorded HAR data only.`;

const LOG_USAGE = `capture session log <path> [--name <label>] [--session <id>] — tail an external log file into a session's logs/ dir.

input:
  <path>          log file to follow (must exist). Any filename is accepted — it
                  is only ever passed to \`tail\` as an argv element, never a shell.
  --name <label>  destination label; default is the source file's basename. One
                  bounded path component: no \`/\`, no \`.\`/\`..\`, no NUL, ≤ ${MAX_LOG_LABEL_BYTES} bytes.
  --session <id>  target session; defaults to the active session

output:
  One <log-tail session=… path=…> block: tailer name, source path, destination
  path, and tailer pid. --json mirrors the same fields.

effects:
  Self-spawns one detached, identity-owned worker (its own process group) that
  runs \`tail -f\` and appends ISO-8601-timestamped lines to the session's
  contained logs/<name>.log. \`session stop\` drains it over its nonce-authenticated
  control socket so its buffered output lands before the bundle is committed;
  the identity-bearing tailer record is registered in the session metadata.`;

function printSessionHelp(): void {
  console.log(`<command name="session" description="the artifact container: records HTTP traffic and bundles artifacts for one page">
<model>An active session with a tab auto-targets it and appends recorded traffic; its finalized bundle remains available for readback.</model>
<subcommand name="start" description="open or adopt a tab and start a session" whenToUse="Use when beginning scoped work against one page and collecting its artifacts."/>
<subcommand name="stop" description="finalize a session bundle" whenToUse="Use when scoped capture is complete and its artifacts must become a bundle."/>
<subcommand name="list" description="active and stopped sessions" whenToUse="Use to find a session to inspect or stop."/>
<subcommand name="view" description="one stopped session's bundle" whenToUse="Use to inspect the artifacts collected by a finalized session."/>
<subcommand name="har" description="recorded HTTP traffic" whenToUse="Use to inspect requests from a running session or a finalized bundle."/>
<subcommand name="log" description="tail an external log into a session" whenToUse="Use to add external process output to a session's bundled artifacts."/>
<subcommand name="collectors" description="what is collecting right now" whenToUse="Use to see live traces, recordings, heap snapshots, and mocks before starting one that would conflict."/>
</command>`);
}

// ============================================================================
// Session Commands
// ============================================================================

/**
 * The external effects `session start` acquires, behind one seam so the
 * transaction's acquisition/rollback ordering is testable with deterministic
 * fakes instead of a real browser. The default (`productionStartWorld`) wires
 * these to the real CDP layer.
 */
export interface SessionStartWorld {
  createHar(dir: string): Promise<string>;
  deleteHar(harId: string): Promise<void>;
  detectCdpPort(): Promise<number | { port: number; app: string; selectionReason: string }>;
  openTab(port: number, url: string): Promise<CDPTarget>;
  findTabById(port: number, targetId: string): Promise<CDPTarget | null>;
  findResponsivePageTabByUrl?(port: number, url: string): Promise<CDPTarget | null>;
  closeTarget(port: number, targetId: string): Promise<void>;
  /** Attach to the freshly-opened tab and wait for load; returns page-load-timed-out. */
  awaitTabReady(target: CDPTarget, url: string): Promise<boolean>;
  startBridge(dir: string, port: number): Promise<{ socketPath: string; pid: number }>;
  stopBridge(pid: number | null, socketPath: string | null): void;
  publishActiveSession(session: Session): Promise<void>;
}

const productionStartWorld: SessionStartWorld = {
  async createHar(dir) {
    return (await createHarRecording(dir)).id;
  },
  deleteHar: deleteHarRecording,
  async detectCdpPort() {
    const { detectCdpEndpoint } = await import('../cdp/detect.js');
    return detectCdpEndpoint();
  },
  async openTab(port, url) {
    const { openTab } = await import('../cdp.js');
    return openTab(port, url);
  },
  async findTabById(port, targetId) {
    const { findTabById } = await import('../cdp/targets.js');
    return findTabById(port, targetId);
  },
  async findResponsivePageTabByUrl(port, url) {
    const { findResponsivePageTabByUrl } = await import('../cdp/targets.js');
    return findResponsivePageTabByUrl(port, url);
  },
  async closeTarget(port, targetId) {
    const { closeTarget } = await import('../cdp/targets.js');
    return closeTarget(port, targetId);
  },
  async awaitTabReady(target, url) {
    if (!target.webSocketDebuggerUrl) {
      throw worldFailure(`capture session start could not attach to ${url}: missing WebSocket debugger URL. Reuse an existing tab with --target.`);
    }
    const { CDPClient } = await import('../cdp.js');
    const client = new CDPClient(target.webSocketDebuggerUrl);
    try {
      try {
        await client.send('Runtime.enable', {}, 5_000);
      } catch (err) {
        throw worldFailure(`capture session start could not attach to ${url}: ${err instanceof Error ? err.message : err}. Reuse an existing tab with --target.`, err);
      }
      try {
        return await waitForPageLoad(client, 10_000);
      } catch (err) {
        throw worldFailure(
          `capture session start could not attach to ${url}: Page.enable failed during its ${SESSION_TAB_ATTACH_TIMEOUT_MS}ms attachment window (${err instanceof Error ? err.message : err}). The CDP endpoint created the tab but cannot drive it; choose another endpoint from \`capture tab list\` and retry with \`--port\`.`,
          err,
        );
      }
    } finally {
      client.close();
    }
  },
  startBridge,
  stopBridge,
  publishActiveSession: setActiveSession,
};

let startWorld: SessionStartWorld = productionStartWorld;

/** Test seam: swap the effect world session start drives; pass nothing to restore production. */
export function __setSessionStartWorld(next?: Partial<SessionStartWorld>): void {
  startWorld = next ? { ...productionStartWorld, ...next } : productionStartWorld;
}

/**
 * Exact leaf positional cardinality, enforced at the leaf boundary BEFORE any
 * filesystem/process/session effect (m7). The CLI validator in
 * `src/cdp/args.ts` rejects the same shapes at the entrypoint; this wall
 * covers the direct-call seam so surplus positionals are never silently
 * ignored. Missing-argument rejection stays with each leaf's existing
 * `missing_argument` check. Returns true when the invocation was rejected.
 */
function rejectSurplusPositionals(parsed: ParsedArgs, leaf: string, max: number, usage: string): boolean {
  const count = parsed.positional.length;
  if (count <= max) return false;
  const expected = max === 0 ? 'exactly 0' : max === 1 ? 'at most 1' : `at most ${max}`;
  emitResult({
    tag: 'error',
    attrs: { command: `session ${leaf}`, code: 'invalid_input' },
    summary: fact`received: ${count} positional argument(s); expected ${expected} — \`${usage}\`.`,
  }, { json: parsed.json });
  process.exitCode = 1;
  return true;
}

/** One acquired resource: a label plus its reverse-order release. */
interface Acquisition {
  label: string;
  release(): Promise<void> | void;
}

/** True when the port's target list still contains this page target. */
async function tabStillListed(port: number, targetId: string): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, 250));
  try {
    const found = await startWorld.findTabById(port, targetId);
    return found !== null && found.type === 'page';
  } catch {
    return false;
  }
}

async function start(parsed: ParsedArgs): Promise<void> {
  if (parsed.help) {
    console.log(START_USAGE);
    return;
  }

  if (rejectSurplusPositionals(parsed, 'start', 0, 'capture session start [--url <url> | --target <tab-id>] [--hold] [--port <n>] [--artifact-dir <path>]')) return;

  return withSessionScopeLifecycle(async () => {
    const active = getActiveSession();
    if (active && !isSessionStopped(active)) {
      emitResult({
        tag: 'error',
        attrs: { command: 'session start', code: 'session_already_active' },
        summary: fact`Session ${active.sessionId} is already live in this capture scope (${activeSessionScopeKey()}); one live session per scope.`,
        followUp: fact`Scopes are per-agent (CRTR_NODE_ID), so this session is yours — a concurrent agent's session never blocks yours. Keep using it (every command auto-targets its tab), or run \`capture session stop ${active.sessionId}\` to start fresh. To drive a different tab without ending it, pass \`--target <target-id>\` from \`capture tab list\`.`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
    }

    const url = parsed.url ?? null;
    const requestedTarget = parsed.target ?? null;
    const viewport = parsed.viewport === undefined ? null : parseViewport(parsed.viewport);
    if (viewport && !url && !requestedTarget) throw invalidInput('--viewport needs a tab: pass --url or --target.', 'missing_argument');
    const hold = parsed.hold === true || viewport !== null;
    const id = generateId();
    const dir = sessionDir(id, parsed.artifactDir === undefined ? CAPTURE_ROOT : registerArtifactRoot(parsed.artifactDir));

    // Every effect below is owned the instant it succeeds and released in exact
    // reverse order if any later step throws. Nothing is committed outside this
    // one transaction, so a failure leaves the scope byte-identical to before.
    const acquired: Acquisition[] = [];
    let harId: string | null = null;
    let target: CDPTarget | null = null;
    let pageLoadTimedOut = false;
    let bridgeSocket: string | null = null;
    let bridgePid: number | null = null;
    let cdpPort: number | null = null;
    let targetWasOpened = false;
    let selectedBrowser: string | null = null;
    let endpointSelectionReason: string | null = null;

    try {
      ensurePrivateDir(path.join(dir, 'shots'));
      acquired.push({ label: 'artifact tree', release: () => removeArtifactTree(dir) });

      harId = await startWorld.createHar(dir);
      const acquiredHarId = harId;
      acquired.push({ label: 'HAR recording', release: () => startWorld.deleteHar(acquiredHarId) });

      if (parsed.port !== undefined) {
        cdpPort = parsed.port;
      } else if (url || requestedTarget || hold) {
        const detected = await startWorld.detectCdpPort();
        cdpPort = typeof detected === 'number' ? detected : detected.port;
        selectedBrowser = typeof detected === 'number' ? null : detected.app;
        endpointSelectionReason = typeof detected === 'number' ? null : detected.selectionReason;
      }

      if (requestedTarget) {
        target = await startWorld.findTabById(cdpPort!, requestedTarget);
        if (!target) {
          throw worldFailure(`No tab found for target "${requestedTarget}" on port ${cdpPort}. Run \`capture tab list --port ${cdpPort}\` to see available tabs.`);
        }
        if (target.type !== 'page') {
          throw worldFailure(`Target "${requestedTarget}" on port ${cdpPort} is ${target.type}, not a page tab. Run \`capture tab list --port ${cdpPort}\` to see available tabs.`);
        }
      }

      if (url) {
        let opened = false;
        try {
          target = await startWorld.openTab(cdpPort!, url);
          opened = true;
          targetWasOpened = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.toLowerCase().includes('not supported')) throw error;
          target = await startWorld.findResponsivePageTabByUrl?.(cdpPort!, url) ?? null;
          if (!target) {
            throw worldFailure(
              `Target.createTarget is unsupported on port ${cdpPort}, and no matching existing page target answered a screenshot. Run \`capture tab list --port ${cdpPort}\` to inspect its targets.`,
              error,
            );
          }
        }
        if (opened) {
          const openedPort = cdpPort!;
          const openedTargetId = target.id;
          acquired.push({ label: 'opened target', release: () => startWorld.closeTarget(openedPort, openedTargetId) });
          pageLoadTimedOut = await startWorld.awaitTabReady(target, url);
          // Some browsers (Arc) acknowledge Target.createTarget and then drop the
          // page. Reporting that tab as the session's target would leave every
          // later command pointing at nothing, so confirm it is still listed.
          if (!await tabStillListed(cdpPort!, target.id)) {
            const lostId = target.id;
            await startWorld.closeTarget(cdpPort!, lostId).catch(() => undefined);
            acquired.pop();
            target = await startWorld.openTab(cdpPort!, url);
            const retryPort = cdpPort!;
            const retryId = target.id;
            acquired.push({ label: 'opened target', release: () => startWorld.closeTarget(retryPort, retryId) });
            pageLoadTimedOut = await startWorld.awaitTabReady(target, url);
            if (!await tabStillListed(cdpPort!, target.id)) {
              throw worldFailure(
                `Port ${cdpPort} drops tabs created over CDP (${retryId} vanished twice). Use \`capture tab open ${url} --port ${cdpPort}\`, then \`capture session start --port ${cdpPort} --target <id>\`.`,
              );
            }
          }
        }
      }

      // Hold a CDP browser connection open for the session's lifetime so
      // browser-level state (permission grants, ServiceWorker enablement)
      // survives across separate `capture` commands instead of reverting the
      // instant each command's own connection closes.
      if (hold) {
        const bridge = await startWorld.startBridge(dir, cdpPort!);
        bridgeSocket = bridge.socketPath;
        bridgePid = bridge.pid;
        acquired.push({ label: 'held bridge', release: () => startWorld.stopBridge(bridgePid, bridgeSocket) });
        if (viewport && target) {
          // The override lives on the bridge's connection, which outlives this command.
          const resp = await sendBridgeRequest(bridge.socketPath, {
            method: 'Emulation.setDeviceMetricsOverride',
            params: { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false },
            targetId: target.id,
          });
          if (!resp.ok) throw worldFailure(`could not set viewport ${parsed.viewport}: ${resp.error ?? 'unknown bridge error'}`);
        }
      }

      const session: Session = {
        sessionId: id,
        dir,
        harId,
        startedAt: new Date().toISOString(),
        stoppedAt: null,
        stopping: false,
        url: target?.url ?? url,
        targetId: target?.id ?? null,
        port: cdpPort,
        stepCount: 0,
        logPids: [],
        bridgeSocket,
        bridgePid,
        ...(viewport && target ? { viewport: { width: viewport.width, height: viewport.height } } : {}),
      };
      // The active index + `.session.json` are published together (last).
      // Its rollback is a scope-owned compare-clear: a no-op unless THIS
      // attempt's publication actually landed.
      acquired.push({ label: 'active publication', release: () => clearActiveSessionIf(id) });
      await startWorld.publishActiveSession(session);
    } catch (primary) {
      await rollbackStart(acquired, parsed, primary);
      return;
    }

    const rows: FactLine[] = [fact`bundle dir: ${dir}`];
    if (target) rows.push(targetWasOpened ? fact`tab ${target.id} opened at ${url}` : fact`tab ${target.id} adopted at ${target.url}`);
    if (cdpPort !== null) rows.push(
      parsed.portSource === 'env'
        ? fact`CDP endpoint on port ${cdpPort} selected from ambient CDP_PORT; --port overrides endpoint selection and --target overrides tab selection.`
        : parsed.port !== undefined
          ? fact`CDP endpoint on port ${cdpPort} selected by explicit --port; --port overrides endpoint selection and --target overrides tab selection.`
          : fact`${selectedBrowser ?? 'CDP endpoint'} on port ${cdpPort} auto-selected because it ${endpointSelectionReason ?? 'was selected by automatic endpoint detection'}; capture-launched browser recency does not affect selection. --port overrides endpoint selection and --target overrides tab selection.`,
    );
    if (pageLoadTimedOut) rows.push(fact`page load timed out after 10000ms; the session stays attached to target ${target?.id ?? ''}`);
    if (harId) rows.push(fact`HAR recording ${harId} — traffic auto-appends while the session is active`);
    if (hold) rows.push(fact`held CDP bridge: pid ${bridgePid ?? 0}`);

    emitResult({
      tag: 'session',
      attrs: { id, path: dir, ...(target?.url ? { url: target.url } : {}), ...(target ? { target: target.id } : {}), ...(cdpPort !== null ? { port: cdpPort } : {}) },
      summary: fact`Session ${id} started; it is now the active capture context.`,
      sections: [lineList(rows)],
      followUp: fact`capture session stop ${id}`,
    }, { json: parsed.json });
  });
}

/**
 * Releases every acquired resource in exact reverse order, then renders the
 * primary start failure. Cleanup failures never replace the primary error —
 * they are aggregated onto it so both survive.
 */
async function rollbackStart(acquired: Acquisition[], parsed: ParsedArgs, primary: unknown): Promise<void> {
  const cleanupFailures: string[] = [];
  for (let i = acquired.length - 1; i >= 0; i -= 1) {
    try {
      await acquired[i].release();
    } catch (error) {
      cleanupFailures.push(`${acquired[i].label}: ${normalizeFailure(error).descriptor.message}`);
    }
  }

  const primaryMessage = normalizeFailure(primary).descriptor.message;
  const summary = cleanupFailures.length === 0
    ? fact`Session could not start: ${primaryMessage}`
    : fact`Session could not start: ${primaryMessage} (rollback also failed: ${cleanupFailures.join('; ')})`;

  emitResult({
    tag: 'error',
    attrs: { command: 'session start', code: 'start_failed' },
    summary,
    followUp: text`Ensure a CDP-enabled browser is running — \`capture tab list\` is the probe.`,
  }, { json: parsed.json });
  process.exitCode = 1;
}

// ============================================================================
// session log — shell-free, contained, identity-owned log tailing (C2)
// ============================================================================

async function logTail(parsed: ParsedArgs): Promise<void> {
  if (parsed.help) {
    console.log(LOG_USAGE);
    return;
  }

  if (rejectSurplusPositionals(parsed, 'log', 1, 'capture session log <path> [--name <label>] [--session <id>]')) return;

  const sourcePath = parsed.positional[0];
  if (!sourcePath) {
    emitResult({
      tag: 'error',
      attrs: { command: 'session log', code: 'missing_argument' },
      summary: fact`received: \`session log\`; expected: \`session log <path> [--name <label>] [--session <id>]\`.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  const source = path.resolve(sourcePath);
  const name = parsed.name ?? path.basename(source, path.extname(source));
  const labelReason = rejectLogLabel(name);
  if (labelReason) {
    const labelHint = parsed.name === undefined && labelReason === `exceeds ${MAX_LOG_LABEL_BYTES} bytes`
      ? ' Pass `--name <short>` to choose a shorter destination label.'
      : '';
    emitResult({
      tag: 'error',
      attrs: { command: 'session log', code: 'invalid_label' },
      summary: fact`invalid destination label (${labelReason}); expected one bounded filename component.${labelHint}`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  // Source symlinks are valid caller selections; the path is passed only as one
  // argv element to `tail` after the worker's `--` option terminator.
  if (!fs.existsSync(source)) {
    emitResult({
      tag: 'error',
      attrs: { command: 'session log', code: 'log_file_not_found' },
      summary: fact`received: ${source}; expected an existing log file to follow.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  let sessionId = parsed.session ?? null;
  if (!sessionId) {
    const active = getActiveSession();
    if (!active) {
      emitResult({
        tag: 'error',
        attrs: { command: 'session log', code: 'no_active_session' },
        summary: fact`received: \`session log\` with no --session and no active session; expected an active session or an explicit --session <id>.`,
        followUp: text`Run \`capture session start\` or pass --session <id> from \`capture session list\`.`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
    }
    sessionId = active.sessionId;
  }

  let session: Session;
  try {
    session = readSession(sessionId);
  } catch {
    emitResult({
      tag: 'error',
      attrs: { command: 'session log', code: 'unknown_session' },
      summary: fact`No capture session found: ${sessionId}.`,
      followUp: text`Run \`capture session list\` to see known sessions.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  // Finalized truth is checked before operation admission, directory creation,
  // descriptor open, process spawn, socket creation, or metadata replacement.
  if (isSessionStopped(session)) {
    emitResult({
      tag: 'error',
      attrs: { command: 'session log', code: 'session_stopped' },
      summary: fact`session ${session.sessionId} is finalized; its bundle is immutable and cannot accept a new log tailer.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  const operation = await admitSessionOperation(session.dir);
  try {
    const result = await withSessionLifecycle(session.dir, async () => startSessionLogTailer({
      sessionDir: session.dir,
      sourcePath: source,
      name,
      register: async record => {
        const current = readSession(session.sessionId);
        await updateSessionState(session.dir, {
          logPids: [...(current.logPids ?? []), record],
        });
      },
      unregister: async record => {
        const current = readSession(session.sessionId);
        await updateSessionState(session.dir, {
          logPids: (current.logPids ?? []).filter(entry => entry.nonce !== record.nonce || entry.pid !== record.pid),
        });
      },
    }));

    emitResult({
      tag: 'log-tail',
      attrs: { session: session.sessionId, path: result.destPath },
      summary: fact`Tailing ${source} into the session logs/ dir.`,
      sections: [lineList([
        fact`name: ${name}`,
        fact`source: ${source}`,
        fact`dest: ${result.destPath}`,
        fact`tailer pid: ${result.pid} — drained at \`session stop\``,
      ])],
    }, { json: parsed.json });
  } catch (error) {
    emitResult(failureResult(error), { json: parsed.json });
    process.exitCode = 1;
  } finally {
    await operation.release();
  }
}

// ============================================================================
// session har — the session-owned HAR read surface (D4)
// ============================================================================

interface HarSource {
  har: HarFile;
  /** Absolute HAR file path — the block's full-fidelity pointer. */
  path: string;
  source: 'live' | 'bundle';
}

/**
 * Locates a session's HAR data: the live accumulating recording while the
 * session runs, the bundled `har.json` once it is stopped. Returns an
 * `unavailable` reason instead of a source when the session has no readable
 * HAR (recording never started, or the file is gone).
 */
async function locateSessionHar(session: Session): Promise<HarSource | { unavailable: string }> {
  const stopped = fs.existsSync(path.join(session.dir, 'bundle.json'));
  if (stopped) {
    const harPath = path.join(session.dir, 'har.json');
    let raw: string;
    try {
      raw = readPrivateFile(harPath).toString('utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { unavailable: 'the stopped session bundled no HAR (recording never started or captured nothing)' };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw captureError('artifact', 'invalid_har_file', `bundled HAR at ${harPath} is not valid JSON; the record is corrupt and cannot be read as a HAR file.`, cause);
    }
    return { har: validateHarFile(parsed, `bundled HAR ${harPath}`), path: harPath, source: 'bundle' };
  }
  if (!session.harId) {
    return { unavailable: 'the running session has no HAR recording (it could not be started with the session)' };
  }
  try {
    const live = await readHarRecording(session.harId);
    return { har: live, path: harFilePath(session.harId), source: 'live' };
  } catch {
    return { unavailable: `the live HAR recording file is missing: ${harFilePath(session.harId)}` };
  }
}

/**
 * The `session har` selection population is BOTH of the HAR file's records:
 * the completed entries under `log.entries` and the incomplete lifecycle
 * records under `incompleteLifecycles`. A request whose lifecycle the recorder
 * could not complete (the page was still in flight at session stop, or Chrome
 * reported clocks out of order) is retained evidence, not lost traffic —
 * rendering only `log.entries` hid it from every read, which is exactly when an
 * agent is looking for the request that did not finish.
 */
type HarSelection = {
  /** Original captured URL — what every filter matches against. */
  url: string;
  method: string;
  /** Response status when one was observed; null when the record has no response. */
  status: number | null;
  startedDateTime: string;
  /** Capture order, the deterministic tie-breaker for equal start times. */
  order: number;
} & (
  | { kind: 'complete'; entry: HAREntry }
  | { kind: 'incomplete'; record: IncompleteLifecycle }
);

/** The response an incomplete record observed before it was cut short, if any. */
function incompleteResponse(record: IncompleteLifecycle): { status: number; headers: Header[] } | null {
  switch (record.kind) {
    case 'stopped_before_terminal':
      return record._capture.response;
    case 'invalid_clock_order':
      return record.response;
    case 'stopped_during_body':
      return record.response;
  }
}

/** The incomplete record's kind, qualified by the clock violation when it has one. */
function incompleteLabel(record: IncompleteLifecycle): string {
  return record.kind === 'invalid_clock_order' ? `${record.kind}/${record.violation}` : record.kind;
}

/**
 * Merges completed entries and incomplete lifecycle records into one
 * chronologically ordered population. Ordering is deterministic for a given
 * HAR file: start time first, then capture order (entries before incomplete
 * records at an identical timestamp).
 */
function buildHarSelection(har: HarFile): HarSelection[] {
  const items: HarSelection[] = [];
  for (const entry of har.log.entries) {
    items.push({
      kind: 'complete',
      entry,
      url: entry.request.url,
      method: entry.request.method,
      status: entry.response.status,
      startedDateTime: entry.startedDateTime,
      order: items.length,
    });
  }
  for (const record of har.incompleteLifecycles) {
    items.push({
      kind: 'incomplete',
      record,
      url: record.request.url,
      method: record.request.method,
      status: incompleteResponse(record)?.status ?? null,
      startedDateTime: record.startedDateTime,
      order: items.length,
    });
  }
  return items.sort((a, b) =>
    a.startedDateTime === b.startedDateTime
      ? a.order - b.order
      : (a.startedDateTime < b.startedDateTime ? -1 : 1),
  );
}

/** Every rendered URL passes through render-time credential redaction; the HAR
 * artifact and the `--filter-url` match target keep the original value. */
function harUrl(url: string): FactLine {
  return data(redactUrlCredentials(url), 300);
}

function responseEndDateTime(
  requestWallTime: number,
  requestMonotonic: number,
  terminalMonotonic: number,
): string | null {
  const end = new Date((requestWallTime + terminalMonotonic - requestMonotonic) * 1000);
  return Number.isNaN(end.getTime()) ? null : end.toISOString();
}

function completedTiming(e: HAREntry): FactLine {
  if ('_resourceType' in e) return fact`WebSocket: ${e._webSocketMessages.length} frame(s) recorded`;
  const { clocks, terminal } = e._capture;
  if (terminal.kind === 'failed') {
    return fact`duration ${e.time} ms — response incomplete: failed`;
  }
  if (terminal.kind === 'redirect' && e.response.status === 0) {
    return fact`duration ${e.time} ms — response incomplete: redirect without HTTP response`;
  }
  const ended = responseEndDateTime(clocks.requestWallTime, clocks.requestMonotonic, clocks.terminalMonotonic);
  return ended === null
    ? fact`duration ${e.time} ms — response end unavailable`
    : fact`duration ${e.time} ms — response ended ${ended}`;
}

function incompleteTiming(record: IncompleteLifecycle): FactLine {
  if (record.kind === 'stopped_during_body') {
    const { requestWallTime, requestMonotonic, terminalMonotonic } = record._capture;
    const duration = (terminalMonotonic - requestMonotonic) * 1000;
    const ended = responseEndDateTime(requestWallTime, requestMonotonic, terminalMonotonic);
    return ended === null
      ? fact`duration ${duration} ms — response end unavailable`
      : fact`duration ${duration} ms — response ended ${ended}`;
  }
  if (record.kind === 'invalid_clock_order') {
    return fact`timing unavailable: ${incompleteLabel(record)}`;
  }
  return text`response incomplete: terminal event never observed`;
}

function harEntryRow(e: HAREntry): FactLine {
  const bodyText = e.response.content?.text;
  const sizePart = typeof bodyText === 'string'
    ? fact`${Buffer.byteLength(bodyText, 'utf-8')} bytes`
    : text`body not captured`;
  return line(
    fact`${e.request.method} ${e.response.status} `,
    harUrl(e.request.url),
    text` — `,
    sizePart,
    fact` — started ${e.startedDateTime} — `,
    completedTiming(e),
  );
}

function harIncompleteRow(record: IncompleteLifecycle): FactLine {
  const response = incompleteResponse(record);
  return line(
    fact`${record.request.method} ${response ? response.status : 'no-response'} `,
    harUrl(record.request.url),
    text` — `,
    fact`incomplete: ${incompleteLabel(record)}`,
    fact` — started ${record.startedDateTime} — `,
    incompleteTiming(record),
  );
}

function harHeader(prefix: 'req' | 'res', header: Header): FactLine {
  return fact`   ${prefix} ${header.name}: ${redactHeaderCredential(header.name, header.value)}`;
}

interface SharedHarHeaders {
  request?: readonly Header[];
  response?: readonly Header[];
}

function headersEqual(left: readonly Header[], right: readonly Header[]): boolean {
  return left.length === right.length && left.every((header, index) => header.name === right[index]?.name && header.value === right[index]?.value);
}

function requestHeaders(item: HarSelection): readonly Header[] {
  return item.kind === 'complete' ? item.entry.request.headers ?? [] : item.record.request.headers ?? [];
}

function responseHeaders(item: HarSelection): readonly Header[] | undefined {
  if (item.kind === 'complete') return item.entry.response.headers ?? [];
  return incompleteResponse(item.record)?.headers;
}

function isStructuredResponse(item: HarSelection): boolean {
  if (item.kind !== 'complete') return false;
  const contentType = responseHeaders(item)?.find((header) => header.name.toLowerCase() === 'content-type')?.value.toLowerCase().split(';', 1)[0]?.trim();
  return contentType === 'application/json' || contentType === 'text/json' || contentType === 'application/x-ndjson' || contentType === 'application/xml' || contentType === 'text/xml' || contentType?.endsWith('+json') === true || contentType?.endsWith('+xml') === true;
}

/** `--full` resolves filters before this ordering, then selects its bounded record set. */
function prioritizeFullHarSelection(items: readonly HarSelection[]): HarSelection[] {
  return [...items].sort((left, right) => Number(isStructuredResponse(right)) - Number(isStructuredResponse(left)));
}

/** Hoist only complete identical header lists shared by every displayed row; every differing value remains next to its record. */
function sharedHarHeaders(shown: readonly HarSelection[]): SharedHarHeaders {
  if (shown.length < 2) return {};
  const request = requestHeaders(shown[0]!);
  const response = responseHeaders(shown[0]!);
  return {
    ...(request.length > 0 && shown.every((item) => headersEqual(request, requestHeaders(item))) ? { request } : {}),
    ...(response && response.length > 0 && shown.every((item) => {
      const candidate = responseHeaders(item);
      return candidate !== undefined && headersEqual(response, candidate);
    }) ? { response } : {}),
  };
}

function sharedHeaderDetail(prefix: 'req' | 'res', headers: readonly Header[], shown: number): FactLine {
  return lineList([
    fact`shared ${prefix === 'req' ? 'request' : 'response'} headers (all ${shown} rendered records):`,
    ...headers.map((header) => harHeader(prefix, header)),
  ]);
}

/** `--full` inline detail for one entry: record-specific headers, post data, and response body — every value escaped and capped through data()/fact. */
function harEntryDetail(e: HAREntry, index: number, shared: SharedHarHeaders): FactLine {
  const rows: FactLine[] = [line(fact`${index + 1}. `, harEntryRow(e))];
  if (!shared.request) {
    for (const h of e.request.headers ?? []) rows.push(harHeader('req', h));
  }
  if (e.request.postData?.text !== undefined) {
    rows.push(fact`   post data: ${capped(e.request.postData.text, 2000)}`);
  }
  if (!shared.response) {
    for (const h of e.response.headers ?? []) rows.push(harHeader('res', h));
  }
  const bodyText = e.response.content?.text;
  rows.push(
    typeof bodyText === 'string'
      ? fact`   body: ${capped(bodyText, 2000)}`
      : text`   body: not captured`,
  );
  return lineList(rows);
}

/** `--full` inline detail for one incomplete lifecycle record: record-specific headers/post data plus the lifecycle provenance. */
function harIncompleteDetail(record: IncompleteLifecycle, index: number, shared: SharedHarHeaders): FactLine {
  const rows: FactLine[] = [line(fact`${index + 1}. `, harIncompleteRow(record))];
  rows.push(fact`   request ${record.requestId} (generation ${record.generation})`);
  if (!shared.request) {
    for (const h of record.request.headers ?? []) rows.push(harHeader('req', h));
  }
  if (record.request.postData?.text !== undefined) {
    rows.push(fact`   post data: ${capped(record.request.postData.text, 2000)}`);
  }
  const response = incompleteResponse(record);
  if (!shared.response) {
    for (const h of response?.headers ?? []) rows.push(harHeader('res', h));
  }
  if (record.kind === 'invalid_clock_order') {
    rows.push(fact`   terminal: ${record.terminal.kind}`);
    if (record.terminal.kind === 'failed') {
      rows.push(fact`   error: ${record.terminal.errorText} (canceled=${String(record.terminal.canceled)})`);
    }
  } else {
    rows.push(text`   terminal: never observed`);
  }
  return lineList(rows);
}

function completeBodyBytes(entry: HttpHAREntry): Buffer | { code: string; message: string } {
  const provenance = entry._capture.body;
  if (provenance.state !== 'captured') {
    return { code: 'body_unavailable', message: `The selected transaction has no captured response body (${provenance.state === 'fetch_failed' ? provenance.error : provenance.reason}).` };
  }
  if (provenance.truncated) {
    return { code: 'body_truncated', message: `The selected transaction retained ${provenance.capturedByteLength} of ${provenance.decodedByteLength} response bytes, so capture cannot export it as a complete body.` };
  }
  const content = entry.response.content.text;
  if (content === undefined) {
    return { code: 'body_unavailable', message: 'The selected transaction claims a captured response body but its HAR content is absent.' };
  }
  return provenance.sourceEncoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8');
}

function exportHarBody(id: string, located: HarSource, parsed: ParsedArgs): boolean {
  if (parsed.body === undefined) return false;
  if (!parsed.out) {
    emitResult({ tag: 'error', attrs: { command: 'session har', code: 'body_out_required' }, summary: fact`--body requires --out <path>; response bytes are written only to a caller-named file.` }, { json: parsed.json });
    process.exitCode = 1;
    return true;
  }
  if (parsed.filterUrl !== undefined || parsed.filterStatus !== undefined || parsed.filterMethod !== undefined || parsed.limit !== undefined || parsed.full) {
    emitResult({ tag: 'error', attrs: { command: 'session har', code: 'body_selection_conflict' }, summary: fact`--body selects one exact captured URL and cannot be combined with --filter-url, --filter-status, --filter-method, --limit, or --full.` }, { json: parsed.json });
    process.exitCode = 1;
    return true;
  }
  const matches = located.har.log.entries.filter((entry): entry is HttpHAREntry => entry.request.url === parsed.body && '_capture' in entry);
  if (matches.length !== 1) {
    const code = matches.length === 0 ? 'body_not_found' : 'body_ambiguous';
    const message = matches.length === 0
      ? line(text`No completed captured transaction has the exact URL `, harUrl(parsed.body), text`.`)
      : line(fact`${matches.length} completed captured transactions have the exact URL `, harUrl(parsed.body), text`; --body requires one recorded transaction.`);
    emitResult({ tag: 'error', attrs: { command: 'session har', code }, summary: message }, { json: parsed.json });
    process.exitCode = 1;
    return true;
  }
  const entry = matches[0]!;
  const bytes = completeBodyBytes(entry);
  if (!(bytes instanceof Buffer)) {
    emitResult({ tag: 'error', attrs: { command: 'session har', code: bytes.code }, summary: fact`${bytes.message}` }, { json: parsed.json });
    process.exitCode = 1;
    return true;
  }
  try {
    fs.writeFileSync(parsed.out, bytes);
  } catch (cause) {
    emitResult({ tag: 'error', attrs: { command: 'session har', code: 'body_write_failed' }, summary: fact`The selected response body was not written to ${parsed.out}: ${cause instanceof Error ? cause.message : String(cause)}` }, { json: parsed.json });
    process.exitCode = 1;
    return true;
  }
  const provenance = entry._capture.body;
  emitResult({
    tag: 'session-har',
    attrs: { id, path: located.path, source: located.source, 'body-path': parsed.out, bytes: bytes.length, encoding: provenance.sourceEncoding, transaction: entry._capture.requestId, generation: entry._capture.generation, status: entry.response.status },
    summary: line(fact`Wrote the complete recorded response body for ${entry.request.method} `, harUrl(entry.request.url), fact` to ${parsed.out}.`),
    sections: [fact`Transaction ${entry._capture.requestId} (generation ${entry._capture.generation}) started ${entry.startedDateTime}; capture recorded ${provenance.capturedByteLength} of ${provenance.decodedByteLength} decoded bytes with ${provenance.sourceEncoding} encoding (truncated=${String(provenance.truncated)}).`],
  }, { json: parsed.json });
  return true;
}

async function har(parsed: ParsedArgs): Promise<void> {
  if (parsed.help) {
    console.log(HAR_USAGE);
    return;
  }

  if (rejectSurplusPositionals(parsed, 'har', 1, 'capture session har [<session-id>] [--filter-status <spec>] …')) return;

  // Leaf-local filter grammar parses BEFORE any session/HAR lookup (M9/A4):
  // an invalid --filter-status wins over an unknown session or a corrupt/
  // missing artifact, and the active-session index is never consulted for it.
  let statusMatch: StatusPredicate | null = null;
  if (parsed.filterStatus !== undefined) {
    try {
      statusMatch = parseStatusFilter(parsed.filterStatus);
    } catch (error) {
      const { descriptor } = normalizeFailure(error);
      emitResult({
        tag: 'error',
        attrs: { command: 'session har', code: descriptor.code },
        summary: fact`${descriptor.message}`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
    }
  }

  let id = parsed.positional[0] ?? null;
  if (!id) {
    const active = getActiveSession();
    if (!active) {
      emitResult({
        tag: 'error',
        attrs: { command: 'session har', code: 'no_active_session' },
        summary: fact`received: \`session har\` with no <session-id> and no active session; expected an active session or an explicit session id.`,
        followUp: text`Run \`capture session list\` to find a session id.`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
    }
    id = active.sessionId;
  }

  let session: Session;
  try {
    session = readSession(id);
  } catch {
    emitResult({
      tag: 'error',
      attrs: { command: 'session har', code: 'unknown_session' },
      summary: fact`No capture session found: ${id}.`,
      followUp: text`Run \`capture session list\` to see known sessions.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  const located = await locateSessionHar(session);
  if ('unavailable' in located) {
    emitResult({
      tag: 'error',
      attrs: { command: 'session har', code: 'har_unavailable' },
      summary: fact`Session ${id} has no readable HAR: ${located.unavailable}.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  if (exportHarBody(id, located, parsed)) return;
  if (parsed.out) {
    emitResult({ tag: 'error', attrs: { command: 'session har', code: 'out_requires_body' }, summary: fact`--out is only available with --body <url>; it names the caller-owned response-body file.` }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  let selection = buildHarSelection(located.har);
  const total = located.har.log.entries.length;
  const totalIncomplete = located.har.incompleteLifecycles.length;
  const filters: string[] = [];

  // Every filter matches the ORIGINAL captured URL/method/status — redaction is
  // applied at render time only, so a `--filter-url` pattern still selects on
  // what the browser actually requested.
  if (parsed.filterUrl) {
    const pattern = parsed.filterUrl;
    let re: RegExp | null = null;
    try { re = new RegExp(pattern, 'i'); } catch { re = null; }
    selection = selection.filter((item) =>
      re ? re.test(item.url) : item.url.toLowerCase().includes(pattern.toLowerCase()),
    );
    filters.push(`url~${pattern}`);
  }
  if (statusMatch) {
    const matches = statusMatch;
    // A record with no observed response cannot satisfy a status filter.
    selection = selection.filter((item) => item.status !== null && matches(item.status));
    filters.push(`status=${parsed.filterStatus}`);
  }
  if (parsed.filterMethod) {
    const m = parsed.filterMethod.toUpperCase();
    selection = selection.filter((item) => item.method.toUpperCase() === m);
    filters.push(`method=${m}`);
  }

  const requestedLimit = typeof parsed.limit === 'number' && parsed.limit > 0 ? parsed.limit : null;
  if (requestedLimit !== null) filters.push(`limit=${requestedLimit}`);
  if (parsed.full) selection = prioritizeFullHarSelection(selection);
  const bound = requestedLimit ?? (parsed.full ? DEFAULT_FULL_HAR_ROWS : DEFAULT_HAR_ROWS);
  const matched = selection.length;
  const shown = selection.slice(0, bound);
  const truncated = matched > shown.length;

  const shownEntries = shown.filter((item) => item.kind === 'complete').length;
  const shownIncomplete = shown.length - shownEntries;

  const filterNote = filters.length > 0 ? ` (${filters.join(', ')})` : '';
  const truncationNote = truncated
    ? ` ${matched - shown.length} further matching rows are not listed — raise the bound with --limit.`
    : '';
  const summary = fact`${shownEntries} of ${total} complete entries and ${shownIncomplete} of ${totalIncomplete} incomplete lifecycle records listed${filterNote}.${truncationNote}`;

  const sections = parsed.full
    ? (() => {
      const shared = sharedHarHeaders(shown);
      return [
        ...(shared.request ? [sharedHeaderDetail('req', shared.request, shown.length)] : []),
        ...(shared.response ? [sharedHeaderDetail('res', shared.response, shown.length)] : []),
        ...shown.map((item, i) => (item.kind === 'complete' ? harEntryDetail(item.entry, i, shared) : harIncompleteDetail(item.record, i, shared))),
      ];
    })()
    : [lineList(shown.map((item, i) => line(
      fact`${i + 1}. `,
      item.kind === 'complete' ? harEntryRow(item.entry) : harIncompleteRow(item.record),
    )))];

  emitResult({
    tag: 'session-har',
    attrs: {
      id,
      path: located.path,
      source: located.source,
      entries: shownEntries,
      incomplete: shownIncomplete,
      total,
      'total-incomplete': totalIncomplete,
      truncated: truncated ? true : undefined,
    },
    summary,
    sections: [
      ...sections,
      fact`Recorded transactions only; this read does not change responses. \`capture tab mock start\` serves a counterfactual response.`,
    ],
  }, { json: parsed.json });
}

function bundleRows(manifest: BundleManifest): FactLine[] {
  return [
    fact`shots: ${manifest.shots.length}`,
    manifest.har
      ? fact`har: ${manifest.har.entryCount} entries — ${manifest.har.path}`
      : manifest.harExportError ? fact`har: export failed — ${manifest.harExportError}` : fact`har: 0 entries`,
    fact`logs: ${manifest.logs.length}`,
    fact`lighthouse reports: ${manifest.reports.length}`,
    fact`measure snaps: ${manifest.snaps.length}`,
    fact`motion recs: ${manifest.recs.length}`,
    fact`mocks: ${manifest.mocks?.length ?? 0}`,
    fact`other: ${manifest.other.length}`,
  ];
}

function emitStoppedFromManifest(id: string, sessionDir: string, manifest: BundleManifest, parsed: ParsedArgs): void {
  emitResult({
    tag: 'session-stopped',
    attrs: { id, path: path.join(sessionDir, 'bundle.json') },
    summary: fact`Session ${id} stopped after ${manifest.duration}ms; bundle manifest written.`,
    sections: [lineList(bundleRows(manifest))],
    followUp: fact`capture session view ${id}`,
  }, { json: parsed.json });
}

async function stop(parsed: ParsedArgs): Promise<void> {
  if (parsed.help) {
    console.log(STOP_USAGE);
    return;
  }

  if (rejectSurplusPositionals(parsed, 'stop', 1, 'capture session stop <session-id>')) return;

  const id = parsed.positional[0];
  if (!id) {
    emitResult({
      tag: 'error',
      attrs: { command: 'session stop', code: 'missing_argument' },
      summary: fact`received: \`session stop\`; expected: \`session stop <session-id>\`.`,
      followUp: text`Run \`capture session list\` to find a session id.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  return withSessionScopeLifecycle(async () => {
    let session: Session;
    try {
      session = readSession(id);
    } catch {
      emitResult({
        tag: 'error',
        attrs: { command: 'session stop', code: 'unknown_session' },
        summary: fact`No capture session found: ${id}.`,
        followUp: text`Run \`capture session list\` to see known sessions.`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
    }

    const stopAdmission = await beginSessionStop(session.dir);
    let committed = false;
    try {
      // A process waiting behind another stop must re-read finalized truth after
      // winning the per-session stop lock. Existing bundles are immutable.
      session = readSession(id);
      const bundlePath = path.join(session.dir, 'bundle.json');
      try {
        const manifest = readBundleManifest(bundlePath);
        // The bundle commit is authoritative even if the committing process
        // died before post-commit cleanup. Complete those idempotent steps
        // without ever replacing the immutable manifest.
        if (session.harId && manifest.har) {
          try { await deleteHarRecording(session.harId); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        await updateSessionState(session.dir, { stoppedAt: manifest.stoppedAt, stopping: false });
        clearActiveSessionIf(id);
        emitStoppedFromManifest(id, session.dir, manifest, parsed);
        committed = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (session.stoppedAt) throw new Error(`finalized session ${id} is missing its immutable bundle`);
      }

      session = await updateSessionState(session.dir, { stopping: true });
      const stoppedAt = new Date().toISOString();
      const startMs = new Date(session.startedAt ?? stoppedAt).getTime();
      const duration = Date.now() - startMs;

      // Drain/terminate every registered log tailer identity-first BEFORE the
      // bundle is committed: a live writer into logs/ would falsify the immutable
      // bundle. A verified-alive tailer that cannot be drained or terminated
      // throws here and fails the stop, preserving the failure.
      await stopSessionLogTailers(session.logPids ?? []);
      if (session.bridgePid || session.bridgeSocket) stopBridge(session.bridgePid, session.bridgeSocket);

      const hostTeardown = await stopAndReapCollectorHostAtSessionStop(session.dir);
      if (hostTeardown.status === 'terminal') {
        throw new Error(`collector host teardown failed: ${hostTeardown.error}`);
      }

      const shotsDir = path.join(session.dir, 'shots');
      const shots = fs.existsSync(shotsDir)
        ? fs.readdirSync(shotsDir).filter(name => name.endsWith('.png') || name.endsWith('.jpg')).map(name => ({ name, path: path.join(shotsDir, name) }))
        : [];

      // A HAR that cannot be exported must not leave the session active: the
      // bundle is still committed, names the failure, and the live store stays
      // on disk as the only copy of the traffic.
      let har: BundleManifest['har'] = null;
      let harExportError: string | undefined;
      if (session.harId) {
        const harPath = path.join(session.dir, 'har.json');
        try {
          const { entryCount } = exportHarRecording(session.harId, harPath);
          har = { id: session.harId, path: harPath, entryCount };
        } catch (error) {
          harExportError = `${error instanceof Error ? error.message : String(error)}; the live HAR store was kept at ${harFilePath(session.harId)}`;
        }
      }

      const logsDir = path.join(session.dir, 'logs');
      const logs = fs.existsSync(logsDir)
        ? fs.readdirSync(logsDir).filter(name => name.endsWith('.log')).map(name => {
            const filePath = path.join(logsDir, name);
            const content = fs.readFileSync(filePath, 'utf-8');
            return { name, path: filePath, lines: content ? content.split('\n').filter(Boolean).length : 0 };
          })
        : [];
      const snaps = collectSnaps(session.dir);
      const recs = collectRecs(session.dir);
      const mocks = collectMocks(session.dir);
      const reports = collectLighthouseReports(session.dir);
      const knownDirs = new Set(['shots', 'logs', 'lighthouse', 'measure', 'motion', 'network', '.har', '.stop.lock', '.operations.lock']);
      const knownFiles = new Set(['.session.json', '.operations.json', 'har.json', 'bundle.json', 'bridge.sock']);
      const other = fs.readdirSync(session.dir)
        .filter(name => !knownDirs.has(name) && !knownFiles.has(name))
        .map(name => ({ name, path: path.join(session.dir, name) }));

      const manifest: BundleManifest = {
        id: session.sessionId,
        startedAt: session.startedAt ?? '',
        stoppedAt,
        duration,
        url: session.url ?? null,
        shots,
        har,
        ...(harExportError === undefined ? {} : { harExportError }),
        logs,
        reports,
        other,
        snaps,
        recs,
        mocks,
        pendingViewportRestorations: [],
      };

      // The immutable bundle is the commit point. Live HAR deletion, stopped
      // metadata, and pointer compare-clear are strictly post-commit.
      writeJsonPrivate(bundlePath, manifest);
      if (har) await deleteHarRecording(har.id);
      await updateSessionState(session.dir, { stoppedAt, stopping: false });
      clearActiveSessionIf(id);
      committed = true;

      const rows = bundleRows(manifest);
      emitResult({
        tag: 'session-stopped',
        attrs: { id, path: bundlePath },
        summary: fact`Session ${id} stopped after ${duration}ms; bundle manifest written.`,
        sections: [lineList(rows)],
        followUp: fact`capture session view ${id}`,
      }, { json: parsed.json });
    } catch (error) {
      try { await updateSessionState(session.dir, { stopping: false }); } catch { /* preserve stop failure */ }
      emitResult({
        tag: 'error',
        attrs: { command: 'session stop', code: 'stop_failed' },
        summary: fact`Session ${id} could not be stopped: ${error instanceof Error ? error.message : String(error)}`,
      }, { json: parsed.json });
      process.exitCode = 1;
    } finally {
      await stopAdmission.finish(committed);
    }
  });
}

function list(parsed: ParsedArgs): void {
  if (parsed.help) {
    console.log(LIST_USAGE);
    return;
  }

  if (rejectSurplusPositionals(parsed, 'list', 0, 'capture session list')) return;

  const reads = registeredArtifactRoots().flatMap((artifactRoot) => fs.existsSync(artifactRoot)
    ? fs.readdirSync(artifactRoot)
        .filter((d) => fs.existsSync(sessionMetaPath(d, artifactRoot)))
        .flatMap((d) => {
          // A record deleted between readdir and read is simply gone, not unreadable.
          try { return [tryReadSession(d, artifactRoot)]; } catch { return []; }
        })
    : []);

  const sessions = reads.flatMap((read) => {
    if (!read.ok) return [];
    const session = read.session;
    const hasBundled = fs.existsSync(path.join(session.dir, 'bundle.json'));
    return [{ id: session.sessionId, startedAt: session.startedAt ?? '', url: session.url ?? null, status: hasBundled ? 'stopped' : 'active' }];
  });
  const unreadable = reads.flatMap((read) => (read.ok ? [] : [read]));

  if (reads.length === 0) {
    emitResult({
      tag: 'sessions',
      attrs: { count: 0 },
      summary: text`No capture sessions.`,
    }, { json: parsed.json });
    return;
  }

  const rows = sessions.map((s) =>
    line(
      fact`${s.id} — ${s.status} — started ${s.startedAt}`,
      s.url ? fact` — ${s.url}` : text``,
    ),
  );
  const unreadableRows = unreadable.map((u) =>
    line(fact`${u.id} — unreadable — ${u.metaPath} — ${u.reason}`),
  );

  emitResult({
    tag: 'sessions',
    attrs: { count: sessions.length, unreadable: unreadable.length },
    sections: [lineList([...rows, ...unreadableRows])],
    ...(unreadable.length > 0
      ? { followUp: text`Unreadable records are corrupt or written by an incompatible version; they are inert. Delete the named .session.json (or its session dir) to drop the row.` }
      : {}),
  }, { json: parsed.json });
}

/** Renders one manifest section into the per-entry rows the view command prints. */
function sectionRows(manifest: BundleManifest, key: SectionKey): FactLine[] {
  switch (key) {
    case 'shots':
      return manifest.shots.map((s) => fact`${s.name} — ${s.path}`);
    case 'har':
      return manifest.har
        ? [fact`har.json — ${manifest.har.entryCount} entries — ${manifest.har.path}`]
        : manifest.harExportError ? [fact`har export failed — ${manifest.harExportError}`] : [];
    case 'logs':
      return manifest.logs.map((l) => fact`${l.name} — ${l.lines} lines — ${l.path}`);
    case 'reports':
      return manifest.reports.map((r) => fact`${r.id} — url ${r.url} — final URL ${r.finalUrl} — ${r.preset} — categories ${r.categories.join(',')} — ${r.path}`);
    case 'snaps':
      return manifest.snaps.map((s) =>
        fact`${s.id} — url ${s.url ?? '(none)'} — viewport ${s.viewport ?? '(none)'} — settled ${String(s.settled)} — ${s.path}`);
    case 'recs':
      return manifest.recs.map((r) =>
        fact`${r.id} — ${r.action ?? '(none)'} — ${r.frames} frames, ${r.durationMs}ms, ${r.state} — ${r.path}`);
    case 'mocks':
      return (manifest.mocks ?? []).map((m) =>
        fact`${m.id} — ${m.completion} — ${m.matched}/${m.paused} matched/paused, ${m.releasedUnmatched} released unmatched — ${m.path}`);
    case 'other':
      return manifest.other.map((o) => fact`${o.name} — ${o.path}`);
  }
}

function view(parsed: ParsedArgs): void {
  if (parsed.help) {
    console.log(VIEW_USAGE);
    return;
  }

  if (rejectSurplusPositionals(parsed, 'view', 1, 'capture session view <session-id> [--filter <section>]')) return;

  const id = parsed.positional[0];
  if (!id) {
    emitResult({
      tag: 'error',
      attrs: { command: 'session view', code: 'missing_argument' },
      summary: fact`received: \`session view\`; expected: \`session view <session-id>\`.`,
      followUp: text`Run \`capture session list\` to find a session id.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  let session: Session;
  try {
    session = readSession(id);
  } catch {
    emitResult({
      tag: 'error',
      attrs: { command: 'session view', code: 'unknown_session' },
      summary: fact`No capture session found: ${id}.`,
      followUp: text`Run \`capture session list\` to see known sessions.`,
    }, { json: parsed.json });
    process.exitCode = 1;
    return;
  }

  const bundlePath = path.join(session.dir, 'bundle.json');
  let manifest: BundleManifest;
  try {
    manifest = readBundleManifest(bundlePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      emitResult({
        tag: 'error',
        attrs: { command: 'session view', code: 'session_not_stopped' },
        summary: fact`Session ${id} has not been stopped; there is no bundle manifest yet.`,
        followUp: fact`capture session stop ${id}`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  if (parsed.filter !== undefined) {
    const key = VIEW_FILTERS[parsed.filter];
    if (!key) {
      emitResult({
        tag: 'error',
        attrs: { command: 'session view', code: 'invalid_filter' },
        summary: fact`received: --filter ${parsed.filter}; expected one of: shots, har, logs, lighthouse, measure, motion, mocks, other.`,
        followUp: text`Re-run \`capture session view <id> --filter <section>\` with a valid section.`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
    }

    const rows = sectionRows(manifest, key);
    emitResult({
      tag: 'session',
      attrs: { id, path: bundlePath, filter: parsed.filter },
      summary: fact`${parsed.filter}: ${rows.length} entries`,
      sections: [lineList(rows)],
    }, { json: parsed.json });
    return;
  }

  const keys: SectionKey[] = ['shots', 'har', 'logs', 'reports', 'snaps', 'recs', 'mocks', 'other'];
  const sections = keys.map((key) => {
    const rows = sectionRows(manifest, key);
    return lineList([
      fact`${SECTION_LABELS[key]}: ${rows.length}`,
      ...rows.map((r) => line(text`  `, r)),
    ]);
  });

  emitResult({
    tag: 'session',
    attrs: { id, path: bundlePath },
    summary: fact`Session ${id}: started ${manifest.startedAt}, stopped ${manifest.stoppedAt}, ${manifest.duration}ms.`,
    sections,
  }, { json: parsed.json });
}

export async function sessionMain(parsed: ParsedArgs, _args: string[]): Promise<void> {
  const leaf = parsed.positional[0];
  const rest: ParsedArgs = { ...parsed, positional: parsed.positional.slice(1) };

  switch (leaf) {
    case 'start': return start(rest);
    case 'stop': return stop(rest);
    case 'list': return list(rest);
    case 'view': return view(rest);
    case 'har': return har(rest);
    case 'log': return logTail(rest);
    case undefined:
      printSessionHelp();
      return;
    default:
      emitResult({
        tag: 'error',
        attrs: { command: 'session', code: 'unknown_subcommand' },
        summary: fact`received: \`session ${leaf}\`; expected one of: start, stop, list, view, har, log.`,
        followUp: text`Run \`capture session -h\` for usage.`,
      }, { json: parsed.json });
      process.exitCode = 1;
      return;
  }
}
