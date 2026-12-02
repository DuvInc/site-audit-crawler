# Timing of a crawl

What the audit may conclude from the response times a crawl measures.

## Time to first byte under parallel requests

`ttfb_ms` is the time from sending a request to receiving the response headers. The crawl sends `concurrency` requests at once (5 by default, 6 in the examples). A small server that handles them one after the other answers the fifth after four others: the figure measured is the queue, not the server. Seen on a real audit: a median of 1.96 s on a site that answers in 0.15 to 0.19 s when asked alone, and 127 `ttfb_poor` findings that were not true. Waiting on the crawler's own event loop (it parses pages between two responses) adds to it.

What the library does:

| | |
| --- | --- |
| `ttfb_ms` | Stays the figure of the crawl, under load. Taken from the attempt that answered: a first try that failed with a 5xx and the second's wait are not in it. An external URL reached through a redirect has none (`NULL`): the time would count every hop. |
| `ttfb_alone_ms` | New, nullable. When the crawl ran requests in parallel, once the queue is empty the crawl times the `ttfbProbe` slowest internal pages again (10 by default, 0 to skip), one request at a time and no other request to the host. |
| `meta.max_parallel` | The most requests the crawl ran at once. `1` means every `ttfb_ms` is already alone. |
| `meta.ttfb_probe` | What the probe did: `{ requested, tried, measured, parallel }`, or `{ skipped }` for a crawl made one request at a time or with the probe off. |

The rules `ttfb_needs_improvement` and `ttfb_poor` read `ttfb_ms` when `max_parallel` is 1, and `ttfb_alone_ms` otherwise. So a parallel crawl claims a slow server only about pages it timed alone, at most `ttfbProbe` of them; a crawl without a probe (or an older crawl, which did not record `max_parallel`) makes no TTFB finding. The summary says it: `summary.response_time` holds `parallel`, the probe's pages, median and slowest figure, and a `note` that the report prints under "Weight and speed". To judge every page, crawl with `--concurrency 1`.

The probe runs inside the last `crawlBatch` call, which returns `done: false` while it has pages left and a `deadline` has passed: the next call goes on with the pages not yet tried. Cost: at most `ttfbProbe` requests.

Chosen over judging "relative to the distribution of the crawl": the distribution of a crawl under load is the load. A sequential sample is the only figure that says what the server does alone.

An upgrade needs nothing from a consumer: `upgradeSchema` adds the column, and an older crawl simply has no TTFB finding until it is crawled again.

## For tests

`crawlBatch` and `initCrawl` take `now` (a clock in ms, `performance.now` by default) and `sleep` (`async (ms)`), so a test runs a loaded crawl on a virtual clock without waiting. `test/fake-world.mjs` is such a server.
