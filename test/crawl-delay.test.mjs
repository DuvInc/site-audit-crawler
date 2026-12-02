// Crawl-delay: a declared bot respects the delay robots.txt asks of it. Fake server, virtual clock, nothing waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, initCrawl, crawlBatch } from '../lib/core.mjs';
import { parseRobots, robotsCrawlDelay } from '../lib/robots.mjs';
import { ORIGIN, world, run, meta } from './fake-world.mjs';

const pages = (w) => w.starts.filter((s) => s.path !== '/robots.txt' && !/llms|missing-page|sitemap/.test(s.path));
const gaps = (w) => pages(w).map((s, i, a) => (i ? s.at - a[i - 1].at : Infinity)).slice(1);

test('robots.txt: the Crawl-delay of the group that matches the crawler, in seconds', () => {
  const r = parseRobots('User-agent: *\nCrawl-delay: 20\n\nUser-agent: SiteAuditCrawler\nCrawl-delay: 2.5\nDisallow: /x\n\nUser-agent: other\nCrawl-delay: 7\n');
  assert.equal(robotsCrawlDelay(r, 'SiteAuditCrawler'), 2.5);
  assert.equal(robotsCrawlDelay(r, 'SomeoneElse'), 20);
  assert.equal(robotsCrawlDelay(parseRobots('User-agent: *\nDisallow:\n'), 'SiteAuditCrawler'), 0);
  assert.equal(robotsCrawlDelay(parseRobots('User-agent: *\nCrawl-delay: soon\n'), 'SiteAuditCrawler'), 0, 'a value that is not a number is no delay');
  assert.equal(robotsCrawlDelay(parseRobots('User-agent: SiteAuditCrawler\nDisallow: /\n\nUser-agent: *\nCrawl-delay: 9\n'), 'SiteAuditCrawler'), 0, 'the specific group wins whole: it declares none');
  assert.equal(robotsCrawlDelay({ groups: [], sitemaps: [] }, 'SiteAuditCrawler'), 0);
});

test('a Crawl-delay spaces the request starts and holds the crawl to one request at a time', async () => {
  const w = world({ count: 6, latency: 100, robots: 'User-agent: *\nCrawl-delay: 3\n' });
  const db = await run(w, { concurrency: 5 });
  assert.ok(gaps(w).length >= 6);
  assert.ok(gaps(w).every((g) => g >= 3000), `gaps: ${gaps(w)}`);
  assert.ok(w.log.every((n) => n === 1), 'never two requests at once');
  const all = w.starts.map((s, i, a) => (i ? s.at - a[i - 1].at : Infinity)).slice(1);
  assert.ok(w.starts.length > 8 && all.every((g) => g >= 3000), `every request after robots.txt (sitemaps, probes, pages) is spaced: ${all}`);
  const d = JSON.parse(meta(db, 'crawl_delay'));
  assert.deepEqual({ declared_s: d.declared_s, applied_ms: d.applied_ms, capped: d.capped, respected: d.respected }, { declared_s: 3, applied_ms: 3000, capped: false, respected: true });
  assert.ok(Number(meta(db, 'crawl_delay_waited_ms')) >= 3000 * 6, 'the crawl says how long it waited');
  assert.equal(meta(db, 'max_parallel'), '1');
});

test('the crawler\'s own group beats *, and a delay over 10 s is capped at 10 s', async () => {
  const own = world({ count: 2, latency: 10, robots: 'User-agent: *\nCrawl-delay: 20\n\nUser-agent: SiteAuditCrawler\nCrawl-delay: 2\n' });
  const dbOwn = await run(own);
  assert.equal(JSON.parse(meta(dbOwn, 'crawl_delay')).applied_ms, 2000);
  const big = world({ count: 2, latency: 10, robots: 'User-agent: *\nCrawl-delay: 60\n' });
  const dbBig = await run(big);
  const d = JSON.parse(meta(dbBig, 'crawl_delay'));
  assert.deepEqual({ declared_s: d.declared_s, applied_ms: d.applied_ms, capped: d.capped }, { declared_s: 60, applied_ms: 10000, capped: true });
  assert.ok(gaps(big).every((g) => g >= 10000));
});

test('respectCrawlDelay: false crawls at full speed and says the delay was ignored', async () => {
  const w = world({ count: 8, latency: 100, robots: 'User-agent: *\nCrawl-delay: 5\n' });
  const db = await run(w, { init: { respectCrawlDelay: false } });
  assert.ok(Math.max(...w.log) > 1, 'requests ran in parallel');
  const d = JSON.parse(meta(db, 'crawl_delay'));
  assert.deepEqual({ declared_s: d.declared_s, applied_ms: d.applied_ms, respected: d.respected }, { declared_s: 5, applied_ms: 0, respected: false });
  assert.equal(meta(db, 'crawl_delay_waited_ms'), undefined);
});

test('a site without Crawl-delay is crawled as before', async () => {
  const w = world({ count: 4, latency: 10, robots: 'User-agent: *\nDisallow: /private\n' });
  const db = await run(w);
  assert.equal(JSON.parse(meta(db, 'crawl_delay')).applied_ms, 0);
  assert.ok(Math.max(...w.log) > 1);
});

test('the deadline still stops a delayed crawl, which resumes where it stopped', async () => {
  const w = world({ count: 6, latency: 100, robots: 'User-agent: *\nCrawl-delay: 10\n' });
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  await initCrawl(db, { start: `${ORIGIN}/`, external: false, fetch: w.fetch, now: w.now, sleep: w.sleep });
  w.advance(10_000); // the time between two calls: the first request is due at once
  // 3 real seconds left, 10 virtual seconds between two requests: the second request is not started.
  const first = await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, size: 100, concurrency: 5, deadline: Date.now() + 3000 });
  assert.equal(first.done, false);
  assert.ok(first.processed >= 1 && first.processed < 7, `processed ${first.processed}`);
  assert.ok(first.queued > 0, 'URLs are left in the queue');
  for (let i = 0; i < 50; i++) if ((await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, size: 100, concurrency: 5 })).done) break;
  const urls = db.prepare("SELECT count(*) AS n FROM pages WHERE internal = 1 AND status = 200").get().n;
  assert.equal(urls, 7, 'the home page and the six others, each read once');
  assert.equal(db.prepare("SELECT count(*) AS n FROM frontier WHERE state < 2").get().n, 0);
});
