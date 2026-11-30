// The metrics of the app during the run, taken from /metrics of every instance on an interval, so the report can say how the lock waited, how
// far behind the outbox got and whether the breaker opened, with numbers of the system and not of the client.
export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}
export interface Scrape {
  url: string;
  samples: Sample[];
}

// The names of the contract (TEST-DESIGN section 3); a histogram is read through its _bucket, _sum and _count.
export const CONTRACT_METRICS = [
  "wager_transactions_total",
  "idempotent_replays_total",
  "idempotency_conflicts_total",
  "retries_total",
  "dlq_messages_total",
  "wallet_lock_wait_seconds",
  "wallet_lock_timeouts_total",
  "outbox_lag_seconds",
  "outbox_pending_total",
  "outbox_published_total",
  "circuit_breaker_open",
  "reconciliation_mismatch_total",
];
const inContract = (name: string) =>
  CONTRACT_METRICS.includes(name.replace(/_(?:bucket|sum|count)$/, ""));

const unescape = (s: string) =>
  s.replace(/\\(["\\n])/g, (_m, c: string) => (c === "n" ? "\n" : c));
// Number('NaN') is NaN, but Number('+Inf') is not Infinity
const toNumber = (s: string) =>
  s === "+Inf"
    ? Number.POSITIVE_INFINITY
    : s === "-Inf"
      ? Number.NEGATIVE_INFINITY
      : Number(s);

export function parsePrometheus(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim(); // a comment or a blank line does not match: a name cannot start with # and cannot be empty
    const m =
      /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+-?\d+)?$/.exec(
        line,
      );
    if (!m) continue;
    const labels: Record<string, string> = {};
    for (const l of (m[2] ?? "").matchAll(
      /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g,
    ))
      labels[l[1]!] = unescape(l[2]!);
    samples.push({ name: m[1]!, labels, value: toNumber(m[3]!) });
  }
  return samples;
}

export class MetricSeries {
  constructor(
    private readonly scrapes: Scrape[], // in the order they were taken
    readonly failedScrapes = 0,
  ) {}

  // The label sets of a metric add up: one number per scrape.
  private sum(scrape: Scrape, name: string): number | undefined {
    const matching = scrape.samples.filter((s) => s.name === name);
    return matching.length === 0
      ? undefined
      : matching.reduce((total, s) => total + s.value, 0);
  }

  // The largest value any instance had at any scrape: the worst moment of a gauge such as the lag of the outbox.
  max(name: string): number {
    let best = Number.NaN;
    for (const scrape of this.scrapes) {
      const v = this.sum(scrape, name);
      if (v !== undefined && (Number.isNaN(best) || v > best)) best = v;
    }
    return best;
  }

  // What every instance said last, added up: the total of a counter. An instance that stopped answering keeps its last word.
  last(name: string): number {
    const latest = new Map<string, number>();
    for (const scrape of this.scrapes) {
      const v = this.sum(scrape, name);
      if (v !== undefined) latest.set(scrape.url, v);
    }
    return latest.size === 0
      ? Number.NaN
      : [...latest.values()].reduce((a, b) => a + b, 0);
  }

  // A quantile q in (0, 1] of a histogram, from the last scrape of every instance with their buckets added up; inside a bucket it is
  // interpolated, as Prometheus does, and what fell above the last finite bucket is that bucket's bound (all that is known of it).
  histogramQuantile(name: string, q: number): number {
    const latest = new Map<string, Sample[]>();
    for (const scrape of this.scrapes) {
      const buckets = scrape.samples.filter((s) => s.name === `${name}_bucket`);
      if (buckets.length > 0) latest.set(scrape.url, buckets);
    }
    const cumulative = new Map<number, number>(); // upper bound -> observations up to it
    for (const buckets of latest.values()) {
      for (const b of buckets) {
        const bound = toNumber(b.labels.le!);
        cumulative.set(bound, (cumulative.get(bound) ?? 0) + b.value);
      }
    }
    const total = cumulative.get(Number.POSITIVE_INFINITY) ?? 0;
    if (total === 0) return Number.NaN;
    const rank = q * total;
    let [lowerBound, lowerCount] = [0, 0];
    for (const bound of [...cumulative.keys()].sort((a, b) => a - b)) {
      const count = cumulative.get(bound)!;
      if (count >= rank)
        return bound === Number.POSITIVE_INFINITY
          ? lowerBound
          : lowerBound +
              ((bound - lowerBound) * (rank - lowerCount)) /
                (count - lowerCount);
      [lowerBound, lowerCount] = [bound, count];
    }
    return lowerBound;
  }
}

const nap = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), {
      once: true,
    });
  });

export class MetricsScraper {
  private readonly scrapes: Scrape[] = [];
  private failed = 0;
  private stopping?: AbortController; // there while it runs
  private loops: Promise<void>[] = [];
  private readonly turns = new Map<string, Promise<void>>(); // the last scrape asked of each url

  constructor(
    private readonly urls: string[],
    private readonly intervalMs: number,
    private readonly timeoutMs = 5_000, // an instance that does not answer must not hold up the others, or stop()
  ) {}

  start(): void {
    if (this.stopping) return;
    const { signal } = (this.stopping = new AbortController());
    this.loops = this.urls.map((url) => this.loop(url, signal));
  }

  private async loop(url: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.once(url);
      if (!signal.aborted) await nap(this.intervalMs, signal);
    }
  }

  // One scrape at a time per url, whoever asks (the loop, scrapeNow, the last one of stop()): a slow answer slows that url down instead of
  // piling requests on an app that is already late, and the scrapes of a url stay in the order they were taken.
  private once(url: string): Promise<void> {
    const turn = (this.turns.get(url) ?? Promise.resolve()).then(() =>
      this.scrape(url),
    );
    this.turns.set(url, turn);
    return turn;
  }

  private async scrape(url: string): Promise<void> {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`${url} answered ${res.status}`);
      this.scrapes.push({
        url,
        samples: parsePrometheus(await res.text()).filter((s) =>
          inContract(s.name),
        ),
      });
    } catch {
      this.failed++; // an instance that is down is a fact of the run, not a failure of the scraper
    }
  }

  // A reading now, whether or not it is running: one scrape of every url, and the series so far with it.
  async scrapeNow(): Promise<MetricSeries> {
    await Promise.all(this.urls.map((url) => this.once(url)));
    return new MetricSeries([...this.scrapes], this.failed);
  }

  // Stops, takes one last scrape of every url (the final value is what counts for a counter), and gives the series.
  async stop(): Promise<MetricSeries> {
    this.stopping?.abort();
    await Promise.all(this.loops);
    this.loops = [];
    this.stopping = undefined;
    return this.scrapeNow();
  }
}
