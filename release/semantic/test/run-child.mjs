// Runs run() in its own process: semantic-release hooks process.stdout,
// which breaks node:test's reporter when run in the test process.
import { run } from '../run.mjs';

const args = JSON.parse(process.argv[2]);
run({ ...args, stdout: process.stderr, stderr: process.stderr })
  .then(({ released, version, tag, sourceSha, releaseSha }) => {
    process.stdout.write(`RESULT ${JSON.stringify({ released, version, tag, sourceSha, releaseSha })}\n`);
  })
  .catch((error) => {
    const messages = (error.errors ?? [error]).map((e) => e.message);
    process.stdout.write(`ERROR ${JSON.stringify(messages)}\n`);
    process.exitCode = 1;
  });
