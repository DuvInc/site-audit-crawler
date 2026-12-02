// A fake server for crawl tests: a home page linked to `count` pages, a latency that grows with the requests
// it holds at once (a small server queueing), and a virtual clock the crawler reads through its `now` and
// `sleep` options, so nothing waits for real. No network.
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, initCrawl, crawlBatch, analyzeDb } from '../lib/core.mjs';

export const ORIGIN = 'https://example.com';
const tick = () => new Promise((r) => setImmediate(r));
const filler = (seed) => Array.from({ length: 240 }, (_, i) => `word${(i * 7 + seed) % 97}`).join(' ');
const page = (n, links = []) => `<!doctype html><html lang="en"><head><title>Page ${n} of the fixture</title><meta name="description" content="A description for page ${n} of the fixture site, long enough."></head><body><main><h1>Page ${n}</h1><p>${filler(n)}</p>${links.map((l) => `<a href="${l}">link ${l}</a>`).join(' ')}</main></body></html>`;
export const html = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

/**
 * A site of `count` pages linked from the home page, on a virtual clock. A request holds the server for
 * `latency` ms times the requests in flight when it started (a small server queueing), so five at once are
 * five times slower than one alone. `log` holds how many requests the server held at each start.
 */
export function world({ count = 12, latency = 300, fail = () => false, external = null, robots = null } = {}) {
  let clock = 0;
  let inflight = 0;
  const log = [];
  const starts = []; // the virtual time each request to the site started, robots.txt left out
  const paths = Array.from({ length: count }, (_, i) => `/p${i + 1}`);
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin !== ORIGIN) return external ? external(u, init) : new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
    if (u.pathname === '/robots.txt' && robots !== null) return new Response(robots, { status: 200, headers: { 'content-type': 'text/plain' } });
    inflight++;
    log.push(inflight);
    starts.push({ path: u.pathname, at: clock });
    const mine = inflight;
    await tick(); // the other workers start their request in this tick
    clock += latency * Math.max(mine, inflight);
    inflight--;
    if (u.pathname === '/') return html(page(0, paths));
    if (paths.includes(u.pathname)) return fail(u.pathname) ? new Response('boom', { status: 503 }) : html(page(Number(u.pathname.slice(2))));
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  const clockApi = { now: () => clock, sleep: async (ms) => { clock += ms; await tick(); } };
  return { fetch, log, starts, ...clockApi, advance: (ms) => { clock += ms; } };
}

export async function run(w, { concurrency = 5, init = {}, batch = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  await initCrawl(db, { start: `${ORIGIN}/`, external: false, fetch: w.fetch, now: w.now, sleep: w.sleep, ...init });
  for (let guard = 0; guard < 50; guard++) {
    if ((await crawlBatch(db, { fetch: w.fetch, now: w.now, sleep: w.sleep, concurrency, size: 100, ...batch })).done) break;
  }
  analyzeDb(db);
  return db;
}
export const fired = (db, code) => db.prepare('SELECT url, detail FROM issues WHERE code = ?').all(code).map((r) => ({ ...r }));
export const meta = (db, key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;

