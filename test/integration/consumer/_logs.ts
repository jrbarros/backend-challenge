// What the log of a process says it did: the lines are JSON, one event each.
export const startedShutdowns = (logs: string): number =>
  logs.split("\n").filter((line) => line.includes('"event":"shutdown_started"'))
    .length;
