// A laptop on battery with nobody at it sleeps after some minutes, with the load in the middle: a full run once took an hour and had worked
// for seven minutes of it. macOS is told not to sleep while this process lives (`caffeinate` leaves when the process does); elsewhere nothing
// is started. Closing the lid still puts the machine to sleep: a run that was stopped says so (stall-watch.ts).
export function keepAwake(): number | undefined {
  if (process.platform !== "darwin") return undefined;
  const proc = Bun.spawn(["caffeinate", "-i", "-w", String(process.pid)], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  proc.unref();
  return proc.pid;
}
