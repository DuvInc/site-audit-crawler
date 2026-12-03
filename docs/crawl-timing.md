# Timing and pace of a crawl

Two things a crawl does to the server it reads, and what the audit may conclude from them.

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

## Crawl-delay

`Crawl-delay: n` in the `robots.txt` group that applies to the crawler (its `robotsToken`, else `*`; the crawler's own group wins whole, as for `Disallow`) asks for `n` seconds between two requests. Not part of RFC 9309, but Bing, Yandex and many hosting providers read it, and a crawler that declares itself should too.

With a delay, the crawl:

- starts requests to the site at least `min(n, 10)` seconds apart (`CRAWL_DELAY_CAP_S`: a site that asks for more is read every 10 s),
- runs one request at a time, whatever `concurrency` says (so `max_parallel` is 1 and `ttfb_ms` is trustworthy),
- counts every request to the site: pages, sitemaps and the probes of `initCrawl` that follow `robots.txt`, and the TTFB probe. External URLs are other hosts and are not delayed.

`respectCrawlDelay: false` (CLI `--no-crawl-delay`) crawls at full speed. Default `true`. Give it to `initCrawl`: it is stored with the crawl's settings, so every batch agrees.

Reported in the meta: `crawl_delay` is `{ declared_s, applied_ms, capped, respected }`, and `crawl_delay_waited_ms` adds up the time spent waiting, which is what says the crawl was slowed by it. `summary.crawl_delay` carries both and the report prints a line about it.

A `deadline` still stops the crawl: a request whose turn comes after the deadline is not started, its URL stays queued, and the next call goes on. Cost to plan for: a 10 s delay is about 6 pages a minute, and `initCrawl` makes about eight requests after `robots.txt`, so about 80 s: call it from a step that can wait.

The delay is kept in memory between the calls of one process, and each call leaves the date of its last request in the meta (`crawl_delay_last_start`): a call in a new process (a Worker that started again) reads it and waits its turn. `robots.txt` counts as a request, so the first sitemap waits after it. The timeout of a request starts when the request does, after its wait.

### A host with a time limit

A delayed crawl can outlast what a host allows one step or one crawl.

- `initCrawl(db, { deadline })` (a `Date.now()` value): the sitemaps are read until then. A sitemap index of 60 files at 10 s each takes 10 minutes; a step that times out starts over. What was not read is counted in the meta (`sitemaps_unread`), the rest of the start runs, and the crawl goes on from the links.
- `crawlBatch(db, { stop: 'reason' })`: the host has no more time for this crawl. It ends now with what it read: the URLs still queued are set aside (frontier state 3, never fetched) and counted in the meta (`stopped_early`: `{ unread, reason, phase }`), the crawl is marked finished, and the analysis runs on the pages read. A report must then say it covers part of the site.

## For tests

`crawlBatch` and `initCrawl` take `now` (a clock in ms, `performance.now` by default) and `sleep` (`async (ms)`), so a test runs a delayed or loaded crawl on a virtual clock without waiting. `test/fake-world.mjs` is such a server.
