/**
 * `page touch --events <json>` — dispatch a whole touch gesture (long press,
 * drag, swipe) over one connection, sleeping between points inside this
 * process so the page sees the gesture's own timing, not the gap between CLI calls.
 */
import { type ParsedArgs } from '../../types.js';
import { type LiveClient } from '../../../interact.js';
import { parseTouchEvents } from '../../leaf-grammar.js';
import { emitResult, fact, lineList } from '../../../output/render.js';
import { emitInvalidInput, pageInputDeps } from './click.js';

const USAGE = `capture page touch --events <json> [--settle <ms>] — dispatch one timed touch gesture in a single command

input:
  --events <json>   required JSON array of 1..200 points {"type":"touchStart|touchMove|touchEnd|touchCancel","x":<css px>,"y":<css px>,"at":<ms>}; "at" is milliseconds from the first dispatch, non-decreasing, at most 60000. Coordinates are viewport CSS pixels.
  --settle <ms>     network-settle window after the gesture (default: 1000; 2500 with an active session; 0 disables)
  --target <tabId> | --url <pattern> | --port <n>  tab targeting; defaults to the active session tab
output:
  <touched events=… duration-ms=…> — number of points dispatched and the measured gesture duration
effects:
  brings the tab to front, enables touch emulation on it for the command, sends each point as Input.dispatchTouchEvent at its "at" offset, then disables emulation.`;

export async function cmdPageTouch(parsed: ParsedArgs, _args: string[]): Promise<void> {
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  const events = parseTouchEvents(parsed.events);
  if (events === null) return emitInvalidInput(parsed, 'page touch', fact`received: --events=${parsed.events === undefined ? '(missing)' : 'invalid'}; expected a JSON array of 1..200 touch points with non-decreasing at.`);

  const deps = pageInputDeps();
  const settle = parsed.settle ?? (deps.getActiveSession() === null ? 1000 : 2500);
  const { result } = await deps.withPageAction({ ...parsed, command: 'touch' }, { settleMs: settle }, async (client) => {
    const live = client as unknown as LiveClient;
    // Tabs capture opens are background tabs; Chrome never acks input to a hidden tab.
    await live.send('Page.bringToFront');
    await live.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const started = performance.now();
    try {
      for (const e of events) {
        const wait = e.at - (performance.now() - started);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        await live.send('Input.dispatchTouchEvent', {
          type: e.type,
          touchPoints: e.type === 'touchEnd' || e.type === 'touchCancel' ? [] : [{ x: e.x, y: e.y }],
        });
      }
    } finally {
      await live.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => undefined);
    }
    return { durationMs: performance.now() - started };
  });

  emitResult(
    {
      tag: 'touched',
      attrs: { events: events.length, 'duration-ms': Math.round(result.durationMs) },
      summary: lineList([fact`dispatched ${events.length} touch point(s) over ${Math.round(result.durationMs)}ms`]),
    },
    { json: parsed.json },
  );
}
