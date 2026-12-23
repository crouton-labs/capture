/**
 * Live target resolution + input dispatch — the one substrate every live
 * driving verb (`page click|type|scroll`, `motion rec --do`) drives through.
 *
 * Targeting speaks the shared selector-input grammar
 * (`src/output/selector.ts`'s `parseSelectorInput`) and resolves it against
 * the LIVE page (not collector-stored records), per prefix:
 *
 *   bare string    live CSS query, or an exact accessible-name match when CSS finds none
 *   backend:<id>   identity — the canonical retry key in every resolution failure
 *   ax:<name>      case-insensitive SUBSTRING over live `Accessibility.getFullAXTree` names
 *   axid:<id>      AX node id from the same live fetch
 *   text:<needle>  not accepted by driving verbs — typed rejection naming the accepted prefixes
 *
 * Cardinality contract: driving requires EXACTLY ONE match. Zero or many
 * matches return a {@link ResolutionFailure} carrying the candidate list
 * (role, name, `backendNodeId`) as the recovery payload. This module renders
 * nothing — command leaves own all output; returned facts carry the resolved
 * identity (`backendNodeId`, role, name) and the dispatched coordinates.
 *
 * `ax:`/`axid:` tie-break: a same-name match set that mixes an
 * {@link INTERACTIVE_ROLES} role (e.g. `button`) with non-interactive ones
 * (e.g. `StaticText` — the common shape of a label rendering inside its own
 * button) narrows to the interactive match when that leaves exactly one
 * candidate, because that is the only element the caller can actually drive.
 * A tie among multiple interactive roles (or zero) stays genuinely
 * ambiguous — see {@link preferActionable}.
 *
 * Uses getFullAXTree instead of queryAXTree because queryAXTree hangs on
 * complex pages (7000+ AX nodes) when given the DOM root nodeId.
 */

import { INTERACTIVE_ROLES, readFullAXTree, type FullAXNode } from './cdp/a11y.js';
import { isScrollDestination } from './cdp/leaf-grammar.js';
import { captureError } from './errors.js';
import { parseSelectorInput, type SelectorInputKind } from './output/selector.js';

/**
 * The minimal CDP surface this module drives. `CDPClient` and
 * `MotionHeldClient` satisfy it structurally; `motion rec --do` adapts
 * `RecorderSession.handleCdp` onto it.
 */
export interface LiveClient {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /**
   * Optional marked dispatch — transports that record labeled input
   * landmarks (the motion collector's `mark` mechanism) expose it so a
   * mutating call that is not auto-markable (`Runtime.callFunctionOn` in
   * {@link scrollResolved}) can carry its landmark. When absent, a marked
   * call degrades to a plain `send` (nothing is recording landmarks).
   */
  sendMarked?(method: string, params: Record<string, unknown>, mark: string): Promise<unknown>;
  /**
   * Optional recorder hook — suppresses the landmark on the next focus
   * click's initiating edge so a routed `type --into` lands one landmark on
   * its actual text insertion (see `MotionHeldClient`).
   */
  suppressNextFocusClickMark?(): void;
}

/** Prefixes the live driving verbs accept (`text:` is query-leaf-only). */
export const ACCEPTED_LIVE_PREFIXES = ['css', 'ax:', 'axid:', 'backend:'] as const;

/** How many candidates a zero/many-match failure carries at most. */
const CANDIDATE_LIMIT = 10;

export type LiveTargetKind = Exclude<SelectorInputKind, 'text'>;

export interface ResolvedTarget {
  readonly ok: true;
  /** Which grammar prefix resolved it. */
  readonly kind: LiveTargetKind;
  readonly backendNodeId: number;
  readonly role: string | null;
  readonly name: string | null;
}

/** One zero/many-match recovery candidate — `backendNodeId` is the retry key. */
export interface TargetCandidate {
  readonly backendNodeId: number;
  readonly role: string | null;
  readonly name: string | null;
}

export type ResolutionFailure =
  | {
      readonly ok: false;
      readonly code: 'unsupported-prefix';
      readonly input: string;
      readonly acceptedPrefixes: typeof ACCEPTED_LIVE_PREFIXES;
    }
  | {
      readonly ok: false;
      readonly code: 'invalid-css-selector';
      readonly input: string;
    }
  | {
      readonly ok: false;
      readonly code: 'no-match' | 'ambiguous';
      readonly input: string;
      readonly kind: LiveTargetKind;
      /** Total live matches (`candidates` is capped at {@link CANDIDATE_LIMIT}). */
      readonly matchCount: number;
      readonly candidates: readonly TargetCandidate[];
    };

/** Facts of a dispatched click: resolved identity + click-center coordinates. */
export interface ClickDispatch {
  readonly backendNodeId: number;
  readonly role: string | null;
  readonly name: string | null;
  readonly x: number;
  readonly y: number;
  /** Present when the browser's hit test resolves to another node, or when the caller requests the receiver identity even when it equals the target. */
  readonly hitTestReceiverBackendNodeId?: number;
}

/** Facts of a dispatched scroll: resolved identity + the observed range traversal. */
export interface ScrollDispatch {
  readonly backendNodeId: number;
  readonly role: string | null;
  readonly name: string | null;
  /** The requested destination: `top`, `bottom`, or a pixel offset. */
  readonly to: string;
  /** The container's `scrollTop` before the dispatch. */
  readonly scrollTopBefore: number;
  /** The container's `scrollTop` after the dispatch. */
  readonly scrollTop: number;
  /** The resolved container's maximum vertical scroll offset. */
  readonly maxScrollTop: number;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

// Accessible-name whitespace is presentation-insignificant: browsers may
// preserve label indentation or a trailing space that users never see.
function normalizeAccessibleName(name: string): string {
  return name.replace(/\s+/gu, ' ').trim().toLowerCase();
}

/**
 * Resolves a unified-grammar target string against the live page. Exactly
 * one match resolves; zero/many matches and `text:` targets return a typed
 * {@link ResolutionFailure} for the calling leaf to render.
 */
export async function resolveLiveTarget(
  client: LiveClient,
  input: string,
): Promise<ResolvedTarget | ResolutionFailure> {
  const parsed = parseSelectorInput(input);
  switch (parsed.kind) {
    case 'text':
      return { ok: false, code: 'unsupported-prefix', input, acceptedPrefixes: ACCEPTED_LIVE_PREFIXES };
    case 'backend': {
      const id = parseBackendNodeId(parsed.value);
      if (id === null || !(await isLiveBackendNode(client, id))) {
        return { ok: false, code: 'no-match', input, kind: 'backend', matchCount: 0, candidates: [] };
      }
      const { role, name } = await axIdentityFor(client, id);
      return { ok: true, kind: 'backend', backendNodeId: id, role, name };
    }
    case 'ax': {
      const nodes = await readFullAXTree(client);
      const needle = normalizeAccessibleName(parsed.value);
      const matches = nodes.filter(
        (n) =>
          n.backendDOMNodeId !== undefined &&
          n.name?.value !== undefined &&
          normalizeAccessibleName(n.name.value).includes(needle),
      );
      return settleAxMatches('ax', input, matches);
    }
    case 'axid': {
      const nodes = await readFullAXTree(client);
      const matches = nodes.filter((n) => n.nodeId === parsed.value && n.backendDOMNodeId !== undefined);
      return settleAxMatches('axid', input, matches);
    }
    case 'css':
      return resolveBareTarget(client, input, parsed.value);
  }
}

/**
 * Narrows a same-name match set to its lone {@link INTERACTIVE_ROLES} member
 * when the set mixes interactive and non-interactive roles — e.g. a `button`
 * plus the `StaticText` label rendered inside it, both carrying the same
 * accessible name. Leaves `matches` untouched when zero or more than one
 * interactive role is present, so a genuine tie (two buttons, or no
 * interactive role at all) still surfaces every candidate.
 */
function preferActionable(matches: FullAXNode[]): FullAXNode[] {
  if (matches.length <= 1) return matches;
  const interactive = matches.filter((m) => m.role?.value !== undefined && INTERACTIVE_ROLES.has(m.role.value));
  return interactive.length === 1 ? interactive : matches;
}

function settleAxMatches(
  kind: LiveTargetKind,
  input: string,
  rawMatches: FullAXNode[],
): ResolvedTarget | ResolutionFailure {
  const matches = preferActionable(rawMatches);
  if (matches.length === 1) {
    const m = matches[0];
    return {
      ok: true,
      kind,
      backendNodeId: m.backendDOMNodeId!,
      role: m.role?.value ?? null,
      name: m.name?.value ?? null,
    };
  }
  return {
    ok: false,
    code: matches.length === 0 ? 'no-match' : 'ambiguous',
    input,
    kind,
    matchCount: matches.length,
    candidates: matches.slice(0, CANDIDATE_LIMIT).map((m) => ({
      backendNodeId: m.backendDOMNodeId!,
      role: m.role?.value ?? null,
      name: m.name?.value ?? null,
    })),
  };
}

/**
 * Bare targets preserve CSS behavior when they select one or many elements;
 * when CSS selects none (or rejects the string), an exact accessible-name
 * lookup lets an element name emitted by `page elements` drive directly.
 * `ax:` remains the explicit case-insensitive substring query.
 */
async function resolveBareTarget(
  client: LiveClient,
  input: string,
  selector: string,
): Promise<ResolvedTarget | ResolutionFailure> {
  const css = await resolveLiveCss(client, input, selector);
  // A one-word accessible name is also a valid CSS type selector: `Title` is
  // the <title> element in <head>, which has no layout box. That match cannot
  // be driven, so it must not shadow the accessible name.
  if (css.ok && !(CSS_TYPE_SELECTOR.test(selector) && !(await hasLayoutBox(client, css.backendNodeId)))) return css;
  if (!css.ok && css.code === 'ambiguous') return css;

  const normalized = normalizeAccessibleName(input);
  if (!normalized) return css;
  const matches = (await readFullAXTree(client)).filter(
    (node) =>
      node.backendDOMNodeId !== undefined &&
      node.name?.value !== undefined &&
      normalizeAccessibleName(node.name.value) === normalized,
  );
  const ax = settleAxMatches('ax', input, matches);
  return ax.ok || ax.code === 'ambiguous' ? ax : css;
}

/** A selector that is a single tag name — the only CSS shape an accessible name can collide with. */
const CSS_TYPE_SELECTOR = /^[A-Za-z][A-Za-z0-9-]*$/;

async function hasLayoutBox(client: LiveClient, backendNodeId: number): Promise<boolean> {
  try {
    const response = (await client.send('DOM.getBoxModel', { backendNodeId })) as { model?: { content?: unknown } } | undefined;
    return isContentQuad(response?.model?.content);
  } catch (error) {
    if (isNoLayoutError(error)) return false;
    throw error;
  }
}

/** The renderer's messages for a node with no layout box (`<title>`, `display:none`, detached). */
export function isNoLayoutError(error: unknown): boolean {
  return error instanceof Error && /Node does not have a layout object|Could not compute box model/.test(error.message);
}

function notClickable(backendNodeId: number, detail: string, cause?: unknown): never {
  throw captureError('world', 'target_not_clickable', `Resolved target backend:${backendNodeId} ${detail}`, cause);
}

/**
 * Where to click a content quad: its center when that is inside the viewport,
 * otherwise the center of the part of the quad that is. A tall or wide element
 * (or a fixed one larger than the window) can have its center outside the
 * viewport after scrolling; a mouse event there reaches no element.
 */
function viewportClickPoint(quad: number[], width: number, height: number): { x: number; y: number } | null {
  const points: Array<[number, number]> = [[quad[0], quad[1]], [quad[2], quad[3]], [quad[4], quad[5]], [quad[6], quad[7]]];
  const cx = points.reduce((sum, p) => sum + p[0], 0) / 4;
  const cy = points.reduce((sum, p) => sum + p[1], 0) / 4;
  if (cx >= 0 && cx < width && cy >= 0 && cy < height) return { x: cx, y: cy };
  // Sutherland–Hodgman clip of the (convex) quad against the viewport rectangle.
  const edges: Array<{ inside: (p: [number, number]) => boolean; cut: (a: [number, number], b: [number, number]) => [number, number] }> = [
    { inside: (p) => p[0] >= 0, cut: (a, b) => [0, a[1] + ((b[1] - a[1]) * (0 - a[0])) / (b[0] - a[0])] },
    { inside: (p) => p[0] <= width, cut: (a, b) => [width, a[1] + ((b[1] - a[1]) * (width - a[0])) / (b[0] - a[0])] },
    { inside: (p) => p[1] >= 0, cut: (a, b) => [a[0] + ((b[0] - a[0]) * (0 - a[1])) / (b[1] - a[1]), 0] },
    { inside: (p) => p[1] <= height, cut: (a, b) => [a[0] + ((b[0] - a[0]) * (height - a[1])) / (b[1] - a[1]), height] },
  ];
  let polygon = points;
  for (const edge of edges) {
    const input = polygon;
    polygon = [];
    input.forEach((current, i) => {
      const previous = input[(i + input.length - 1) % input.length];
      if (edge.inside(current)) {
        if (!edge.inside(previous)) polygon.push(edge.cut(previous, current));
        polygon.push(current);
      } else if (edge.inside(previous)) {
        polygon.push(edge.cut(previous, current));
      }
    });
    if (polygon.length === 0) return null;
  }
  if (polygon.length < 3) return null;
  const x = polygon.reduce((sum, p) => sum + p[0], 0) / polygon.length;
  const y = polygon.reduce((sum, p) => sum + p[1], 0) / polygon.length;
  return x >= 0 && x < width && y >= 0 && y < height ? { x, y } : null;
}

async function resolveLiveCss(
  client: LiveClient,
  input: string,
  selector: string,
): Promise<ResolvedTarget | ResolutionFailure> {
  await client.send('DOM.enable');
  const { root } = (await client.send('DOM.getDocument', { depth: 0 })) as { root: { nodeId: number } };
  let nodeIds: number[];
  try {
    ({ nodeIds } = (await client.send('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector,
    })) as { nodeIds: number[] });
  } catch (error) {
    // Chrome reports a malformed CSS selector from this CDP method as the
    // otherwise opaque "DOM Error while querying". The bare grammar is CSS;
    // make the accessible-name retry explicit instead of leaking that error.
    if (error instanceof Error && error.message.includes('DOM Error while querying')) {
      return { ok: false, code: 'invalid-css-selector', input };
    }
    throw error;
  }

  if (nodeIds.length === 1) {
    const backendNodeId = await backendNodeIdFor(client, nodeIds[0]);
    const { role, name } = await axIdentityFor(client, backendNodeId);
    return { ok: true, kind: 'css', backendNodeId, role, name };
  }

  const candidates = await Promise.all(
    nodeIds.slice(0, CANDIDATE_LIMIT).map(async (nodeId): Promise<TargetCandidate> => {
      const backendNodeId = await backendNodeIdFor(client, nodeId);
      const { role, name } = await axIdentityFor(client, backendNodeId);
      return { backendNodeId, role, name };
    }),
  );
  return {
    ok: false,
    code: nodeIds.length === 0 ? 'no-match' : 'ambiguous',
    input,
    kind: 'css',
    matchCount: nodeIds.length,
    candidates,
  };
}

/** The 8-number `[x1,y1 … x4,y4]` content quad a click center derives from. */
function isContentQuad(value: unknown): value is number[] {
  return Array.isArray(value) && value.length >= 8 && value.slice(0, 8).every((n) => typeof n === 'number' && Number.isFinite(n));
}

async function backendNodeIdFor(client: LiveClient, nodeId: number): Promise<number> {
  const { node } = (await client.send('DOM.describeNode', { nodeId })) as { node: { backendNodeId: number } };
  return node.backendNodeId;
}

function parseBackendNodeId(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function isLiveBackendNode(client: LiveClient, backendNodeId: number): Promise<boolean> {
  try {
    const response = await client.send('DOM.describeNode', { backendNodeId, depth: 0 });
    if (response === null || typeof response !== 'object' || Array.isArray(response)) return false;
    const node = (response as { node?: unknown }).node;
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return false;
    return (node as { backendNodeId?: unknown }).backendNodeId === backendNodeId;
  } catch {
    return false;
  }
}

/**
 * Best-effort AX role/name for a live backend node id via a one-shot
 * `Accessibility.getPartialAXTree`. A node with no AX presence still resolves
 * with null enrichment.
 */
async function axIdentityFor(
  client: LiveClient,
  backendNodeId: number,
): Promise<{ role: string | null; name: string | null }> {
  try {
    const { nodes } = (await client.send('Accessibility.getPartialAXTree', {
      backendNodeId,
      fetchRelatives: false,
    })) as { nodes?: FullAXNode[] };
    const node = nodes?.find((n) => n.backendDOMNodeId === backendNodeId) ?? nodes?.[0];
    return { role: node?.role?.value ?? null, name: node?.name?.value ?? null };
  } catch {
    return { role: null, name: null };
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Resolves a live target, scrolls it into view, then resolves it again before
 * dispatching a center-point `Input.dispatchMouseEvent` press/release pair. When the caller supplies
 * `opts.mark` and the transport records landmarks
 * ({@link LiveClient.sendMarked}), the INITIATING PRESS alone carries the
 * label — one logical click is one landmark, never two (the release and every
 * incidental call stay unmarked). Without a marked lane the press degrades to
 * a plain `send` (nothing is recording landmarks).
 */
export async function clickLiveTarget(
  client: LiveClient,
  input: string,
  opts: { mark?: string; inspectHitTest?: boolean; includeHitTestReceiver?: boolean } = {},
): Promise<ClickDispatch | ResolutionFailure> {
  const initial = await resolveLiveTarget(client, input);
  if (!initial.ok) return initial;

  await scrollIntoView(client, initial.backendNodeId);

  const current = await resolveLiveTarget(client, input);
  if (!current.ok) return current;
  return dispatchResolvedClick(client, current, opts);
}

export async function clickResolved(
  client: LiveClient,
  resolved: ResolvedTarget,
  opts: { mark?: string; inspectHitTest?: boolean; includeHitTestReceiver?: boolean } = {},
): Promise<ClickDispatch> {
  await scrollIntoView(client, resolved.backendNodeId);
  return dispatchResolvedClick(client, resolved, opts);
}

async function scrollIntoView(client: LiveClient, backendNodeId: number): Promise<void> {
  try {
    await client.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
  } catch (error) {
    if (isNoLayoutError(error)) notClickable(backendNodeId, 'has no layout box to scroll to (hidden, detached, or not rendered).', error);
    throw error;
  }
}

async function dispatchResolvedClick(
  client: LiveClient,
  resolved: ResolvedTarget,
  opts: { mark?: string; inspectHitTest?: boolean; includeHitTestReceiver?: boolean },
): Promise<ClickDispatch> {
  const { backendNodeId } = resolved;
  let boxResponse: { model?: { content?: unknown } } | undefined;
  try {
    boxResponse = (await client.send('DOM.getBoxModel', { backendNodeId })) as { model?: { content?: unknown } } | undefined;
  } catch (error) {
    if (isNoLayoutError(error)) notClickable(backendNodeId, 'has no layout box to click (hidden, detached, or not rendered).', error);
    throw error;
  }

  // Content quad is [x1,y1, x2,y2, x3,y3, x4,y4] — validated here, once, for
  // every click consumer (page click and motion rec's one-shot alike).
  const quad = boxResponse?.model?.content;
  if (!isContentQuad(quad)) {
    throw captureError(
      'world',
      'target_not_clickable',
      `Resolved target backend:${backendNodeId} has no box model to click.`,
      { method: 'DOM.getBoxModel', response: boxResponse },
    );
  }
  const metrics = (await client.send('Page.getLayoutMetrics')) as { cssVisualViewport?: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } };
  const viewport = metrics.cssVisualViewport;
  if (!viewport || ![viewport.pageX, viewport.pageY, viewport.clientWidth, viewport.clientHeight].every(Number.isFinite)) {
    throw captureError('world', 'malformed_protocol', 'Page.getLayoutMetrics returned no valid CSS visual viewport.', {
      method: 'Page.getLayoutMetrics', response: metrics,
    });
  }
  const point = viewportClickPoint(quad, viewport.clientWidth, viewport.clientHeight);
  if (point === null) {
    notClickable(
      backendNodeId,
      `is outside the ${viewport.clientWidth}x${viewport.clientHeight} viewport after scrolling it into view (a fixed or clipped element the page cannot scroll to).`,
      { method: 'DOM.getBoxModel', response: boxResponse },
    );
  }
  const { x, y } = point;

  const dispatchX = Math.round(x);
  const dispatchY = Math.round(y);
  let hitTestReceiverBackendNodeId: number | undefined;
  if (opts.inspectHitTest) {
    // The box quad and mouse dispatch use viewport coordinates; DOM.getNodeForLocation uses page coordinates.
    let hitTest: { backendNodeId?: unknown };
    try {
      hitTest = (await client.send('DOM.getNodeForLocation', {
        x: Math.round(x + viewport.pageX), y: Math.round(y + viewport.pageY),
      })) as { backendNodeId?: unknown };
    } catch (error) {
      if (error instanceof Error && error.message.includes('No node found at given location')) {
        notClickable(backendNodeId, `has no element at its click point x=${dispatchX} y=${dispatchY}; nothing there can receive the click.`, error);
      }
      throw error;
    }
    if (typeof hitTest.backendNodeId !== 'number' || !Number.isSafeInteger(hitTest.backendNodeId) || hitTest.backendNodeId <= 0) {
      throw captureError(
        'world',
        'malformed_protocol',
        `DOM.getNodeForLocation returned no valid backend node id for the dispatch point of backend:${backendNodeId}.`,
        { method: 'DOM.getNodeForLocation', response: hitTest },
      );
    }
    if (hitTest.backendNodeId !== backendNodeId || opts.includeHitTestReceiver) hitTestReceiverBackendNodeId = hitTest.backendNodeId;
  }

  await presentFrameBeforeInput(client);

  const pressParams = { type: 'mousePressed', x: dispatchX, y: dispatchY, button: 'left', clickCount: 1 };
  if (opts.mark !== undefined && client.sendMarked) {
    await client.sendMarked('Input.dispatchMouseEvent', pressParams, opts.mark);
  } else {
    await client.send('Input.dispatchMouseEvent', pressParams);
  }
  await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dispatchX, y: dispatchY, button: 'left', clickCount: 1 });

  return {
    backendNodeId,
    role: resolved.role,
    name: resolved.name,
    x: dispatchX,
    y: dispatchY,
    ...(hitTestReceiverBackendNodeId === undefined ? {} : { hitTestReceiverBackendNodeId }),
  };
}

/**
 * Makes the renderer produce a frame before mouse input is dispatched. Arc does
 * not paint a tab opened with `Target.createTarget({ background: true })` until
 * something asks for a frame, and until it paints, `Input.dispatchMouseEvent`
 * returns success while delivering no events to the page. A 1x1 clipped capture
 * is the cheapest request that forces that frame. Chrome, which already paints
 * background targets, only pays the capture.
 */
async function presentFrameBeforeInput(client: LiveClient): Promise<void> {
  await client.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 },
  });
}

/** Types text into the currently focused element via CDP `Input.insertText`. */
export async function typeText(client: LiveClient, text: string): Promise<void> {
  await client.send('Input.insertText', { text });
}

/**
 * Clicks a resolved field to focus it, then types text into it. The focus
 * click's landmark is suppressed (a recorder-routed `type` has one
 * command-level landmark: its insertion — the focus click is a
 * prerequisite, not a second action).
 */
export async function focusAndType(
  client: LiveClient,
  resolved: ResolvedTarget,
  text: string,
  opts: { inspectHitTest?: boolean; includeHitTestReceiver?: boolean } = {},
): Promise<ClickDispatch> {
  client.suppressNextFocusClickMark?.();
  const dispatch = await clickResolved(client, resolved, opts);
  // Small delay for focus to settle
  await new Promise((r) => setTimeout(r, 100));
  await typeText(client, text);
  return dispatch;
}

/**
 * Scrolls a resolved container to `top`, `bottom`, or a pixel offset through
 * an instant or native smooth-scroll dispatch — `DOM.resolveNode` +
 * `Runtime.callFunctionOn` with the destination passed as data, never
 * concatenated as code. The call resolves only at `scrollend`, returning the
 * actual final offset. When the caller supplies `opts.mark` and the transport
 * records landmarks ({@link LiveClient.sendMarked}), the one mutating call
 * carries the label — the recorder landmark behavior `motion rec --do scroll:`
 * shares.
 */
export async function scrollResolved(
  client: LiveClient,
  resolved: ResolvedTarget,
  to: string,
  opts: { mark?: string; behavior?: 'instant' | 'smooth' } = {},
): Promise<ScrollDispatch> {
  if (!isScrollDestination(to)) {
    throw captureError(
      'invocation',
      'invalid_scroll_destination',
      `Invalid scroll destination "${to}" — expected top, bottom, or a pixel offset.`,
    );
  }

  const { backendNodeId } = resolved;
  const { object } = (await client.send('DOM.resolveNode', { backendNodeId })) as {
    object?: { objectId?: string };
  };
  const objectId = object?.objectId;
  if (!objectId) {
    throw captureError(
      'world',
      'target_not_scrollable',
      `Could not resolve backend node ${backendNodeId} to a live object for scrolling.`,
    );
  }

  // The runtime object is owned from this line on: every post-resolution exit
  // (success, transport rejection, in-page exception, malformed payload —
  // marked or unmarked) releases it exactly once in the finally below, so a
  // held recorder connection never accumulates leaked handles.
  let primaryFailed = false;
  let primaryError: unknown;
  try {
    const params: Record<string, unknown> = {
      objectId,
      functionDeclaration:
        'function(to, behavior) { const root = this === document.documentElement || this === document.body; const container = root ? document.scrollingElement : this; const before = container.scrollTop; const max = Math.max(0, container.scrollHeight - container.clientHeight); const n = to === "top" ? 0 : to === "bottom" ? container.scrollHeight : Number(to); const top = Math.max(0, Math.min(n, max)); const observed = () => ({ scrollTopBefore: before, scrollTopAfter: container.scrollTop, maxScrollTop: max }); if (before === top || behavior === "instant") { if (root) window.scrollTo({ top, behavior: "instant" }); else this.scrollTo({ top, behavior: "instant" }); return observed(); } return new Promise((resolve) => { const eventTarget = root ? document : this; let done = false; const finish = () => { if (done) return; done = true; clearTimeout(timeout); resolve(observed()); }; const timeout = setTimeout(finish, 5000); eventTarget.addEventListener("scrollend", finish, { once: true }); if (root) window.scrollTo({ top, behavior: "smooth" }); else this.scrollTo({ top, behavior: "smooth" }); }); }',
      arguments: [{ value: to }, { value: opts.behavior ?? 'instant' }],
      awaitPromise: true,
      returnByValue: true,
    };
    const result = (
      opts.mark !== undefined && client.sendMarked
        ? await client.sendMarked('Runtime.callFunctionOn', params, opts.mark)
        : await client.send('Runtime.callFunctionOn', params)
    ) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } } | undefined;

    if (result?.exceptionDetails) {
      throw captureError(
        'world',
        'scroll_dispatch_failed',
        `Scroll dispatch threw in-page: ${result.exceptionDetails.text ?? 'unknown error'}.`,
      );
    }
    const observed = result?.result?.value as { scrollTopBefore?: unknown; scrollTopAfter?: unknown; maxScrollTop?: unknown } | undefined;
    if (typeof observed?.scrollTopBefore !== 'number' || typeof observed.scrollTopAfter !== 'number' || typeof observed.maxScrollTop !== 'number') {
      throw captureError('world', 'malformed_protocol', 'Scroll did not return a valid traversed-range payload.', {
        method: 'Runtime.callFunctionOn',
        response: result,
      });
    }

    return { backendNodeId, role: resolved.role, name: resolved.name, to, scrollTopBefore: observed.scrollTopBefore, scrollTop: observed.scrollTopAfter, maxScrollTop: observed.maxScrollTop };
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
    throw error;
  } finally {
    // Release is incidental cleanup, never a landmark — always the plain lane.
    try {
      await client.send('Runtime.releaseObject', { objectId });
    } catch (error) {
      const cleanupError = captureError(
        'cleanup',
        'scroll_object_release_failed',
        `Runtime.releaseObject failed for the scroll container object of backend node ${backendNodeId}.`,
        error,
      );
      if (primaryFailed) {
        throw new AggregateError(
          [primaryError, cleanupError],
          'Scroll dispatch failed and runtime-object release also failed.',
          { cause: primaryError },
        );
      }
      throw cleanupError;
    }
  }
}
