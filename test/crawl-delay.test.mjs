// Crawl-delay: a declared bot respects the delay robots.txt asks of it. Fake server, virtual clock, nothing waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, initCrawl, crawlBatch, analyzeDb } from '../lib/core.mjs';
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

test('robots.txt counts as a request: the next one waits its turn after it', async () => {
  const w = world({ count: 2, latency: 10, robots: 'User-agent: *\nCrawl-delay: 3\n' });
  await run(w);
  // robots.txt is answered at virtual time 0 (the fake server does not log it): nothing else starts before 3 s.
  assert.ok(w.starts[0].at >= 3000, `first request after robots.txt at ${w.starts[0].at} ms`);
});

test('initCrawl with a deadline stops reading sitemaps, counts what it left, and still finishes', async () => {
  const w = world({ count: 2, latency: 10, robots: 'User-agent: *\nCrawl-delay: 10\n' });
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  // The deadline is already past: no sitemap is read (the three usual locations are counted as unread).
  await initCrawl(db, { start: `${ORIGIN}/`, external: false, fetch: w.fetch, now: w.now, sleep: w.sleep, deadline: Date.now() - 1 });
  assert.equal(meta(db, 'sitemaps_unread'), '3');
  assert.ok(!w.starts.some((s) => /sitemap/.test(s.path)), 'no sitemap was requested');
  assert.ok(meta(db, 'ai_readiness'), 'the rest of the start still ran');
  for (let i = 0; i < 20; i++) if ((await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, size: 100 })).done) break;
  assert.equal(db.prepare("SELECT count(*) AS n FROM pages WHERE internal = 1 AND status = 200").get().n, 3, 'the crawl goes on from the links');
  // Without a deadline every sitemap location is tried and nothing is counted as unread.
  const w2 = world({ count: 1, latency: 10, robots: 'User-agent: *\nCrawl-delay: 2\n' });
  const db2 = await run(w2);
  assert.equal(meta(db2, 'sitemaps_unread'), undefined);
  assert.equal(w2.starts.filter((s) => /sitemap/.test(s.path)).length, 3);
});

test('stop ends a crawl with what it read and says how much was left', async () => {
  const w = world({ count: 6, latency: 100, robots: 'User-agent: *\nCrawl-delay: 10\n' });
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  await initCrawl(db, { start: `${ORIGIN}/`, external: false, fetch: w.fetch, now: w.now, sleep: w.sleep });
  w.advance(10_000);
  const first = await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, size: 100, deadline: Date.now() + 3000 });
  assert.equal(first.done, false);
  const requests = w.starts.length;
  const stopped = await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, stop: 'time_budget' });
  assert.equal(stopped.done, true);
  assert.equal(w.starts.length, requests, 'no request after the stop');
  assert.equal(meta(db, 'phase'), 'finished');
  const info = JSON.parse(meta(db, 'stopped_early'));
  assert.equal(info.reason, 'time_budget');
  assert.ok(info.unread >= 1, `unread ${info.unread}`);
  assert.equal(db.prepare('SELECT count(*) AS n FROM frontier WHERE state = 3').get().n, info.unread);
  assert.equal(db.prepare('SELECT count(*) AS n FROM frontier WHERE state < 2').get().n, 0);
  // The analysis runs on what was read, and a second stop changes nothing.
  assert.ok(analyzeDb(db).summary.html_pages.total >= 1);
  await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, stop: true });
  assert.equal(JSON.parse(meta(db, 'stopped_early')).reason, 'time_budget');
});

test('the last request start survives a new process: a restart does not open with a request out of turn', async () => {
  const w = world({ count: 3, latency: 10, robots: 'User-agent: *\nCrawl-delay: 5\n' });
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  await initCrawl(db, { start: `${ORIGIN}/`, external: false, fetch: w.fetch, now: w.now, sleep: w.sleep });
  const lastOfInit = w.starts.at(-1).at;
  const requestsOfInit = w.starts.length;
  // Another handle on the same database: what a new isolate holds. It knows nothing but the meta.
  const handle = { prepare: (q) => db.prepare(q), exec: (q) => db.exec(q) };
  for (let i = 0; i < 20; i++) if ((await crawlBatch(handle, { fetch: w.fetch, now: w.now, sleep: w.sleep, size: 100 })).done) break;
  const firstOfBatch = w.starts[requestsOfInit].at;
  assert.ok(firstOfBatch - lastOfInit >= 5000 - 50, `the first page started ${firstOfBatch - lastOfInit} ms after the last request of the start`);
});
