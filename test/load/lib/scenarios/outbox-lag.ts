// L-6: how far behind the outbox got during the run (the scraper has been reading it all along) and how long it takes to drain once the load is
// over. The run is repeated with 1 and with 3 publishers; the caller sets that up and says which, and the answer carries it.
import type { MetricsScraper } from "../scrape";

export async function runOutboxLag(o: {
  scraper: MetricsScraper; // the one that has been scraping since the first phase
  publishers: number;
  pollMs?: number;
  timeoutMs?: number;
}): Promise<{
  publishers: number;
  maxLagS: number;
  drainMs: number;
  eventsPerSec: number;
}> {
  const started = performance.now();
  let series = await o.scraper.scrapeNow();
  const publishedBefore = series.last("outbox_published_total");
  const deadline = started + (o.timeoutMs ?? 120_000);
  // an instance that does not report the metric is NaN here, and nothing is said to be drained on its silence
  while (
    series.last("outbox_pending_total") !== 0 &&
    performance.now() < deadline
  ) {
    await Bun.sleep(o.pollMs ?? 250);
    series = await o.scraper.scrapeNow();
  }
  const drainMs =
    series.last("outbox_pending_total") === 0
      ? performance.now() - started
      : Number.NaN;
  return {
    publishers: o.publishers,
    maxLagS: series.max("outbox_lag_seconds"),
    drainMs,
    eventsPerSec:
      (series.last("outbox_published_total") - publishedBefore) /
      (drainMs / 1000), // what was published since the call, over the time it took
  };
}
