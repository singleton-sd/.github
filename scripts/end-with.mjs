/**
 * Ends a script with this exit code once its output is written. Call it last,
 * in place of process.exit(), which drops what a slow pipe has not taken yet:
 * the end of a long report, often the errors (.github#448, .github#487).
 * A file of its own: workflow-command.mjs also runs in id-token jobs.
 */
export function endWith(code) {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error) => {
      // A reader that stops early (| head) is no error.
      if (error.code === 'EPIPE') return;
      // Anything else, such as a full disk, fails the script: part of the
      // report is missing.
      process.exitCode ||= 1;
      if (stream === process.stdout) process.stderr.write(`::error::the output could not be written (${error.code})\n`);
    });
  }
  process.exitCode = code;
}
