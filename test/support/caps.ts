import { test } from "bun:test";

// A test names the capabilities of the app it needs; CAPS (comma list or `all`) says which exist.
// Without one it is skipped and counted, never passed empty.
export const CAPABILITIES = [
  "schema",
  "domain",
  "submit",
  "queries",
  "consumer",
  "outbox",
  "worker",
  "reconcile",
  "health",
  "metrics",
  "fault-hooks",
  "pool",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const skipped = new Map<Capability, number>();

function enabledCapabilities(): string[] {
  const enabled = (process.env.CAPS ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  const unknown = enabled.filter(
    (c) => c !== "all" && !CAPABILITIES.includes(c as Capability),
  );
  if (unknown.length)
    throw new Error(
      `unknown capability in CAPS: ${unknown.join(", ")} (known: all, ${CAPABILITIES.join(", ")})`,
    );
  return enabled;
}

// For a spec that checks one thing more when the app can; it counts no skip.
export function hasCapability(cap: Capability): boolean {
  const enabled = enabledCapabilities();
  return enabled.includes("all") || enabled.includes(cap);
}

// shortcut: counts one skip per needs() call, which is one test as long as it is used as `needs('x')('name', fn)`.
export function needs(...caps: Capability[]): typeof test {
  const enabled = enabledCapabilities();
  const missing = enabled.includes("all")
    ? []
    : caps.filter((c) => !enabled.includes(c));
  if (!missing.length) return test;
  for (const c of missing) skipped.set(c, (skipped.get(c) ?? 0) + 1);
  return test.skip;
}

export const skippedByCapability = (): Map<Capability, number> =>
  new Map(skipped);
