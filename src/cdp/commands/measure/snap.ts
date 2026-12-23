import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';

import { type ParsedArgs } from '../../types.js';
import { withConnection } from '../../connection.js';
import { detectCdpPort } from '../../detect.js';
import { closeTarget, openTab } from '../../targets.js';
import { navigateClient } from '../page/navigate.js';
import { isMotionHeldClient } from '../../host/held-client.js';
import { parseViewport, type Viewport } from '../../viewport.js';
import { parseColorScheme, withAppliedColorScheme, type ColorScheme } from '../../color-scheme.js';
import { captureSnapshotSubstrate, COLLECTOR_NAMES, SnapshotCaptureTimeout } from '../../measure/snapshot.js';
import type { CollectorOutcome } from '../../measure/types.js';
import { sanitizeString } from '../../measure/redaction.js';
import { DEFAULT_SETTLE_TIMEOUT_MS } from '../../measure/settle.js';
import { createOneshotSession } from '../../../session/commands.js';
import { getActiveSession, sessionUsesPort } from '../../../session-context.js';
import { removeArtifactTree } from '../../../session/artifacts.js';
import { ArtifactResolutionError, isUrlRef, readMeta, resolveSnapRef, type SnapRef } from '../../../output/artifact.js';
import { captureError, invalidInput } from '../../../errors.js';
import {
  emitResult,
  fact,
  text,
  formatArtifactList,
  renderResult,
  toJsonResult,
  type ArtifactEntry,
  type RenderableResult,
} from '../../../output/render.js';
const USAGE = `capture measure snap [url|snap] — drive the page and write one settled snapshot substrate directory

input:
  [url|snap]                  a URL is loaded fresh before capture: the active session's tab (or the --target tab) is navigated to it, so that tab ends on the URL; with no session and no --target, a new tab is opened on the browser (--port), loaded, captured and closed. A snap id or absolute path re-captures states over that base snapshot. Outside a session a URL writes under a private one-shot session; with an active session, snapshots are written under it and later resolve by snap id
  --freeze-animations         pause CSS/WAAPI animation before capture
  --settle-timeout <ms>       override the default 5000ms settle wait
  --capture-unsettled         write the full substrate despite non-settlement, marking unstable regions
  --skip-collector <name>     leave one collector out entirely (repeatable): ax, styles, queries, animation, layers, media, geometry, hittest, text, forms, focus, scroll, states, pixels. A collector that fails is recorded and skipped; every other collector's substrate is still written
  --pixels                    also write per-element raster crops
  --list-crops                print every crop artifact path (default prints crop count and crops/ directory only)
  --state <state[:selector]>  force a pseudo-state or real control state (repeatable); each supported forced element records target/descendant/following-peer style rows and state image/diff artifacts
  --state-padding <px>        CSS-pixel padding around the target border box in each forced-state diff crop (default 8)
  --viewport <WxH>            temporarily capture at a CSS-pixel viewport (repeatable); exact <positive-safe-int>x<positive-safe-int> grammar with lowercase x and no whitespace
  --color-scheme <dark|light> temporarily capture under this prefers-color-scheme value; cleared afterward
  --artifact-dir <path>      root for this sessionless snapshot bundle; ignored when an active session owns the snapshot
output: <snapshot id=… path=…> — the settled artifact directory (geometry, styles, hit-test, text, forms, animation, ax, queries, focus, scroll, layers; per-element crops with --pixels) every other measure/motion query leaf reads instead of re-driving the browser; --json mirrors
effects: with a URL, navigates the session or --target tab to it (the same navigation \`page navigate\` performs, recorder-routed during a live recording) before capture. Drives the target page to capture; writes one snapshot artifact directory under the active session or, when sessionless, a one-shot bundle under --artifact-dir. --color-scheme transiently applies Emulation.setEmulatedMedia and clears it after capture.`;

interface SnapshotMetaForBase {
  readonly url?: string | null;
}

export interface MeasureSnapCapture {
  readonly id: string;
  readonly dir: string;
  /** A bare ID only resolves while its owning session remains active. */
  readonly queryRef: string;
  readonly base?: SnapRef;
  readonly artifacts: readonly string[];
  readonly listCrops?: boolean;
}

interface ViewportSpec extends Viewport {
  readonly label: string;
}

function generateSnapId(): string {
  return `snap-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

function readArrayCount(filePath: string, field: string): number | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    return Array.isArray(value[field]) ? value[field].length : undefined;
  } catch {
    return undefined;
  }
}

function artifactEntries(dir: string, artifacts: readonly string[], listCrops: boolean): ArtifactEntry[] {
  const entries: ArtifactEntry[] = [];
  const geometryCount = readArrayCount(path.join(dir, 'geometry.json'), 'elements');
  const crops = artifacts.filter((name) => name.startsWith('crops/'));
  for (const name of artifacts) {
    if (!listCrops && name.startsWith('crops/')) continue;
    entries.push({
      name,
      ...(name === 'geometry.json' && geometryCount !== undefined ? { note: `${geometryCount} elements at .elements[]` } : {}),
    });
  }
  if (!listCrops && crops.length) entries.push({ name: 'crops/', note: `${crops.length} crops; pass --list-crops for paths` });
  return entries;
}

interface StateSummaryAffected { readonly relation?: string; readonly selector?: string; readonly style?: { readonly changed?: readonly string[] }; }
interface StateSummaryElement { readonly state?: string; readonly supported?: boolean; readonly style?: { readonly changed?: readonly string[] }; readonly affected?: { readonly elements?: readonly StateSummaryAffected[] }; }

function stateSummary(dir: string): ReturnType<typeof fact> | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, 'states.json'), 'utf8')) as { readonly elements?: readonly StateSummaryElement[] };
    const lines = (value.elements ?? []).filter((element) => element.supported).map((element) => {
      const target = element.style?.changed ?? [];
      const descendants = (element.affected?.elements ?? []).filter((affected) => affected.relation !== 'target' && (affected.style?.changed?.length ?? 0) > 0).map((affected) => `${affected.relation} ${affected.selector ?? '<identity unavailable>'}: ${(affected.style?.changed ?? []).join(', ')}`);
      return `${element.state ?? 'state'} target style changes=${target.length ? target.join(', ') : 'none'}${descendants.length ? `; descendant/peer changes=${descendants.join('; ')}` : ''}`;
    });
    return lines.length ? fact`Forced state measurements: ${lines.join(' | ')}.` : undefined;
  } catch {
    return undefined;
  }
}

type ViewportClient = { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> };

type ViewportOwnership =
  | { readonly owner: 'native' }
  | { readonly owner: 'recorder' }
  | { readonly owner: 'foreign'; readonly reason: 'dpr-matched-no-display' | 'screen-info-unreadable' };

interface ScreenInfo {
  readonly devicePixelRatio?: unknown;
}

/**
 * CDP does not expose device-metrics override state. A recorder-held client is
 * explicitly owned by the recorder; otherwise, compare the page DPR to the
 * browser's actual displays. An emulated DPR that differs from every display
 * is a foreign override, while native browser chrome (outer vs. content size)
 * and native high-DPI displays are not ownership signals. If Chrome cannot
 * provide screen information, leave the target untouched rather than clearing
 * an override we cannot restore.
 *
 * `Emulation.getScreenInfos` is an experimental CDP method; if a future Chrome
 * removes or renames it the read fails and every viewport capture degrades to
 * `screen-info-unreadable` — i.e. all-refuse. That is the safe direction: it
 * never clears an override it cannot restore.
 */
async function viewportOwnership(client: ViewportClient): Promise<ViewportOwnership> {
  if (isMotionHeldClient(client)) return { owner: 'recorder' };
  try {
    const [page, screens] = await Promise.all([
      client.send('Runtime.evaluate', {
        expression: 'window.devicePixelRatio',
        returnByValue: true,
      }) as Promise<{ result?: { value?: unknown } }>,
      client.send('Emulation.getScreenInfos') as Promise<{ screenInfos?: readonly ScreenInfo[] }>,
    ]);
    const dpr = page.result?.value;
    const displays = screens.screenInfos;
    if (typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 && Array.isArray(displays) && displays.length > 0) {
      // A headed browser at page-zoom ≠ 100% multiplies window.devicePixelRatio
      // (display DPR × zoom), so a genuinely native but zoomed target reports a
      // DPR that matches no display and is refused here as foreign. Refusal is
      // the safe direction — it never clobbers an override it cannot restore —
      // and there is no clean CDP getter for the current zoom factor to subtract
      // it back out.
      if (displays.some((screen) => screen.devicePixelRatio === dpr)) return { owner: 'native' };
      return { owner: 'foreign', reason: 'dpr-matched-no-display' };
    }
  } catch {
    // An unreadable target is not evidence that its current override is ours.
  }
  return { owner: 'foreign', reason: 'screen-info-unreadable' };
}

/**
 * Refusal message for a non-native viewport target, stating only what was
 * measured: a recorder-held target, a DPR that matched no display (an override
 * is present but unreadable), or screen info that could not be read at all (no
 * override may exist — the read simply failed).
 */
function viewportRefusal(ownership: Exclude<ViewportOwnership, { owner: 'native' }>): string {
  if (ownership.owner === 'recorder') {
    return '--viewport cannot replace a recorder-owned device-metrics override because CDP cannot read and restore it';
  }
  if (ownership.reason === 'dpr-matched-no-display') {
    return '--viewport cannot replace a foreign-owned device-metrics override because CDP cannot read and restore it';
  }
  return '--viewport cannot confirm device-metrics override ownership because the browser screen information could not be read';
}

export async function withAppliedViewport<T>(client: ViewportClient, viewport: ViewportSpec | undefined, fn: () => Promise<T>): Promise<T> {
  if (!viewport) return fn();
  const ownership = await viewportOwnership(client);
  if (ownership.owner !== 'native') {
    throw captureError('precondition', 'viewport_unavailable', viewportRefusal(ownership));
  }
  let ownsDeviceMetricsOverride = false;
  let primaryFailed = false;
  let primaryError: unknown;
  try {
    // A rejected response does not prove that Chrome rejected the request.
    // Claim cleanup responsibility before awaiting the override request.
    ownsDeviceMetricsOverride = true;
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    return await fn();
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
    throw error;
  } finally {
    if (ownsDeviceMetricsOverride) {
      try {
        await client.send('Emulation.clearDeviceMetricsOverride');
      } catch (cleanupError) {
        if (primaryFailed) {
          throw new AggregateError(
            [primaryError, cleanupError],
            'Viewport capture failed and device-metrics cleanup also failed.',
            { cause: primaryError },
          );
        }
        throw cleanupError;
      }
    }
  }
}

/** One line naming every collector whose substrate is absent or degraded, and what to do about it. */
function collectorNote(incomplete: readonly CollectorOutcome[]) {
  const described = incomplete
    .map((c) => `${sanitizeString(c.name)} (${c.status}${c.requestTimeouts ? `, ${c.requestTimeouts} timed-out request(s)` : ''})`)
    .join(', ');
  const failed = incomplete.some((c) => c.status === 'error' || c.status === 'degraded');
  return fact`collectors incomplete: ${described}. Every other collector's substrate is valid and queryable.${
    failed ? ` Re-run with \`--skip-collector <name>\` to omit one deliberately rather than have it fail.` : ''
  }`;
}

function settledNote(settled: boolean, captured: boolean, settleMs: number, settleTimeoutMs: number, unstableCount: number) {
  if (settled) {
    return fact`Settled after ${settleMs}ms (two consecutive identical captures; DOM quiet ≥300ms).`;
  }
  if (captured) {
    return fact`Captured after ${settleMs}ms despite non-settlement (--capture-unsettled). Full substrate written; ${unstableCount} unstable region(s) marked.`;
  }
  return fact`Page did not settle within ${settleTimeoutMs}ms. No queryable substrate was written; evidence artifacts only (${unstableCount} unstable region(s)).`;
}

/**
 * Captures one snapshot without emitting it. URL-taking query leaves use this
 * seam rather than importing the substrate directly, preserving snap as the
 * sole live-driving primitive.
 */
export async function captureMeasureSnap(parsed: ParsedArgs, targetRef = parsed.positional[0], viewportValue = parsed.viewport, colorSchemeValue = parsed.colorScheme): Promise<MeasureSnapCapture> {
  if (parsed.positional.length > 1) {
    throw invalidInput('measure snap accepts at most one positional URL or snapshot reference');
  }
  if (parsed.settleTimeout !== undefined && (!Number.isFinite(parsed.settleTimeout) || parsed.settleTimeout <= 0)) {
    throw invalidInput('--settle-timeout must be a positive number of milliseconds');
  }
  for (const name of parsed.skipCollector ?? []) {
    if (!COLLECTOR_NAMES.includes(name)) {
      throw invalidInput(`--skip-collector must name a collector: ${COLLECTOR_NAMES.join(', ')} (got ${sanitizeString(name)})`);
    }
  }
  const viewport: ViewportSpec | undefined = viewportValue === undefined
    ? undefined
    : { label: viewportValue, ...parseViewport(viewportValue) };
  const colorScheme = parseColorScheme(colorSchemeValue);

  let base: SnapRef | undefined;
  let baseUrl: string | null = null;
  if (targetRef && !isUrlRef(targetRef)) {
    base = await resolveSnapRef(targetRef);
    baseUrl = readMeta<SnapshotMetaForBase>(base).url ?? null;
  }

  const active = getActiveSession();
  const sessionTab = active && sessionUsesPort(active, parsed.port) ? active.targetId : undefined;
  const snapId = generateSnapId();
  let snapDir: string | undefined;
  let allocatedRoot: string | undefined;

  // A positional URL is loaded into the session's (or --target's) tab, the
  // same way `perf trace <url>` does. With neither, a tab this command opens
  // and closes carries the load. A base snapshot instead re-captures the active
  // tab, or the tab at its recorded URL.
  const navigateTo = targetRef && isUrlRef(targetRef) ? targetRef : undefined;
  const connectionArgs: ParsedArgs = navigateTo
    ? { ...parsed, url: undefined, target: parsed.target ?? sessionTab, viewport: viewport?.label }
    : !parsed.target && !sessionTab && baseUrl
      ? { ...parsed, url: baseUrl, viewport: viewport?.label }
      : { ...parsed, viewport: viewport?.label };
  let ownedTab: { port: number; id: string } | undefined;
  if (navigateTo && !connectionArgs.target && (!active || !sessionUsesPort(active, parsed.port))) {
    const port = parsed.port ?? await detectCdpPort();
    const opened = await openTab(port, 'about:blank');
    ownedTab = { port, id: opened.id };
    connectionArgs.port = port;
    connectionArgs.target = opened.id;
  }

  try {
    let artifacts: readonly string[] = [];
    await withConnection(connectionArgs, async (client, tab) => {
      let snapUrl = tab.url || baseUrl;
      if (navigateTo) {
        await navigateClient(client, navigateTo);
        const href = (await client.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true })) as { result?: { value?: unknown } };
        if (typeof href.result?.value !== 'string') throw new Error(`could not read the tab URL after navigating to ${navigateTo}`);
        snapUrl = href.result.value;
      }
      await withAppliedColorScheme(client, colorScheme, async () => withAppliedViewport(client, viewport, async () => {
        const oneshot = active ? undefined : createOneshotSession('measure', parsed.artifactDir);
        const destination = active ? path.join(active.dir, 'measure', 'snaps') : oneshot!.artifactsDir;
        snapDir = path.join(destination, snapId);
        allocatedRoot = active ? snapDir : oneshot!.dir;
        const result = await captureSnapshotSubstrate({
          target: { client, tabId: tab.id },
          url: snapUrl,
          path: snapDir,
          snapId,
          settleTimeout: parsed.settleTimeout ?? DEFAULT_SETTLE_TIMEOUT_MS,
          freezeAnimations: parsed.freezeAnimations,
          captureUnsettled: parsed.captureUnsettled,
          pixels: parsed.pixels,
          state: parsed.state ?? [],
          viewport: viewport?.label ?? null,
          colorScheme,
          skipCollectors: parsed.skipCollector ?? [],
          ...({ stateDiffPaddingCssPx: parsed.statePadding ?? 8 } as {}),
        });
        artifacts = result.artifacts;
      }));
    }, { settle: 0 });

    if (!snapDir) throw new Error('measure snap did not allocate an artifact directory');
    return { id: snapId, dir: snapDir, queryRef: active ? snapId : snapDir, artifacts, ...(base ? { base } : {}) };
  } catch (err) {
    if (allocatedRoot && !(err instanceof SnapshotCaptureTimeout)) removeArtifactTree(allocatedRoot);
    throw err;
  } finally {
    if (ownedTab) await closeTarget(ownedTab.port, ownedTab.id);
  }
}

function buildSnapshotResult(captured: MeasureSnapCapture): RenderableResult {
  const meta = readMeta<{
    url: string | null;
    viewport: string | null;
    colorScheme?: ColorScheme;
    settled: boolean;
    settleMs: number;
    settleTimeoutMs: number;
    unstableRegionCount: number;
    states: readonly string[];
    collectors?: readonly CollectorOutcome[];
  }>({ kind: 'snap', id: captured.id, dir: captured.dir });
  const incomplete = (meta.collectors ?? []).filter((c) => c.status !== 'ok');
  const elements = readArrayCount(path.join(captured.dir, 'geometry.json'), 'elements');
  const artifacts = artifactEntries(captured.dir, captured.artifacts, Boolean(captured.listCrops));
  const capturedFullSubstrate = fs.existsSync(path.join(captured.dir, 'geometry.json'));
  const stateMeasurement = stateSummary(captured.dir);

  return {
    tag: 'snapshot',
    attestation: {
      kind: 'snapshot',
      id: captured.id,
      path: captured.dir,
      note: settledNote(meta.settled, capturedFullSubstrate, meta.settleMs, meta.settleTimeoutMs, meta.unstableRegionCount),
    },
    attrs: {
      url: meta.url ?? undefined,
      viewport: meta.viewport ?? undefined,
      'color-scheme': meta.colorScheme,
      elements,
      settled: meta.settled,
      'settle-ms': meta.settleMs,
      ...(captured.base ? { base: sanitizeString(captured.base.id) } : {}),
      ...(meta.states.length ? { states: meta.states.length } : {}),
    },
    summary: meta.settled || capturedFullSubstrate
      ? text`Snapshot substrate captured.`
      : text`The evidence snapshot is not queryable because the settledness requirement was not met.`,
    // A collector that did not complete cleanly must be visible in the block,
    // not only in meta.json — its artifact is absent (timeout/error/skipped)
    // or partly built from timed-out reads (degraded), and a caller who reads
    // the remaining substrate as a whole page would be reading a hole.
    ...((incomplete.length || stateMeasurement) ? { sections: [...(incomplete.length ? [collectorNote(incomplete)] : []), ...(stateMeasurement ? [stateMeasurement] : [])] } : {}),
    artifacts: formatArtifactList(artifacts),
    followUp: meta.settled || capturedFullSubstrate
      ? fact`Query snapshot ${captured.id} with \`capture measure check ${captured.queryRef}\`, \`capture measure census --snap ${captured.queryRef} --axis color\`, or \`capture measure map focus ${captured.queryRef}\`.`
      : fact`Re-run with \`--freeze-animations\`, a longer \`--settle-timeout\`, or \`--capture-unsettled\` to choose a queryable capture.`,
  };
}

interface SnapErrorDetails {
  readonly status: string;
  readonly message: string;
  readonly resolution?: ArtifactResolutionError;
  readonly phase?: string;
  readonly method?: string;
  readonly partialPath?: string;
}

function safeErrorDetail(value: unknown): string {
  return sanitizeString(value instanceof Error ? value.message : String(value));
}

export function classifySnapError(err: unknown): SnapErrorDetails {
  if (err instanceof SnapshotCaptureTimeout) {
    return { status: 'snapshot_capture_timeout', message: safeErrorDetail(err), phase: err.phase, method: err.method, partialPath: err.partialPath };
  }
  if (err instanceof ArtifactResolutionError) {
    return { status: 'snapshot_ref_unavailable', message: safeErrorDetail(err), resolution: err };
  }
  const message = safeErrorDetail(err);
  if (message.startsWith('--viewport cannot ')) {
    return { status: 'viewport_unavailable', message };
  }
  if (message.startsWith('measure snap accepts') || message.startsWith('--settle-timeout') || message.startsWith('--viewport') || message.startsWith('--color-scheme')) {
    return { status: 'invalid_input', message };
  }
  if (message.includes('No tab found') || message.includes('Use --target') || message.includes('Tab has no WebSocket debugger URL')) {
    return { status: 'target_unavailable', message };
  }
  if (message.includes('WebSocket') || message.includes('CDP') || message.includes('timeout')) {
    return { status: 'transport_unavailable', message };
  }
  if (message.includes('artifact') || message.includes('capture root')) {
    return { status: 'artifact_unavailable', message };
  }
  return { status: 'capture_failed', message };
}

function cleanupCaptures(captures: readonly MeasureSnapCapture[]): void {
  const roots = new Set<string>();
  for (const capture of captures) {
    const oneShotRoot = path.resolve(capture.dir, '..', '..', '..');
    roots.add(path.basename(oneShotRoot).startsWith('oneshot-') ? oneShotRoot : capture.dir);
  }
  for (const root of roots) removeArtifactTree(root);
}

function errorSections(details: SnapErrorDetails) {
  const sections = [fact`detail: ${details.message}`];
  if (details.resolution) {
    sections.push(
      fact`ref: ${sanitizeString(details.resolution.ref)}`,
      ...details.resolution.searched.map((searched) => fact`searched: ${sanitizeString(searched)}`),
      ...(details.resolution.creatingCommand ? [fact`creating-command: ${sanitizeString(details.resolution.creatingCommand)}`] : []),
    );
  }
  return sections;
}

export async function cmdMeasureSnap(parsed: ParsedArgs, _args: string[]): Promise<void> {
  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  const captures: MeasureSnapCapture[] = [];
  try {
    const viewportValues = parsed.viewports?.length ? parsed.viewports : [parsed.viewport];
    // Validate every repeat before allocating the first private artifact tree.
    const viewports = viewportValues.map((value): ViewportSpec | undefined => {
      if (value === undefined) return undefined;
      return { label: value, ...parseViewport(value) };
    });
    const colorScheme = parseColorScheme(parsed.colorScheme);
    const results = [] as RenderableResult[];
    for (const viewport of viewports) {
      const capture = { ...(await captureMeasureSnap(parsed, parsed.positional[0], viewport?.label, colorScheme)), ...(parsed.listCrops ? { listCrops: true } : {}) };
      captures.push(capture);
      results.push(buildSnapshotResult(capture));
    }
    if (parsed.json && results.length > 1) {
      process.stdout.write(`${JSON.stringify(results.map((result) => toJsonResult(result)), null, 2)}\n`);
      return;
    }
    if (!parsed.json && results.length > 1) {
      process.stdout.write(`${results.map((result) => renderResult(result)).join('\n')}\n`);
      return;
    }
    emitResult(results[0]!, { json: parsed.json });
  } catch (err) {
    cleanupCaptures(captures);
    const classified = classifySnapError(err);
    const result: RenderableResult = {
      tag: 'error',
      attrs: {
        command: 'measure snap',
        status: classified.status,
        ...(classified.phase ? { phase: classified.phase } : {}),
        ...(classified.method ? { method: classified.method } : {}),
        ...(classified.partialPath ? { 'partial-path': classified.partialPath } : {}),
        ...(classified.resolution ? {
          recovery: 'artifact-resolution-error',
          ref: sanitizeString(classified.resolution.ref),
          searched: sanitizeString(classified.resolution.searched.join('\n')),
          'searched-paths': classified.resolution.searched.length,
          'creating-command': classified.resolution.creatingCommand ? sanitizeString(classified.resolution.creatingCommand) : undefined,
        } : {}),
      },
      summary: text`Snapshot capture did not complete.`,
      sections: errorSections(classified),
    };
    emitResult(result, { json: parsed.json });
    process.exitCode = 1;
  }
}
