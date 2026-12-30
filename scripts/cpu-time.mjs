/**
 * For tests: the CPU time fn() takes, in ms. A limit on wall-clock time fails
 * on a busy machine (.github#454); CPU time leaves out the waiting. It runs
 * fn up to three times, until one takes less than limit, and returns the
 * least. Set the limit far over the time of good code and far under that of
 * slow code: load and a slower CPU can still double or triple it.
 */
export function cpuMs(fn, limit) {
  let least = Infinity;
  for (let run = 0; run < 3 && least >= limit; run += 1) {
    const start = process.cpuUsage();
    fn();
    const { user, system } = process.cpuUsage(start);
    least = Math.min(least, (user + system) / 1000);
  }
  return least;
}
