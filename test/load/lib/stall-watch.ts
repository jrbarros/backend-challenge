// A run is twenty minutes on a clock, and the machine can stop in the middle of it: a laptop that sleeps, a process that is suspended, a
// virtual machine whose host slept. The numbers of such a run are of nothing, and nothing in them says so. A timer that should tick every
// second is watched on the wall clock (the one that moves while the machine sleeps): the longest time a tick came late is how long the run
// was stopped.
export const STALL_LIMIT_MS = 10_000; // a busy generator is late by a fraction of a second; ten seconds late is a run that was stopped

export function watchForStalls(
  o: { everyMs?: number; now?: () => number } = {},
): { stop(): number } {
  const everyMs = o.everyMs ?? 1_000;
  const now = o.now ?? Date.now;
  let last = now();
  let longest = 0;
  // how late this tick is: the time since the one before it, beyond the interval that was due
  const tick = () => {
    const at = now();
    longest = Math.max(longest, at - last - everyMs);
    last = at;
  };
  const timer = setInterval(tick, everyMs);
  return {
    stop() {
      clearInterval(timer);
      tick(); // the silence that was going on when the run ended counts too
      return longest;
    },
  };
}
