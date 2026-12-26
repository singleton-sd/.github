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
 */
export const printable = (text) =>
  String(text).replace(/[\u0000-\u001f\u007f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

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
