import { afterEach, expect, test } from "bun:test";
import {
  CONTRACT_METRICS,
  MetricSeries,
  MetricsScraper,
  parsePrometheus,
} from "./scrape";

const servers: { stop(force?: boolean): unknown }[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release(); // the handlers that hang, or stopping their server would wait for them
  for (const s of servers.splice(0)) await s.stop(true);
});
function serve(
  textOf: () => string,
  o: { delayMs?: number; status?: number; hang?: boolean } = {},
) {
  const hits = { n: 0, concurrent: 0, peak: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      hits.n++;
      hits.peak = Math.max(hits.peak, ++hits.concurrent);
      if (o.hang) await new Promise<void>((resolve) => releases.push(resolve));
      if (o.delayMs) await Bun.sleep(o.delayMs);
      hits.concurrent--;
      return new Response(textOf(), { status: o.status ?? 200 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/metrics`, hits };
}

const TEXT = `# HELP wager_transactions_total Transactions.
# TYPE wager_transactions_total counter
wager_transactions_total{status="PROCESSED",kind="BET"} 7
wager_transactions_total{status="REJECTED",kind="BET"} 2 1700000000000
outbox_lag_seconds 0.25
circuit_breaker_open 1
some_other_metric{a="b"} 99
quoted{path="/a b",note="say \\"hi\\", ok"} 5
inf_value +Inf
neg_inf_value -Inf
nan_value NaN
newline{v="a\\nb"} 1
backslash{v="C:\\\\dir"} 1
`;

test("parsePrometheus reads names, labels (quotes, commas and escapes inside), values and an optional timestamp, and skips comments", () => {
  const samples = parsePrometheus(TEXT);
  expect(
    samples.find(
      (s) =>
        s.name === "wager_transactions_total" &&
        s.labels.status === "PROCESSED",
    ),
  ).toEqual({
    name: "wager_transactions_total",
    labels: { status: "PROCESSED", kind: "BET" },
    value: 7,
  });
  expect(samples.find((s) => s.labels.status === "REJECTED")!.value).toBe(2); // the timestamp is not the value
  expect(samples.find((s) => s.name === "outbox_lag_seconds")).toEqual({
    name: "outbox_lag_seconds",
    labels: {},
    value: 0.25,
  });
  expect(samples.find((s) => s.name === "quoted")!.labels).toEqual({
    path: "/a b",
    note: 'say "hi", ok',
  });
  expect(samples.find((s) => s.name === "inf_value")!.value).toBe(
    Number.POSITIVE_INFINITY,
  );
  expect(samples.find((s) => s.name === "neg_inf_value")!.value).toBe(
    Number.NEGATIVE_INFINITY,
  );
  expect(samples.find((s) => s.name === "nan_value")!.value).toBeNaN();
  expect(samples.find((s) => s.name === "newline")!.labels.v).toBe("a\nb");
  expect(samples.find((s) => s.name === "backslash")!.labels.v).toBe("C:\\dir");
  expect(samples).toHaveLength(11); // the comments and the blank lines are not samples
  expect(parsePrometheus("")).toEqual([]);
});

test("the contract names are the ones of TEST-DESIGN section 3", () => {
  expect([...CONTRACT_METRICS].sort()).toEqual(
    [
      "circuit_breaker_open",
      "dlq_messages_total",
      "idempotency_conflicts_total",
      "idempotent_replays_total",
      "outbox_lag_seconds",
      "outbox_pending_total",
      "outbox_published_total",
      "reconciliation_mismatch_total",
      "retries_total",
      "wager_transactions_total",
      "wallet_lock_timeouts_total",
      "wallet_lock_wait_seconds",
    ].sort(),
  );
});

const scrape = (url: string, text: string) => ({
  url,
  samples: parsePrometheus(text),
});

test("series: max is the largest value seen on any instance at any time, last is the sum of what each instance said last", () => {
  const series = new MetricSeries([
    scrape(
      "a",
      'outbox_lag_seconds 1\ndlq_messages_total 1\nwager_transactions_total{kind="BET"} 5\nwager_transactions_total{kind="WIN"} 3',
    ),
    scrape("b", "outbox_lag_seconds 4\ndlq_messages_total 0"),
    scrape(
      "a",
      'outbox_lag_seconds 2\ndlq_messages_total 2\nwager_transactions_total{kind="BET"} 9\nwager_transactions_total{kind="WIN"} 4',
    ),
    scrape("b", "outbox_lag_seconds 3\ndlq_messages_total 1"),
  ]);
  expect(series.max("outbox_lag_seconds")).toBe(4); // b at the first scrape
  expect(series.last("outbox_lag_seconds")).toBe(5); // 2 + 3
  expect(series.last("dlq_messages_total")).toBe(3); // 2 + 1: a counter adds up over the instances
  expect(series.last("wager_transactions_total")).toBe(13); // 9 + 4: the label sets add up
  expect(series.max("wager_transactions_total")).toBe(13);
  expect(series.max("never_seen")).toBeNaN();
  expect(series.last("never_seen")).toBeNaN();
});

test("series: a gauge that only fell has its first value as the max, and a negative one is still the max of what was seen", () => {
  const series = new MetricSeries([
    scrape("a", "outbox_lag_seconds 9"),
    scrape("a", "outbox_lag_seconds 2"),
    scrape("b", "circuit_breaker_open -3"),
    scrape("b", "circuit_breaker_open -5"),
  ]);
  expect(series.max("outbox_lag_seconds")).toBe(9);
  expect(series.last("outbox_lag_seconds")).toBe(2);
  expect(series.max("circuit_breaker_open")).toBe(-3);
});

test("series: an instance that stopped answering keeps its last word, and one that never had the metric does not count", () => {
  const series = new MetricSeries([
    scrape("a", "dlq_messages_total 4"),
    scrape("b", "outbox_lag_seconds 1"),
    scrape("b", "outbox_lag_seconds 2"),
  ]);
  expect(series.last("dlq_messages_total")).toBe(4);
  expect(series.last("outbox_lag_seconds")).toBe(2);
});

const histogram = (a: number, b: number, c: number, inf: number) =>
  `wallet_lock_wait_seconds_bucket{le="0.1"} ${a}\nwallet_lock_wait_seconds_bucket{le="0.5"} ${b}\nwallet_lock_wait_seconds_bucket{le="1"} ${c}\nwallet_lock_wait_seconds_bucket{le="+Inf"} ${inf}\nwallet_lock_wait_seconds_sum 30\nwallet_lock_wait_seconds_count ${inf}`;

test("series: histogram quantiles are interpolated inside the bucket, as Prometheus does", () => {
  const series = new MetricSeries([scrape("a", histogram(50, 90, 100, 100))]);
  const q = (x: number) =>
    series.histogramQuantile("wallet_lock_wait_seconds", x);
  expect(q(0.5)).toBeCloseTo(0.1, 10); // rank 50 is the last of the first bucket
  expect(q(0.25)).toBeCloseTo(0.05, 10); // half way into the first bucket, from 0
  expect(q(0.7)).toBeCloseTo(0.3, 10); // 0.1 + 0.4 x (70-50)/(90-50)
  expect(q(0.99)).toBeCloseTo(0.95, 10);
  expect(q(1)).toBeCloseTo(1, 10);
});

test("series: the histograms of the instances add up bucket by bucket, from the last scrape of each one", () => {
  const series = new MetricSeries([
    scrape("a", histogram(1, 1, 1, 1)),
    scrape("a", histogram(50, 90, 100, 100)),
    scrape("b", histogram(50, 90, 100, 100)),
  ]);
  expect(series.histogramQuantile("wallet_lock_wait_seconds", 0.7)).toBeCloseTo(
    0.3,
    10,
  ); // 100 and 180 of 200: the same shape
  expect(
    new MetricSeries([
      scrape("a", histogram(100, 100, 100, 100)),
      scrape("b", histogram(0, 100, 100, 100)),
    ]).histogramQuantile("wallet_lock_wait_seconds", 0.5),
  ).toBeCloseTo(0.1, 10); // 100 of 200 in the first bucket
});

test("series: what falls in the +Inf bucket is the highest finite bound, and no observation is NaN", () => {
  const slow = new MetricSeries([scrape("a", histogram(10, 20, 30, 100))]);
  expect(slow.histogramQuantile("wallet_lock_wait_seconds", 0.99)).toBe(1);
  expect(
    new MetricSeries([scrape("a", histogram(0, 0, 0, 0))]).histogramQuantile(
      "wallet_lock_wait_seconds",
      0.5,
    ),
  ).toBeNaN();
  expect(
    new MetricSeries([]).histogramQuantile("wallet_lock_wait_seconds", 0.5),
  ).toBeNaN();
});

test("series: the buckets are ordered as numbers, not as text (10 comes after 5)", () => {
  const text =
    'wallet_lock_wait_seconds_bucket{le="10"} 100\nwallet_lock_wait_seconds_bucket{le="0.5"} 10\nwallet_lock_wait_seconds_bucket{le="+Inf"} 100\nwallet_lock_wait_seconds_bucket{le="5"} 50';
  expect(
    new MetricSeries([scrape("a", text)]).histogramQuantile(
      "wallet_lock_wait_seconds",
      0.5,
    ),
  ).toBeCloseTo(5, 10);
});

test("scraper parses counters, gauges and histogram quantiles from Prometheus text", async () => {
  const app = serve(
    () =>
      `wager_transactions_total{kind="BET"} 4\nwager_transactions_total{kind="WIN"} 1\ncircuit_breaker_open 1\n${histogram(50, 90, 100, 100)}\n`,
  );
  const scraper = new MetricsScraper([app.url], 1_000);
  scraper.start();
  const series = await scraper.stop();
  expect(series.last("wager_transactions_total")).toBe(5);
  expect(series.max("circuit_breaker_open")).toBe(1);
  expect(series.histogramQuantile("wallet_lock_wait_seconds", 0.7)).toBeCloseTo(
    0.3,
    10,
  );
  expect([
    series.last("wallet_lock_wait_seconds_sum"),
    series.last("wallet_lock_wait_seconds_count"),
  ]).toEqual([30, 100]); // a histogram is read through its _bucket, _sum and _count
});

test("the scraper takes the metrics of every url on an interval, only of the names of the contract, and stop() gives the series with a last scrape", async () => {
  let lag = 1;
  const a = serve(
    () =>
      `outbox_lag_seconds ${lag}\ndlq_messages_total 0\nunrelated_total 5\n`,
  );
  const b = serve(() => `outbox_lag_seconds 0.5\ndlq_messages_total 2\n`);
  const scraper = new MetricsScraper([a.url, b.url], 40);
  scraper.start();
  await Bun.sleep(150);
  lag = 9;
  await Bun.sleep(100);
  const series = await scraper.stop();
  expect(a.hits.n).toBeGreaterThanOrEqual(4);
  expect(series.max("outbox_lag_seconds")).toBe(9);
  expect(series.last("outbox_lag_seconds")).toBe(9.5); // 9 on a, 0.5 on b, from the final scrape
  expect(series.last("dlq_messages_total")).toBe(2);
  expect(series.max("unrelated_total")).toBeNaN(); // not a name of the contract
  expect(series.failedScrapes).toBe(0);
  const hitsAtStop = a.hits.n;
  await Bun.sleep(120);
  expect(a.hits.n).toBe(hitsAtStop); // it stopped
});

test("a url that does not answer, or answers an error, counts as a failed scrape and does not stop the others", async () => {
  const good = serve(() => "circuit_breaker_open 0\n");
  const sick = serve(() => "boom", { status: 500 });
  const scraper = new MetricsScraper(
    [good.url, sick.url, "http://127.0.0.1:1/metrics"],
    50,
  );
  scraper.start();
  await Bun.sleep(180);
  const series = await scraper.stop();
  expect(series.last("circuit_breaker_open")).toBe(0);
  expect(series.failedScrapes).toBeGreaterThanOrEqual(2 * 3); // two urls, several rounds
});

test("a url that hangs is given up on after the timeout, and neither the others nor stop() wait for it", async () => {
  const hung = serve(() => "", { hang: true });
  const good = serve(() => "circuit_breaker_open 1\n");
  const scraper = new MetricsScraper([hung.url, good.url], 30, 100);
  scraper.start();
  await Bun.sleep(300);
  const stopping = performance.now();
  const series = await scraper.stop();
  expect(performance.now() - stopping).toBeLessThan(1_000);
  expect(series.last("circuit_breaker_open")).toBe(1);
  expect(series.failedScrapes).toBeGreaterThanOrEqual(2); // the hung one, at least in the round it was waited for and in the last
  expect(good.hits.n).toBeGreaterThan(hung.hits.n);
});

test("scrapes of one url never overlap, even when the answer is slower than the interval", async () => {
  const slow = serve(() => "circuit_breaker_open 0\n", { delayMs: 120 });
  const scraper = new MetricsScraper([slow.url], 20);
  scraper.start();
  await Bun.sleep(400);
  await scraper.stop();
  expect(slow.hits.peak).toBe(1);
  expect(slow.hits.n).toBeLessThanOrEqual(5); // about one every 140 ms, not one every 20
});

test("start() twice does not double the scraping", async () => {
  const slow = serve(() => "circuit_breaker_open 0\n", { delayMs: 40 });
  const scraper = new MetricsScraper([slow.url], 10);
  scraper.start();
  scraper.start();
  await Bun.sleep(200);
  await scraper.stop();
  expect(slow.hits.peak).toBe(1);
});

test("stop() does not wait for the rest of a long interval", async () => {
  const app = serve(() => "circuit_breaker_open 0\n");
  const scraper = new MetricsScraper([app.url], 3_000);
  scraper.start();
  await Bun.sleep(100);
  const stopping = performance.now();
  await scraper.stop();
  expect(performance.now() - stopping).toBeLessThan(1_000);
});

test("stop() in the middle of a scrape does not wait for the interval either", async () => {
  const slow = serve(() => "circuit_breaker_open 0\n", { delayMs: 150 });
  const scraper = new MetricsScraper([slow.url], 3_000);
  scraper.start();
  await Bun.sleep(50); // the first scrape is on its way
  const stopping = performance.now();
  await scraper.stop();
  expect(performance.now() - stopping).toBeLessThan(1_000);
});

test("scrapeNow takes a reading now, with or without start(), and gives the series so far", async () => {
  let lag = 1;
  const app = serve(() => `outbox_lag_seconds ${lag}\n`);
  const scraper = new MetricsScraper([app.url], 60_000);
  expect((await scraper.scrapeNow()).last("outbox_lag_seconds")).toBe(1);
  lag = 5;
  const series = await scraper.scrapeNow();
  expect([
    series.last("outbox_lag_seconds"),
    series.max("outbox_lag_seconds"),
  ]).toEqual([5, 5]);
  expect(app.hits.n).toBe(2); // nothing else was scraping
});

test("scrapeNow waits its turn behind a scrape in flight: one at a time per url, whoever asks", async () => {
  const slow = serve(() => "circuit_breaker_open 0\n", { delayMs: 80 });
  const scraper = new MetricsScraper([slow.url], 10);
  scraper.start();
  await Bun.sleep(20); // a scrape of the loop is in flight
  await Promise.all([scraper.scrapeNow(), scraper.scrapeNow()]);
  await scraper.stop();
  expect(slow.hits.peak).toBe(1);
});

test("stop() without start() and a second stop() give a series and do not fail", async () => {
  const good = serve(() => "circuit_breaker_open 1\n");
  const scraper = new MetricsScraper([good.url], 50);
  const first = await scraper.stop();
  expect(first.last("circuit_breaker_open")).toBe(1); // the final scrape still happens
  await scraper.stop();
});
