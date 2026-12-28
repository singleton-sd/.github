/**
 * Text for GitHub Actions workflow-command lines (::error::, ::warning::,
 * ::notice::, ::group::) and plain log lines (.github#197, #246).
 *
 * The runner reads every stdout and stderr line that starts with `::` as a
 * command. A CR or LF in a quoted input, env value or file would end the
 * message and let the rest start another command such as ::stop-commands::.
 * Node's standard library only: lib-release.mjs runs in a job with a write
 * token and no npm install.
 */
import { randomBytes } from 'node:crypto';

/** A command message: % as %25, CR as %0D, LF as %0A (the runner decodes them). */
export const escapeData = (value) =>
  String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

/** A command property value such as file=: also : as %3A and , as %2C. */
export const escapeProperty = (value) => escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** An error's message, or the thrown value as text. */
export const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Text for a plain log line: control characters escaped, so a newline in a
 * path or message cannot start a line the runner reads as a command (#242).
 * The runner also reads the legacy form `##[name]data` anywhere in a line
 * (.github#299), so `##[` is written `#\u0023[`. A leading `::` is left
 * alone: callers start each plain line with fixed text (.github#247).
 * U+0085, U+2028 and U+2029 are escaped too: the runner does not split on
 * them, but other line readers do (.github#365).
 */
export const printable = (text) =>
  String(text)
    .replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/##\[/g, '#\\u0023[');

/**
 * The workflow commands the runner would run for a log, for tests. A line
 * ends at LF, CR LF or a lone CR. The runner reads `::name ...::data` at the
 * start of a trimmed line, and the legacy `##[name ...]data` anywhere in a
 * line. While `::stop-commands::<token>` is in effect it runs nothing until
 * a line `::<token>::`. Returns the names, with "resume" for that line.
 */
export function runnerCommands(log) {
  const names = [];
  let stopped = null;
  for (const raw of String(log).split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    const name = /^::([^\s:]+)(?: (?:(?!::).)*)?::/.exec(line)?.[1] ?? /##\[([^\]\s]+)(?: [^\]]*)?\]/.exec(line)?.[1];
    if (name === undefined) continue;
    if (stopped !== null) {
      if (name === stopped) {
        names.push('resume');
        stopped = null;
      }
      continue;
    }
    names.push(name);
    if (name === 'stop-commands') stopped = /^::stop-commands::(.*)$/.exec(line)?.[1] ?? /##\[stop-commands\](.*)$/.exec(line)?.[1] ?? '';
  }
  return names;
}

/**
 * Run fn with workflow commands stopped: `::stop-commands::<token>` before,
 * `::<token>::` after, even when fn throws or rejects. For output that holds
 * text nobody checked, such as commit messages (.github#247). The token is
 * fresh random hex, so that text cannot end the stop early. Nothing inside
 * fn may print a command the workflow relies on (it would be ignored).
 * write(line) must go to the same stream as fn's output, so the runner sees
 * the lines in order.
 */
export function withCommandsStopped(write, fn) {
  const token = randomBytes(16).toString('hex');
  const resume = () => write(`::${token}::\n`);
  write(`::stop-commands::${token}\n`);
  let result;
  try {
    result = fn();
  } catch (error) {
    resume();
    throw error;
  }
  if (typeof result?.then === 'function') return Promise.resolve(result).finally(resume);
  resume();
  return result;
}
