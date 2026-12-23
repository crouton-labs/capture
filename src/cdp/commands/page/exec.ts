/**
 * `page exec <code> | --file <path>` — run arbitrary JavaScript in the tab.
 *
 * A bare expression evaluates directly; a statement body may use top-level
 * `return`/`await` (wrapped in an async IIFE by `buildExecExpression`);
 * leading static imports bundle the forked vault libs before any CDP
 * connection is opened (fail fast). The JSON-serialized return value is
 * rendered inline in the `<exec-result>` block under a generous cap; a
 * result exceeding the cap is additionally written WHOLE to a private
 * artifact file — the active session's `page/` dir when a session exists,
 * else a one-shot artifact dir (`createOneshotSession('page')`), never a
 * loose `/tmp` file — and the block carries that file's absolute path.
 * `--json` mirrors the block with the value at full fidelity. During a live
 * composed recording the CDP routes through the recorder socket unmarked
 * (`Runtime.evaluate` is never a landmark).
 */
import * as fs from 'fs';
import * as path from 'path';
import { type ParsedArgs } from '../../types.js';
import { withPageAction, type SettleFacts } from '../../connection.js';
import { CaptureError } from '../../../errors.js';
import { buildExecExpression } from '../../exec-expression.js';
import { getActiveSession } from '../../../session-context.js';
import { createOneshotSession } from '../../../session/commands.js';
import { writePrivateFile } from '../../../session/artifacts.js';
import { hasImports, bundleExec } from '../../../vault/bundle.js';
import {
  capped,
  data,
  emitResult,
  fact,
  line,
  text,
  type FactLine,
} from '../../../output/render.js';

/** Generous inline cap for the serialized result value: big enough for a
 * typical scrape/query result, still bounded in the prose block. `--json`
 * carries the value uncapped (full fidelity); a result larger than this is
 * also spilled whole to an artifact file. */
const GENEROUS_RESULT_CAP = 4000;

const DEFAULT_SETTLE_MS = 3000;
const DEFAULT_EVALUATION_TIMEOUT_MS = 10_000;
const TERMINATE_TIMEOUT_MS = 2_000;

const USAGE = `capture page exec <code> | --file <path> — run arbitrary JavaScript in the tab: a bare expression evaluates directly; a statement body may use top-level return/await (wrapped in an async IIFE); leading static imports bundle the forked vault libs (dev checkout only)

input:
  <code>           JS source as one argument (exactly one of <code> / --file)
  --file <path>    read the JS source from a file instead of inline
  --settle <ms>    network-settle window after execution so an active session's HAR captures the requests the code triggers (default: ${DEFAULT_SETTLE_MS}; 0 disables); the block reports the measured requested/waited settle
  --timeout <ms>   evaluation deadline (default: ${DEFAULT_EVALUATION_TIMEOUT_MS}); on expiry Capture requests Runtime.terminateExecution and reports whether cancellation completed or the renderer remains blocked
  --target <id>    target a tab explicitly (default: the active session tab, else exactly one available page tab; multiple page tabs require --target or --url)
  --url <pattern>  target the first tab whose URL matches <pattern>
  --artifact-dir <path>  root for a sessionless oversize-result bundle
output:
  <exec-result result-chars=…> — the JSON-serialized return value inline, escaped and capped at ${GENEROUS_RESULT_CAP} chars; a larger result is also written whole to a private artifact file (the active session's page/ dir, else a one-shot artifact dir) whose absolute path appears in the block. --json mirrors the same block with the value at full fidelity.
effects:
  runs the code in the page with full DOM/JS access — whatever the code mutates, it mutates; emulates focus on the tab until the command's connection closes, or until the recording stops when one is live; writes the oversize-result artifact file under --artifact-dir when sessionless and the inline cap is exceeded
boundary:
  the code sees the tab's actual current viewport (window.innerWidth/innerHeight). A --viewport on page shot or measure snap is a transient override cleared when that command returns, so geometry read here does not reflect it; exec takes no viewport flag.`;

// ---------------------------------------------------------------------------
// Test-injectable dependency seam (repo CDP-stub pattern — see
// `test/page-exec.test.ts`).
// ---------------------------------------------------------------------------

export interface PageExecDeps {
  withPageAction: typeof withPageAction;
  getActiveSession: typeof getActiveSession;
  createOneshotSession: typeof createOneshotSession;
}

let deps: PageExecDeps = { withPageAction, getActiveSession, createOneshotSession };

/** Swap the connection/session seams for the CDP-stub tests. */
export function __setPageExecDepsForTest(overrides: Partial<PageExecDeps>): () => void {
  const previous = deps;
  deps = { ...deps, ...overrides };
  return () => { deps = previous; };
}

function emitExecError(parsed: ParsedArgs, code: string, summary: FactLine, followUp?: FactLine): void {
  emitResult(
    { tag: 'error', attrs: { command: 'page exec', code }, summary, followUp },
    { json: parsed.json },
  );
  process.exitCode = 1;
}

/**
 * Writes an over-cap result whole to a private (0600) artifact file: into
 * the active session's `page/` dir when a session exists, else into a fresh
 * one-shot artifact dir. Returns the absolute file path.
 */
function spillWholeResult(payload: string, artifactDir?: string): string {
  const name = `exec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`;
  const session = deps.getActiveSession();
  const filePath = session
    ? path.join(session.dir, 'page', name)
    : path.join(deps.createOneshotSession('page', artifactDir).artifactsDir, name);
  writePrivateFile(filePath, payload);
  return filePath;
}

interface EvalResult {
  result?: { value?: unknown };
  exceptionDetails?: ExceptionDetails;
}

interface ExceptionDetails {
  text?: string;
  exception?: {
    type?: string;
    subtype?: string;
    className?: string;
    value?: unknown;
    description?: string;
    preview?: { properties?: Array<{ name: string; value?: string }>; overflow?: boolean };
  };
}

/**
 * Describes what the page threw. An Error carries its message and stack in
 * `description`; a thrown string, number, or plain object does not, so its
 * value (or its preview's properties) is named instead of falling back to a
 * bare "Object" or "Unknown error".
 */
function describePageException(details: ExceptionDetails): string {
  const exception = details.exception;
  if (!exception) return details.text ?? 'Unknown error';
  if (exception.subtype === 'error' && exception.description) return exception.description;
  if (exception.type === 'undefined') return 'undefined';
  if ('value' in exception) return JSON.stringify(exception.value);
  const properties = exception.preview?.properties;
  if (exception.type === 'object' && properties) {
    const fields = properties.map((p) => `${p.name}: ${p.value ?? '?'}`).join(', ');
    return `${exception.className ?? 'Object'} {${fields}${exception.preview?.overflow ? ', …' : ''}}`;
  }
  return exception.description ?? details.text ?? 'Unknown error';
}

/** The structural client surface the evaluation drives — the
 * subset of `CDPClient` both a direct connection and the recorder-held
 * adapter satisfy. */
interface ExecClient {
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

class ExecDeadlineError extends Error {
  constructor(readonly cancellation: 'completed' | 'blocked', timeoutMs: number, detail: string) {
    super(detail || (cancellation === 'completed'
      ? `Evaluation exceeded ${timeoutMs}ms and Runtime.terminateExecution completed.`
      : `Evaluation exceeded ${timeoutMs}ms and Runtime.terminateExecution did not complete.`));
  }
}

function isRequestTimeout(error: unknown): boolean {
  return error instanceof Error && /CDP request timeout \(\d+ms\): Runtime\.evaluate|collector-host CDP call "Runtime\.evaluate" failed: CDP request timeout/.test(error.message);
}

/** Evaluates the code, terminating it in the page when the deadline passes. */
async function evaluate(client: ExecClient, expression: string, evaluationTimeoutMs: number): Promise<EvalResult> {
  try {
    return (await client.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, evaluationTimeoutMs)) as EvalResult;
  } catch (error) {
    if (!isRequestTimeout(error)) throw error;
    try {
      await client.send('Runtime.terminateExecution', {}, TERMINATE_TIMEOUT_MS);
    } catch {
      throw new ExecDeadlineError('blocked', evaluationTimeoutMs, `Evaluation exceeded ${evaluationTimeoutMs}ms; Runtime.terminateExecution did not complete within ${TERMINATE_TIMEOUT_MS}ms, so the renderer remains blocked until this target navigates or closes.`);
    }
    throw new ExecDeadlineError('completed', evaluationTimeoutMs, `Evaluation exceeded ${evaluationTimeoutMs}ms; Runtime.terminateExecution completed.`);
  }
}

export async function cmdPageExec(parsed: ParsedArgs, _args: string[]): Promise<void> {
  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  let code: string;
  if (parsed.file !== undefined) {
    if (parsed.positional.length > 0) {
      return emitExecError(
        parsed,
        'invalid_input',
        text`received: both inline <code> and --file; expected exactly one source of JS to run.`,
      );
    }
    try {
      code = fs.readFileSync(parsed.file, 'utf-8');
    } catch (err) {
      return emitExecError(
        parsed,
        'file_unreadable',
        fact`received: --file ${parsed.file} which could not be read (${err instanceof Error ? err.message : String(err)}); expected: a readable JS source file.`,
      );
    }
  } else {
    if (parsed.positional.length !== 1 || !parsed.positional[0]) {
      return emitExecError(
        parsed,
        'invalid_input',
        fact`received: ${parsed.positional.length} positional arguments; expected exactly one <code> argument (or --file <path>).`,
      );
    }
    code = parsed.positional[0];
  }

  // Import-driven exec: leading static imports bundle the forked vault libs
  // on the fly (esbuild) BEFORE opening a tab — fail fast, no wasted CDP
  // connection. Plain exec (no imports) skips this entirely.
  let prebuilt: string | undefined;
  if (hasImports(code)) {
    try {
      prebuilt = await bundleExec(code);
    } catch (err) {
      return emitExecError(
        parsed,
        'bundle_failed',
        fact`vault import bundling failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const settle = parsed.settle ?? DEFAULT_SETTLE_MS;
  const evaluationTimeoutMs = parsed.timeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS;

  // A prebuilt bundle is already a complete IIFE returning the user's
  // promise; otherwise buildExecExpression wraps statement bodies. Pure
  // string work — built before any connection is opened.
  const expression = buildExecExpression(code, prebuilt);

  let evalResult: EvalResult;
  let settleFacts: SettleFacts;
  try {
    // connection.ts derives its per-invocation label from parsed.command,
    // which the router leaves as the branch token 'page' — restore the verb
    // so a routed exec is labeled `exec:…`. Runtime.evaluate is never a
    // markable method, so the routed call stays unmarked in events.jsonl.
    const outcome = await deps.withPageAction(
      { ...parsed, command: 'exec' },
      { settleMs: settle },
      (client) => evaluate(client, expression, evaluationTimeoutMs),
    );
    evalResult = outcome.result;
    settleFacts = outcome.settle;
  } catch (err) {
    if (err instanceof ExecDeadlineError) {
      return emitExecError(
        parsed,
        err.cancellation === 'completed' ? 'exec_timeout_cancelled' : 'target_wedged',
        fact`${err.message}`,
      );
    }
    // A typed failure (e.g. `recorder_unavailable` from strict A2 routing,
    // `har_missing`) crosses the boundary
    // unrelabeled — only a genuinely untyped error is the exec-specific
    // `exec_failed`.
    if (err instanceof CaptureError) throw err;
    return emitExecError(
      parsed,
      'exec_failed',
      fact`execution failed: ${err instanceof Error ? err.message : String(err)}`,
      text`Check a CDP-enabled browser is running and a tab is targetable (probe: capture tab list).`,
    );
  }

  if (evalResult.exceptionDetails) {
    const description = describePageException(evalResult.exceptionDetails);
    return emitExecError(
      parsed,
      'exec_exception',
      line(text`the page threw during execution: `, data(capped(description, GENEROUS_RESULT_CAP))),
    );
  }

  const payload = JSON.stringify(evalResult.result?.value) ?? 'undefined';

  let spillPath: string | undefined;
  if (payload.length > GENEROUS_RESULT_CAP) {
    spillPath = spillWholeResult(payload, parsed.artifactDir);
  }

  const inlineCap = parsed.json ? payload.length : GENEROUS_RESULT_CAP;
  const sections: FactLine[] = [line(text`result: `, data(capped(payload, inlineCap)))];
  if (spillPath) {
    sections.push(fact`full result (${payload.length} chars) written whole to ${spillPath}`);
  }
  sections.push(fact`settle: requested ${settleFacts.requestedMs}ms, waited ${settleFacts.waitedMs}ms`);

  emitResult(
    {
      tag: 'exec-result',
      attrs: {
        'result-chars': payload.length,
        'result-file': spillPath,
      },
      sections,
    },
    { json: parsed.json },
  );
}
