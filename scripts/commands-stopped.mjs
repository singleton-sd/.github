/**
 * Run a command with GitHub Actions workflow commands stopped (.github#387).
 *
 * Usage: node commands-stopped.mjs <command> [args...]
 *
 * Prints `::stop-commands::<token>` before the command and `::<token>::`
 * after it, with a fresh random token, so nothing the command prints is read
 * as a workflow command. For tools that echo text nobody checked, such as
 * `npm publish`, which prints a caller's manifest values in its warnings
 * (`No bin file found at <bin>`): npm prefixes each line, but the runner
 * reads the legacy `##[name]` form anywhere in a line. The command's stdout
 * and stderr both go to this process's stdout, so the runner sees them
 * between the two lines, in order. Exits with the command's status.
 *
 * Env: COMMANDS_STOPPED_RAN, optional: a file written once the command has
 * run, so a caller can tell "ran and passed" from "this script did nothing"
 * (as lib-publish's publish step does for verify, .github#334).
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync, writeSync } from 'node:fs';
import { runDirectly } from './run-directly.mjs';
import { errorText, escapeData, withCommandsStopped } from './workflow-command.mjs';

export function runStopped(argv, { write = (line) => writeSync(1, line), spawn = spawnSync } = {}) {
  if (argv.length === 0) throw new Error('usage: commands-stopped.mjs <command> [args...]');
  const result = withCommandsStopped(write, () => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 1, 1] });
    // A last line without a newline would swallow the resume line and leave
    // commands stopped for the rest of the step: end it first.
    write('\n');
    return child;
  });
  if (result.error) throw result.error;
  // Killed by a signal: no status, still a failure.
  return result.status ?? 1;
}

if (runDirectly(import.meta.url)) {
  try {
    process.exitCode = runStopped(process.argv.slice(2));
    if (process.env.COMMANDS_STOPPED_RAN) writeFileSync(process.env.COMMANDS_STOPPED_RAN, `${process.exitCode}\n`);
  } catch (error) {
    console.error(`::error::${escapeData(errorText(error))}`);
    process.exitCode = 1;
  }
}
