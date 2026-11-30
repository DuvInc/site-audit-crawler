// Packed links (schema.mjs): one row per page instead of one per link, read through the `links` and
// `links_in` views. What must hold: every query of a crawl and its analysis reads the links in one pass
// (the plan guard), a page with more links than a row holds is split and read back whole, a crawl made
// before is moved without losing a link, and a second analysis writes nothing that did not change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { startFixtureSite } from './fixture-site.mjs';
import { SCHEMA, LINKS_PER_PART, initCrawl, crawlBatch, analyzeDb, assertLinearOverLinks, upgradeLinkStorage, importSearchConsoleDb, buildLinkTargets } from '../lib/core.mjs';


/** A node:sqlite handle that sends every read of the links through the plan guard before running it. */
function guarded() {
  const raw = new DatabaseSync(':memory:');
  const checked = new Set();
  return {
    raw,
    checked,
    exec: (q) => raw.exec(q),
    prepare(q) {
      if (/\b(links(_in)?|gsc_queries)\b/.test(q) && /^\s*(SELECT|WITH)\b/i.test(q)) {
        assertLinearOverLinks(raw, q);
        checked.add(q);
      }
      return raw.prepare(q);
    },
  };
}

async function crawlAll(db, start, opts = {}) {
  await initCrawl(db, { start, ...opts });
  for (;;) if ((await crawlBatch(db, { size: 50 })).done) break;
}

test('every query of a crawl and its analysis reads the links and Search Console queries in one pass', async () => {
  const site = await startFixtureSite();
  try {
    const db = guarded();
    db.exec(SCHEMA);
    await crawlAll(db, `${site.origin}/`);
    analyzeDb(db);
    // Search Console joined, then analysed again: the order a hosted crawl runs them in.
    const o = site.origin;
    const row = (keys, clicks, impressions, position) => ({ keys, clicks, impressions, ctr: clicks / impressions, position });
    const transport = async (path, body) => {
      if (path.endsWith('/sitemaps')) return { sitemap: [] };
      if (path === 'v1/urlInspection/index:inspect') return { inspectionResult: { indexStatusResult: { verdict: 'PASS' } } };
      const dims = (body?.dimensions ?? []).join();
      if (!dims) return { rows: [row([], 5, 500, 9)] };
      if (dims === 'page') return { rows: [row([`${o}/`], 3, 300, 9), row([`${o}/about`], 2, 200, 12)] };
      if (dims === 'page,query') return { rows: [row([`${o}/`, 'widgets'], 3, 300, 9), row([`${o}/about`, 'widgets'], 1, 100, 14), row([`${o}/about`, 'about widgets'], 1, 100, 10)] };
      return { rows: [row(['widgets'], 4, 400, 10)] };
    };
    await importSearchConsoleDb(db, { transport, property: 'sc-domain:localhost', inspect: 0, today: new Date('2026-06-04T12:00:00Z') });
    analyzeDb(db);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM gsc_queries WHERE url = ?").get(`${o}/about`).n, 2);
    // The guard saw the rules that join links to pages (broken links, anchors, og:image...), not a handful.
    assert.ok(db.checked.size >= 15, `only ${db.checked.size} link queries were checked`);
    assert.ok(db.raw.prepare('SELECT count(*) AS n FROM links').get().n > 50);
  } finally {
    await site.close();
  }
});

test('the plan guard refuses a query that reads every link once per page', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const bad = [
    // starts from pages, reaches links on dst: the view is read again for each page (SQLite usually turns a
    // plain JOIN around by itself; CROSS JOIN keeps the order written, as a careless query may)
    "SELECT p.url, count(*) FROM pages p CROSS JOIN links l ON l.dst = p.url WHERE p.status = 404 GROUP BY p.url",
    "SELECT p.url, (SELECT count(*) FROM links l WHERE l.dst = p.url) FROM pages p",
    // a correlated subquery over links
    "SELECT url FROM pages p WHERE NOT EXISTS (SELECT 1 FROM links l WHERE l.dst = p.url)",
  ];
  for (const q of bad) assert.throws(() => assertLinearOverLinks(db, q), /once per row/, q);
  const good = [
    "SELECT p.url, count(*) FROM links l CROSS JOIN pages p ON p.url = l.dst WHERE p.status = 404 GROUP BY p.url",
    "SELECT url FROM pages WHERE url NOT IN (SELECT dst FROM links)",
    "SELECT * FROM links WHERE src = 'https://a/'",
    "SELECT * FROM links_in WHERE dst = 'https://a/'",
    "SELECT p.url, l.dst FROM pages p JOIN links l ON l.src = p.url",
  ];
  for (const q of good) assert.doesNotThrow(() => assertLinearOverLinks(db, q), q);
});

test('a page with more links than a row holds is split, and read back whole and in order', async () => {
  const n = LINKS_PER_PART * 2 + 200;
  const body = `<html><head><title>Many links</title></head><body><main>${Array.from({ length: n }, (_, i) => `<a href="/p${i}">Page ${i}</a>`).join(' ')}</main></body></html>`;
  const server = createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(body);
    res.writeHead(404, { 'content-type': 'text/html' }).end('<html><body>gone</body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const start = `http://localhost:${server.address().port}/`;
  try {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA);
    await crawlAll(db, start, { max: 20, external: false });
    analyzeDb(db);
    assert.equal(db.prepare('SELECT count(*) AS n FROM link_rows WHERE src = ?').get(start).n, 3);
    const out = db.prepare("SELECT dst FROM links WHERE src = ? AND type = 'hyperlink'").all(start).map((r) => new URL(r.dst).pathname);
    assert.equal(out.length, n);
    assert.equal(out[0], '/p0');
    assert.equal(out[n - 1], `/p${n - 1}`);
    // who links to a crawled page: a lookup through link_targets
    assert.deepEqual(db.prepare('SELECT src, anchor FROM links_in WHERE dst = ?').all(new URL('/p3', start).href).map((r) => ({ ...r })), [{ src: start, anchor: 'Page 3' }]);
  } finally {
    server.close();
  }
});

test('a crawl made with a links table is moved to packed rows without losing a link', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE links (src TEXT, dst TEXT, type TEXT, anchor TEXT, alt TEXT, has_alt INTEGER, dims INTEGER, rel TEXT, nofollow INTEGER DEFAULT 0, position TEXT, target TEXT);`);
  const ins = db.prepare('INSERT INTO links VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const rows = [];
  for (let p = 0; p < 4; p++) for (let i = 0; i < (p === 2 ? LINKS_PER_PART + 3 : 5); i++) rows.push([`https://a/${p}`, `https://a/t${i % 7}`, i % 3 ? 'hyperlink' : 'image', `x${i}`, null, i % 2, null, null, i % 2, 'content', null]);
  for (const r of rows) ins.run(...r);
  const before = db.prepare('SELECT src, dst, type, anchor, has_alt, nofollow, position FROM links ORDER BY src, rowid').all().map((r) => ({ ...r }));
  assert.equal(upgradeLinkStorage(db), true);
  assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name = 'links'").get().type, 'view');
  const after = db.prepare('SELECT src, dst, type, anchor, has_alt, nofollow, position FROM links').all().map((r) => ({ ...r }));
  assert.deepEqual(after, before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM link_rows WHERE src = 'https://a/2'").get().n, 2);
  assert.equal(upgradeLinkStorage(db), false, 'a second call has nothing to do');
  // who links to a page answers at once, before any new analysis
  db.exec('CREATE TABLE pages (url TEXT PRIMARY KEY)');
  for (const u of ['https://a/0', 'https://a/1', 'https://a/2', 'https://a/3', 'https://a/t1']) db.prepare('INSERT INTO pages VALUES (?)').run(u);
  buildLinkTargets(db);
  assert.deepEqual(db.prepare("SELECT DISTINCT src FROM links_in WHERE dst = 'https://a/t1' ORDER BY src").all().map((r) => r.src), ['https://a/0', 'https://a/1', 'https://a/2', 'https://a/3']);
});

test('a second analysis of the same crawl rewrites no page and no link target', async () => {
  const site = await startFixtureSite();
  try {
    const raw = new DatabaseSync(':memory:');
    let counting = false;
    const written = {};
    const db = {
      exec: (q) => raw.exec(q),
      prepare(q) {
        const st = raw.prepare(q);
        const table = q.match(/^\s*(?:UPDATE|INSERT OR REPLACE INTO|DELETE FROM)\s+(pages|link_targets)\b/i)?.[1];
        if (!table) return st;
        return new Proxy(st, {
          get(t, k) {
            if (k !== 'run') return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
            return (...a) => {
              const r = t.run(...a);
              if (counting) written[table] = (written[table] ?? 0) + Number(r.changes);
              return r;
            };
          },
        });
      },
    };
    db.exec(SCHEMA);
    await crawlAll(db, `${site.origin}/`);
    analyzeDb(db);
    const targets = raw.prepare('SELECT count(*) AS n FROM link_targets').get().n;
    assert.ok(targets > 10);
    counting = true;
    analyzeDb(db);
    assert.deepEqual(written, {});
    assert.equal(raw.prepare('SELECT count(*) AS n FROM link_targets').get().n, targets);
  } finally {
    await site.close();
  }
});


test('without a fetch of its own, the crawl calls the global fetch the way a Worker requires', async () => {
  const site = await startFixtureSite();
  const real = globalThis.fetch;
  // workerd refuses a fetch called as a method of another object ("Illegal invocation").
  globalThis.fetch = function (...a) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return real(...a);
  };
  try {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA);
    await crawlAll(db, `${site.origin}/`);
    assert.equal(db.prepare('SELECT status FROM pages WHERE url = ?').get(`${site.origin}/`).status, 200);
  } finally {
    globalThis.fetch = real;
    await site.close();
  }
});
