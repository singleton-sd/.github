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
 * start of a line after leading whitespace and, when that is not a command
 * it knows, the legacy `##[name ...]data` anywhere in a line. While
 * `::stop-commands::<token>` is in effect it runs nothing until a line
 * `::<token>::`. Returns the names, with "resume" for that line.
 *
 * It follows the runner (.NET), not JavaScript (.github#389):
 * - U+2028 and U+2029 are ordinary characters inside a line ([^], not `.`);
 * - only leading whitespace is trimmed, by .NET's set: it holds U+0085 and
 *   not U+FEFF, where String.prototype.trim is the reverse;
 * - a name is the text up to the first space, matched ignoring case; a name
 *   the runner does not know makes it try the legacy form on that line;
 * - the token is the command's data, with properties allowed; an empty
 *   token, a command name or pause-logging stops nothing.
 * Where the runner's rule is not certain, it errs towards more commands, so
 * a test can fail falsely but not pass falsely:
 * - an unknown name that looks like a command is still reported;
 * - .NET's culture-aware StartsWith and IndexOf may skip ignorable code
 *   points (format characters such as U+FEFF and U+200B, and NUL), so each
 *   line is also read with them removed;
 * - names and tokens match under both lower- and upper-case folds (.NET
 *   folds to upper, so U+017F matches S); a resume matches the token raw
 *   or unescaped;
 * - a stop starts only on a literal `stop-commands`, on a line with no
 *   ignorable code points, and a token that no fold makes a command name,
 *   because a stop hides what follows.
 */
const NET_LEADING_SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
const IGNORABLE = /[\p{Cf}\u0000]/gu;
const KNOWN_COMMANDS = [
  'add-mask', 'add-matcher', 'add-path', 'debug', 'echo', 'endgroup', 'error', 'group', 'internal-set-repo-path',
  'notice', 'remove-matcher', 'save-state', 'set-env', 'set-output', 'stop-commands', 'warning',
];
const folds = (text) => [text, text.toLowerCase(), text.toUpperCase()];
const FOLDED_KNOWN = new Set(KNOWN_COMMANDS.flatMap((name) => folds(name)));
/** Known to the runner under some fold: for refusing a token (stops less). */
const maybeKnown = (name) => folds(name).some((f) => FOLDED_KNOWN.has(f));
/**
 * Certainly known, under ASCII case folding only: only then is the legacy
 * form skipped (reports more). JavaScript's toLowerCase maps U+212A
 * (Kelvin) to k, where .NET's upper fold leaves it.
 */
const surelyKnown = (name) => KNOWN_COMMANDS.includes(name.replace(/[A-Z]/g, (c) => c.toLowerCase()));
const unescapeV2 = (s) => s.replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%25/g, '%');
const unescapeLegacy = (s) => unescapeV2(s.replace(/%3B/g, ';').replace(/%5D/g, ']'));
function v2Command(line) {
  const m = /^::((?:(?!::)[^])*)::([^]*)$/.exec(line);
  return m && { name: m[1].split(' ')[0], data: m[2], unescape: unescapeV2 };
}
function legacyCommand(line) {
  const m = /##\[([^\]]*)\]([^]*)$/.exec(line);
  return m && { name: m[1].split(' ')[0], data: m[2], unescape: unescapeLegacy };
}
const looksLikeCommand = (name) => /^[^\s:]+$/.test(name);
/** The commands a line may hold: the V2 form, or the legacy one when V2 is not surely known. */
function lineCommands(line) {
  const v2 = v2Command(line);
  const legacy = legacyCommand(line);
  const found = [];
  if (v2 !== null && looksLikeCommand(v2.name)) found.push(v2);
  if ((v2 === null || !surelyKnown(v2.name)) && legacy !== null && looksLikeCommand(legacy.name)) found.push(legacy);
  return found;
}

export function runnerCommands(log) {
  const names = [];
  let tokens = null;
  for (const raw of String(log).split(/\r\n|\r|\n/)) {
    const literal = raw.replace(NET_LEADING_SPACE, '');
    const stripped = raw.replace(IGNORABLE, '').replace(NET_LEADING_SPACE, '');
    const readings = stripped === literal ? [literal] : [literal, stripped];
    if (tokens !== null) {
      const isToken = (c) => c !== null && folds(c.name).some((f) => tokens.has(f));
      // A V2 command the runner surely knows is that command; any other V2 name falls back to the legacy form.
      const resumes = readings.some((line) => {
        const v2 = v2Command(line);
        return isToken(v2) || ((v2 === null || !surelyKnown(v2.name)) && isToken(legacyCommand(line)));
      });
      if (resumes) {
        names.push('resume');
        tokens = null;
      }
      continue;
    }
    const seen = new Set();
    for (const [i, line] of readings.entries()) {
      for (const c of lineCommands(line)) {
        if (i > 0 && seen.has(c.name)) continue;
        seen.add(c.name);
        names.push(c.name);
        if (readings.length > 1 || c.name !== 'stop-commands' || tokens !== null) continue;
        const token = c.unescape(c.data);
        if (token === '' || maybeKnown(token) || folds(token).some((f) => f === 'pause-logging' || f === 'PAUSE-LOGGING')) continue;
        tokens = new Set([...folds(token), ...folds(c.data)]);
      }
    }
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
