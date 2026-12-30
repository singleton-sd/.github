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
 * `::<token>::`. Returns the names, with "resume" for that line when the
 * helper started the stop. For a stop it declined, the runner's resume line
 * is reported under its own name, or not at all, so the count may differ
 * from the runner's by that one "resume", which runs nothing.
 *
 * It follows the runner's ActionCommand.cs and ActionCommandManager.cs
 * (actions/runner, .NET on Linux with ICU), not JavaScript (.github#389):
 * - U+2028 and U+2029 are ordinary characters inside a line ([^], not `.`);
 * - only leading whitespace is trimmed, by .NET's set: it holds U+0085 and
 *   not U+FEFF, where String.prototype.trim is the reverse;
 * - a name is the text up to the first space, matched with OrdinalIgnoreCase
 *   (which never maps a non-ASCII letter to ASCII); a name the runner has
 *   not registered makes it try the legacy form on that line;
 * - the token is the command's data, with properties allowed; an empty
 *   token, a command name or pause-logging stops nothing;
 * - StartsWith("::") and IndexOf("::", 2) are culture-aware, so ICU skips
 *   ignorable code points (controls, format characters, combining marks)
 *   between the two colons of a separator, while Substring(2) still counts
 *   from the literal start.
 * Where it would take more than this to match the runner exactly, it errs
 * towards more commands, so a test can fail falsely but not pass falsely:
 * - an unknown name that looks like a command is still reported;
 * - each line is also read with ignorable code points removed, and, when
 *   only that reading starts with `::`, as `::` plus the literal line from
 *   index 2 (the name Substring(2) gives). A line that starts with an
 *   ignorable is not parsed by the runner, so reading it is an over-count;
 * - names and tokens also match under JavaScript's lower and upper folds,
 *   a further over-count; a resume matches the token raw or unescaped;
 * - a stop starts only on a literal `stop-commands`, on a line of printable
 *   ASCII and tab (where ICU matches as ordinal does), and a token that no
 *   fold makes a command name,
 *   because a stop hides what follows; and only while the helper's stopped
 *   state surely matches the runner's. After a resume that is not certain,
 *   or a stop line it did not start that the runner may have started, no
 *   stop starts again.
 */
const NET_LEADING_SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
/**
 * What ICU's IndexOf may skip: C0/C1 controls other than whitespace,
 * format characters and a few others, checked against the runner's parser
 * on libicu 74, plus every combining mark. Many marks are not ignorable to
 * ICU (U+0301, U+0903), so the class is wider than what ICU skips: use it
 * only to add readings, never to decide that a match is surely ICU's. Tab,
 * VT and FF stay out: the runner does not skip them.
 */
const IGNORABLE_CLASS = '[\\0-\\x08\\x0e-\\x1f\\x7f-\\x84\\x86-\\x9f\\p{Cf}\\p{M}\\u0640\\u07fa\\u180a\\u1cd3\\ufe73]';
const IGNORABLE = new RegExp(IGNORABLE_CLASS, 'gu');
/** A separator as ICU's IndexOf("::") finds it: two colons with only ignorables between. */
const SEPARATOR = new RegExp(`:${IGNORABLE_CLASS}*:`, 'gu');
const IGNORABLE_ONE = new RegExp(`^${IGNORABLE_CLASS}$`, 'u');
const NOT_PLAIN = /[^\t\x20-\x7e]/g;
const isAscii = (c) => c === '' || c.charCodeAt(0) < 0x80;
const codePointAt = (text, i) => (i < text.length ? String.fromCodePoint(text.codePointAt(i)) : '');
const codePointBefore = (text, i) => {
  const low = text.charCodeAt(i - 1);
  const high = text.charCodeAt(i - 2);
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? text.slice(i - 2, i) : text[i - 1];
};
/** A legacy prefix as ICU's IndexOf("##[") may find it. */
const LEGACY_PREFIX = new RegExp(`#${IGNORABLE_CLASS}*#${IGNORABLE_CLASS}*\\[`, 'gu');
/** Registered in every step. internal-set-repo-path is only for runner plugins. */
const REGISTERED = [
  'add-mask', 'add-matcher', 'add-path', 'debug', 'echo', 'endgroup', 'error', 'group',
  'notice', 'remove-matcher', 'save-state', 'set-env', 'set-output', 'stop-commands', 'warning',
];
const KNOWN_COMMANDS = [...REGISTERED, 'internal-set-repo-path'];
const folds = (text) => [text, text.toLowerCase(), text.toUpperCase()];
const FOLDED_KNOWN = new Set(KNOWN_COMMANDS.flatMap((name) => folds(name)));
/** A command name under some fold, or a plugin-only one: for refusing a token (stops less). */
const maybeKnown = (name) => folds(name).some((f) => FOLDED_KNOWN.has(f));
/**
 * Registered in a user step, under ASCII case folding only (as
 * OrdinalIgnoreCase): only then is the legacy form skipped (reports more).
 */
const surelyKnown = (name) => REGISTERED.includes(name.replace(/[A-Z]/g, (c) => c.toLowerCase()));
const unescapeV2 = (s) => s.replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%25/g, '%');
const unescapeLegacy = (s) => unescapeV2(s.replace(/%3B/g, ';').replace(/%5D/g, ']'));
function v2Command(line) {
  const m = /^::((?:(?!::)[^])*)::([^]*)$/.exec(line);
  return m && { name: m[1].split(' ')[0], head: m[1], data: m[2], unescape: unescapeV2 };
}
/**
 * The legacy commands a line may hold. TryParse takes the first `##[` that
 * ICU's IndexOf finds, and the name from 3 past its start up to the first
 * `]`. ICU may match a prefix with ignorables inside, or pass over one that
 * ends in a combining sequence, so every prefix counts, read both from 3
 * past its start and from its end (an over-count). A name read from 3 past
 * a longer prefix is `resumeOnly`: it holds part of the prefix, so it can
 * only match a stop token. Only the first, literal `##[` is marked `first`: the
 * one TryParse surely takes. Linear time: the first `]` at or after a
 * prefix is shared until a prefix passes it, and only the first prefix's
 * name may run past the next prefix.
 */
function legacyCommands(line) {
  const prefixes = [];
  LEGACY_PREFIX.lastIndex = 0;
  for (let m = LEGACY_PREFIX.exec(line); m !== null; m = LEGACY_PREFIX.exec(line)) prefixes.push(m);
  // ICU takes a literal prefix with ASCII on both sides. It may pass over one next to anything
  // else (a combining mark, an emoji modifier, a Prepend character), or one with anything inside
  // (the class above also holds marks ICU does not skip). The first prefix it surely takes:
  const surely = (m) => m[0] === '##[' && isAscii(codePointAt(line, m.index + m[0].length)) && (m.index === 0 || isAscii(codePointBefore(line, m.index)));
  const taken = prefixes.findIndex(surely);
  const found = [];
  let rb = -1;
  let notPlain = -1;
  // A name only a stop token can match is cut at the first character that is not printable ASCII
  // or tab: a stop starts only on a plain line. A prefix that is not surely taken has such a
  // character in it or right before it, so these names do not overlap (linear time).
  const plainEnd = (start) => {
    if (notPlain < start) {
      NOT_PLAIN.lastIndex = start;
      notPlain = NOT_PLAIN.exec(line)?.index ?? line.length;
    }
    return Math.min(rb, notPlain);
  };
  for (const [i, m] of prefixes.entries()) {
    if (rb < m.index) rb = line.indexOf(']', m.index);
    if (rb < 0) break;
    // The first prefix's name runs to the `]`; a later one's stops at the next prefix, so the slices do not overlap.
    const end = i === 0 ? rb : Math.min(rb, prefixes[i + 1]?.index ?? rb);
    // A prefix ICU may take after passing over earlier ones: its names run to the `]` (resume only, plain).
    const mayTake = i > 0 && (taken < 0 || i <= taken) && isAscii(codePointAt(line, m.index + m[0].length));
    const data = line.slice(rb + 1);
    const literal = m[0] === '##[';
    const add = (start, stop, resumeOnly) => {
      if (start <= stop) found.push({ name: line.slice(start, stop).split(' ')[0], data, unescape: unescapeLegacy, resumeOnly, first: found.length === 0 && literal && !resumeOnly });
    };
    const starts = [m.index + m[0].length];
    add(starts[0], end, false);
    if (!literal) {
      starts.push(m.index + 3);
      add(m.index + 3, end, true);
    }
    // Resume-only over-count: a name from 3 past an ignorable right before the prefix, if ICU's
    // match can start there: up to three code points back. Further back the name would start
    // with an ignorable, and no stop starts on a token holding one.
    let back = m.index;
    for (let k = 0; k < 3 && back > 0; k++) {
      const prev = codePointBefore(line, back);
      if (!IGNORABLE_ONE.test(prev)) break;
      back -= prev.length;
      if (back + 3 >= m.index) {
        starts.push(back + 3);
        add(back + 3, end, true);
      }
    }
    if (mayTake) for (const start of starts) add(start, plainEnd(start), true);
  }
  return found;
}
const looksLikeCommand = (name) => /^[^\s:]+$/.test(name);
/**
 * A V2 command the runner surely parses as that command: a registered name,
 * with ASCII on both sides of the separator (or empty data). Anything else
 * may join a colon's grapheme (an extender after, a Prepend character
 * before), and ICU then rejects that `::`.
 */
const surelyV2 = (v2) =>
  v2 !== null && surelyKnown(v2.name) && isAscii(codePointAt(v2.data, 0)) && isAscii(codePointBefore(v2.head, v2.head.length));
/** The commands a line may hold: the V2 form, or the legacy ones when V2 is not surely known. */
function lineCommands(line) {
  const v2 = v2Command(line);
  const found = [];
  if (v2 !== null && looksLikeCommand(v2.name)) found.push({ ...v2, first: true });
  if (!surelyV2(v2)) {
    const names = new Set(found.map((c) => c.name));
    for (const c of legacyCommands(line)) {
      if (c.resumeOnly || !looksLikeCommand(c.name) || names.has(c.name)) continue;
      names.add(c.name);
      found.push({ ...c, first: c.first && found.length === 0 });
    }
  }
  return found;
}
/**
 * The readings of one line: literal; without ignorables; and, when the
 * second differs and starts with `::`, the runner's: the name from literal
 * index 2 up to the first separator ICU finds from there, then the data.
 */
function lineReadings(raw) {
  const literal = raw.replace(NET_LEADING_SPACE, '');
  const stripped = raw.replace(IGNORABLE, '').replace(NET_LEADING_SPACE, '');
  const readings = [literal];
  if (stripped !== literal) readings.push(stripped);
  if (stripped !== literal && stripped.startsWith('::')) {
    SEPARATOR.lastIndex = 2;
    const sep = SEPARATOR.exec(literal);
    if (sep !== null) readings.push(`::${literal.slice(2, sep.index)}::${literal.slice(sep.index + sep[0].length)}`);
  }
  return readings;
}

const asciiLower = (text) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
const isStopName = (name) => folds(name).some((f) => f === 'stop-commands' || f === 'STOP-COMMANDS');
/**
 * Printable ASCII and tab only. On such a line every character is its own
 * grapheme and nothing is ignorable, so ICU's matching is ordinal matching.
 */
const PLAIN = /^[\t\x20-\x7e]*$/;

export function runnerCommands(log) {
  const names = [];
  let tokens = null;
  // The runner's stopped state is certainly the helper's until a resume or a
  // stop line that is not certain. From then on no stop starts, so nothing
  // after is hidden (an over-count).
  let certain = true;
  let exactToken = null;
  for (const raw of String(log).split(/\r\n|\r|\n/)) {
    const readings = lineReadings(raw);
    if (tokens !== null) {
      const isToken = (c) => c !== null && folds(c.name).some((f) => tokens.has(f));
      // A V2 command the runner surely knows is that command; any other V2 name falls back to the legacy form.
      const legacyFor = (line, v2) => (surelyV2(v2) ? [] : legacyCommands(line));
      const resumes = readings.some((line) => {
        const v2 = v2Command(line);
        return isToken(v2) || legacyFor(line, v2).some(isToken);
      });
      if (resumes) {
        names.push('resume');
        // Certain only on a plain line whose runner-read name is the token, ASCII case aside.
        const v2 = v2Command(readings[0]);
        const runnerName = v2 !== null && (surelyV2(v2) || asciiLower(v2.name) === exactToken) ? v2.name : legacyFor(readings[0], v2).find((c) => c.first)?.name;
        if (!PLAIN.test(raw) || runnerName === undefined || asciiLower(runnerName) !== exactToken) certain = false;
        tokens = null;
      }
      continue;
    }
    const seen = new Set();
    let started = false;
    let stopLike = false;
    for (const [i, line] of readings.entries()) {
      for (const c of lineCommands(line)) {
        if (i > 0 && seen.has(c.name)) continue;
        seen.add(c.name);
        names.push(c.name);
        if (!isStopName(c.name)) continue;
        stopLike = true;
        if (!PLAIN.test(raw) || !c.first || c.name !== 'stop-commands' || started) continue;
        const token = c.unescape(c.data);
        if (!certain || token === '' || maybeKnown(token) || folds(token).some((f) => f === 'pause-logging' || f === 'PAUSE-LOGGING')) continue;
        tokens = new Set([...folds(token), ...folds(c.data)]);
        exactToken = asciiLower(token);
        started = true;
      }
    }
    // A stop line that started no stop may have stopped the runner (a refused token stops it
    // when ACTIONS_ALLOW_UNSECURE_STOPCOMMAND_TOKENS is set).
    if (stopLike && !started) certain = false;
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
