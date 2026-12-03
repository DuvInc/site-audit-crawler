// Time to first byte: what the crawl measures under parallel requests is not the server's speed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, initCrawl, crawlBatch, analyzeDb } from '../lib/core.mjs';
import { ORIGIN, html, world, run, fired, meta } from './fake-world.mjs';

test('a server that answers in 0.3 s alone is not slow because five requests ran at once', async () => {
  const w = world({ latency: 300 });
  const db = await run(w);
  const loaded = db.prepare("SELECT max(ttfb_ms) AS m FROM pages WHERE type = 'html'").get().m;
  assert.ok(loaded > 1800, `the premise: under load a page took ${loaded} ms`);
  assert.deepEqual(fired(db, 'ttfb_poor'), []);
  assert.deepEqual(fired(db, 'ttfb_needs_improvement'), []);
  const alone = db.prepare('SELECT url, ttfb_alone_ms FROM pages WHERE ttfb_alone_ms IS NOT NULL').all();
  assert.ok(alone.length > 0 && alone.length <= 10, 'a sample of the slowest pages was measured alone');
  assert.ok(alone.every((r) => r.ttfb_alone_ms === 300), `alone: ${JSON.stringify(alone)}`);
  assert.equal(meta(db, 'max_parallel'), '5');
});

test('the sequential re-measure never holds two requests at once', async () => {
  const w = world({ latency: 300 });
  await run(w);
  // The probe is the last requests of the crawl: every start after the crawl's last parallel one is alone.
  assert.deepEqual(w.log.slice(-10), Array(10).fill(1));
});

test('a server that really answers in 2 s is still reported, on the pages measured alone', async () => {
  const w = world({ latency: 2000 });
  const db = await run(w);
  const poor = fired(db, 'ttfb_poor');
  assert.ok(poor.length > 0 && poor.length <= 10, `${poor.length} findings, only on the sample`);
  assert.ok(poor.every((f) => f.detail.startsWith('2000 ms')), JSON.stringify(poor));
});

test('a crawl made one request at a time judges every page on its own figure, with no probe', async () => {
  const w = world({ latency: 900 });
  const db = await run(w, { concurrency: 1 });
  assert.equal(fired(db, 'ttfb_needs_improvement').length, 13); // the home page and the twelve others
  assert.equal(db.prepare('SELECT count(*) AS n FROM pages WHERE ttfb_alone_ms IS NOT NULL').get().n, 0);
});

test('the summary says under how many parallel requests the figures were taken', async () => {
  const w = world({ latency: 300 });
  const db = await run(w);
  const { summary } = analyzeDb(db);
  assert.equal(summary.response_time.parallel, 5);
  assert.equal(summary.response_time.probe.max_ms, 300);
  assert.match(summary.response_time.note, /5 parallel requests/);
});

test('a crawl that recorded no parallelism but has lone timings says its findings come from them', async () => {
  const w = world({ latency: 300 });
  const db = await run(w);
  // A crawl whose requests ran under an older version: no max_parallel. A host timed its slow pages alone since.
  db.prepare("DELETE FROM meta WHERE key = 'max_parallel'").run();
  db.prepare("UPDATE pages SET ttfb_alone_ms = 2400 WHERE url = 'https://example.com/p1'").run();
  const { summary } = analyzeDb(db);
  assert.equal(summary.response_time.parallel, null);
  assert.equal(summary.response_time.judged_on, 'probe');
  assert.match(summary.response_time.note, /timed again one request at a time/);
  assert.doesNotMatch(summary.response_time.note, /are not judged: crawl again/);
  assert.ok(fired(db, 'ttfb_poor').some((f) => f.url === 'https://example.com/p1'));
});

test('a page that answered 503 once is timed on the request that worked, not on the retry wait', async () => {
  let failed = false;
  const w = world({ count: 1, latency: 100, fail: (p) => p === '/p1' && !failed && (failed = true) });
  const db = await run(w, { concurrency: 1 });
  assert.equal(db.prepare("SELECT ttfb_ms FROM pages WHERE url = 'https://example.com/p1'").get().ttfb_ms, 100);
});

test('an external URL reached through a redirect has no TTFB: the figure would count every hop', async () => {
  const seen = (u, init) => {
    const res = new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
    if (u.pathname === '/moved') Object.defineProperty(res, 'redirected', { value: true });
    return res;
  };
  const w = world({ count: 0, latency: 50, external: seen });
  const home = `<!doctype html><html><head><title>Home</title></head><body><main><a href="https://other.example.org/moved">a</a> <a href="https://other.example.org/direct">b</a></main></body></html>`;
  const base = w.fetch;
  w.fetch = async (url, init) => (url === `${ORIGIN}/` ? html(home) : base(url, init));
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  await initCrawl(db, { start: `${ORIGIN}/`, external: true, fetch: w.fetch });
  for (let i = 0; i < 20; i++) if ((await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, concurrency: 1, size: 100 })).done) break;
  const by = Object.fromEntries(db.prepare("SELECT url, ttfb_ms, redirect_to FROM pages WHERE internal = 0").all().map((r) => [new URL(r.url).pathname, r.ttfb_ms]));
  assert.equal(by['/moved'], null);
  assert.ok(by['/direct'] >= 0);
});
