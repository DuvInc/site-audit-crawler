// Packed links (schema.mjs): one row per page instead of one per link, read through the `links` and
// `links_in` views. What must hold: every query of a crawl and its analysis reads the links in one pass
// (the plan guard), a page with more links than a row holds is split and read back whole, a crawl made
// before is moved without losing a link, and a second analysis writes nothing that did not change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { startFixtureSite } from './fixture-site.mjs';
import { SCHEMA, LINKS_PER_PART, PART_BYTES, MAX_URL, initCrawl, crawlBatch, analyzeDb, assertLinearOverLinks, upgradeLinkStorage, upgradeLinkViews, upgradeGscStorage, importSearchConsoleDb, buildLinkTargets, issueWriter } from '../lib/core.mjs';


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

test('links views of an older version gain the newest field, its packed rows read it as null', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  // What a version without link_only made: a view of ten fields over ten-item packed rows.
  db.exec(`DROP VIEW links_in; DROP VIEW links;
    CREATE VIEW links AS SELECT packed_links.src AS src, CAST(l.value->>0 AS TEXT) AS dst, CAST(l.value->>1 AS TEXT) AS type, CAST(l.value->>2 AS TEXT) AS anchor, CAST(l.value->>3 AS TEXT) AS alt, CAST(l.value->>4 AS INTEGER) AS has_alt, CAST(l.value->>5 AS INTEGER) AS dims, CAST(l.value->>6 AS TEXT) AS rel, CAST(l.value->>7 AS INTEGER) AS nofollow, CAST(l.value->>8 AS TEXT) AS position, CAST(l.value->>9 AS TEXT) AS target FROM link_rows packed_links, json_each(packed_links.links) l;`);
  db.prepare('INSERT INTO link_rows VALUES (?, 0, ?)').run('https://a/', JSON.stringify([['https://a/i.png', 'image', null, '', 1, 0, null, 0, 'content', null]]));
  assert.throws(() => db.prepare('SELECT link_only FROM links').all(), /no such column/);
  assert.equal(upgradeLinkViews(db), true);
  assert.deepEqual(db.prepare('SELECT dst, alt, has_alt, link_only FROM links').all().map((r) => ({ ...r })), [{ dst: 'https://a/i.png', alt: '', has_alt: 1, link_only: null }]);
  assert.equal(upgradeLinkViews(db), false, 'a second call has nothing to do');
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'links_in'").get(), 'links_in is back');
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

test('a second analysis of the same crawl rewrites no page, no link target and no issue', async () => {
  const site = await startFixtureSite();
  try {
    const raw = new DatabaseSync(':memory:');
    let counting = false;
    const written = {};
    const db = {
      exec: (q) => raw.exec(q),
      prepare(q) {
        const st = raw.prepare(q);
        const table = q.match(/^\s*(?:UPDATE|INSERT OR REPLACE INTO|INSERT INTO|DELETE FROM)\s+(pages|link_targets|issues)\b/i)?.[1];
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

test('a second analysis writes only the issues that changed, and ends with the rows a fresh one finds', async () => {
  const site = await startFixtureSite();
  try {
    const raw = new DatabaseSync(':memory:');
    const written = { insert: 0, delete: 0 };
    let counting = false;
    const db = {
      exec: (q) => raw.exec(q),
      prepare(q) {
        const st = raw.prepare(q);
        const kind = q.match(/^\s*(INSERT INTO|DELETE FROM)\s+issues\b/i)?.[1];
        if (!kind) return st;
        return new Proxy(st, {
          get(t, k) {
            if (k !== 'run') return typeof t[k] === 'function' ? t[k].bind(t) : t[k];
            return (...a) => {
              const r = t.run(...a);
              if (counting) written[kind.toUpperCase().startsWith('INSERT') ? 'insert' : 'delete'] += Number(r.changes);
              return r;
            };
          },
        });
      },
    };
    db.exec(SCHEMA);
    await crawlAll(db, `${site.origin}/`);
    analyzeDb(db);
    const rows = () => raw.prepare('SELECT url, code, category, priority, kind, label, detail FROM issues ORDER BY 1, 2, 7').all().map((r) => JSON.stringify(r));
    const before = rows();
    assert.ok(before.length > 10);
    // One page changes: its title now matches another page's, and its description goes.
    const [a, b] = raw.prepare("SELECT url, title FROM pages WHERE internal = 1 AND type = 'html' AND status = 200 AND title IS NOT NULL ORDER BY url LIMIT 2").all();
    raw.prepare('UPDATE pages SET title = ?, description = NULL, description_count = 0, description_len = 0 WHERE url = ?').run(b.title, a.url);
    counting = true;
    analyzeDb(db);
    counting = false;
    const after = rows();
    const changed = after.filter((r) => !before.includes(r)).length + before.filter((r) => !after.includes(r)).length;
    assert.ok(changed > 0, 'the change should move some issues');
    assert.equal(written.insert + written.delete, changed);
    // The same rows as an analysis that starts from an empty table.
    raw.exec('DROP TABLE issues');
    analyzeDb(db);
    assert.deepEqual(after, rows());
  } finally {
    await site.close();
  }
});

test('an issues table of another shape is replaced, not diffed against', () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE issues (url TEXT, code TEXT)');
  raw.exec("INSERT INTO issues VALUES ('https://a.test/', 'old')");
  const w = issueWriter(raw);
  w.put('https://a.test/', 'title_missing', 'Page titles', 'high', 'issue', 'Missing', null);
  w.finish();
  assert.deepEqual(raw.prepare('SELECT url, code, detail FROM issues').all().map((r) => ({ ...r })), [{ url: 'https://a.test/', code: 'title_missing', detail: null }]);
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

/** A tiny site: a start page linking to `n` children, each linking back home. */
async function smallSite(n, extra = '') {
  const server = createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(`<html><head><title>Home</title></head><body><main>${Array.from({ length: n }, (_, i) => `<a href="/c${i}">Child ${i}</a>`).join(' ')}${extra}<a href="/">Home</a></main></body></html>`);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head><title>Child</title></head><body><main><a href="/">Home</a></main></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { start: `http://localhost:${server.address().port}/`, close: () => server.close() };
}

test('a crawl that hit its page budget keeps saying so after a call that crashed before writing its counters', async () => {
  const site = await smallSite(10);
  try {
    const raw = new DatabaseSync(':memory:');
    let failCounters = false;
    const db = {
      exec: (q) => raw.exec(q),
      prepare(q) {
        const st = raw.prepare(q);
        if (!/INSERT OR REPLACE INTO meta/.test(q)) return st;
        return { ...st, get: st.get.bind(st), all: st.all.bind(st), run: (...a) => {
          // the end-of-call write of the counters dies (the step is killed): `seen` is the first it writes
          if (failCounters && a[0] === 'seen') throw new Error('killed');
          return st.run(...a);
        } };
      },
    };
    db.exec(SCHEMA);
    await initCrawl(db, { start: site.start, max: 3, external: false });
    failCounters = true;
    await assert.rejects(crawlBatch(db, { size: 50 }), /killed/);
    assert.equal(raw.prepare("SELECT value FROM meta WHERE key = 'skipped_over_max'").get()?.value, '1');
  } finally {
    site.close();
  }
});

test('two overlapping calls on one crawl run one after the other, within the page budget', async () => {
  const site = await smallSite(10);
  try {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA);
    await initCrawl(db, { start: site.start, max: 2, external: false });
    await Promise.all([crawlBatch(db, { size: 50 }), crawlBatch(db, { size: 50 })]);
    for (;;) if ((await crawlBatch(db, { size: 50 })).done) break;
    assert.equal(db.prepare('SELECT count(*) AS n FROM frontier').get().n, 2);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'seen'").get().value, '2');
    assert.equal(db.prepare('SELECT count(*) AS n FROM links WHERE src = ?').get(site.start).n, 11);
  } finally {
    site.close();
  }
});

test('a packed row stays under its byte limit, whatever the links hold', async () => {
  const long = 'x'.repeat(900);
  const huge = `<a href="/${'y'.repeat(50_000)}">${'z'.repeat(5000)}</a>`;
  const site = await smallSite(1200, huge);
  try {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA);
    // long anchors on every link: the byte limit, not the count, splits the rows
    const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<html><body><main>${Array.from({ length: 600 }, (_, i) => `<a href="/p${i}">${long}${i}</a>`).join('')}</main></body></html>`));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const start2 = `http://localhost:${server.address().port}/`;
    await crawlAll(db, start2, { max: 1, external: false });
    server.close();
    const sizes = db.prepare('SELECT length(CAST(links AS BLOB)) AS b FROM link_rows').all().map((r) => r.b);
    assert.ok(sizes.length >= 3, `600 links of 900 characters in ${sizes.length} rows`);
    assert.ok(Math.max(...sizes) <= PART_BYTES, `a row of ${Math.max(...sizes)} bytes`);
    // a 50,000-character URL is not stored nor followed (never cut: two URLs would become one); long anchors are cut
    const db2 = new DatabaseSync(':memory:');
    db2.exec(SCHEMA);
    await crawlAll(db2, site.start, { max: 1, external: false });
    const longest = db2.prepare('SELECT max(length(dst)) AS d, max(length(anchor)) AS a, count(*) AS n FROM links').get();
    assert.ok(longest.d <= MAX_URL && longest.a <= 1000, JSON.stringify(longest));
    assert.equal(longest.n, 1201, 'the 1,200 children and home, without the overlong URL');
  } finally {
    site.close();
  }
});

test('the views keep the old columns\' types and self links, and the guard tells one lookup from a loop', async () => {
  const site = await smallSite(2);
  try {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA);
    await crawlAll(db, site.start, { external: false });
    analyzeDb(db);
    // the start page links to itself: links_in counts it, as the links table did
    assert.equal(db.prepare('SELECT count(*) AS n FROM links_in WHERE dst = ? AND src = dst').get(site.start).n, 1);
    // nofollow = '0' compared as the INTEGER column it was
    assert.equal(db.prepare("SELECT count(*) AS n FROM links WHERE nofollow = '0'").get().n, db.prepare('SELECT count(*) AS n FROM links').get().n);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'link_targets'").get().value, 'ready');
    // one page by its URL, then one pass over the links: allowed
    assert.doesNotThrow(() => assertLinearOverLinks(db, `SELECT p.title, l.src FROM pages p CROSS JOIN links l ON l.dst = p.url WHERE p.url = '${site.start}'`));
    // links_in read whole: refused, with the way to do it
    assert.throws(() => assertLinearOverLinks(db, 'SELECT dst, count(*) FROM links_in GROUP BY dst'), /WHERE dst/);
    // a correlated range over the packed rows: refused
    assert.throws(() => assertLinearOverLinks(db, 'SELECT p.url, (SELECT count(*) FROM links l WHERE l.src > p.url) FROM pages p'), /once per row/);
  } finally {
    site.close();
  }
});

test('a crawl whose Search Console queries are a table is moved to packed rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE gsc_queries (url TEXT, query TEXT, clicks INTEGER, impressions INTEGER, position REAL)');
  const ins = db.prepare('INSERT INTO gsc_queries VALUES (?,?,?,?,?)');
  for (let i = 0; i < 30; i++) ins.run(`https://a/${i % 4}`, `q${i}`, i % 3, 10 + i, 4.5 + i / 10);
  const before = db.prepare('SELECT url, query, clicks, impressions, position FROM gsc_queries ORDER BY url, rowid').all().map((r) => ({ ...r }));
  assert.equal(upgradeGscStorage(db), true);
  assert.deepEqual(db.prepare('SELECT url, query, clicks, impressions, position FROM gsc_queries').all().map((r) => ({ ...r })), before);
  assert.equal(upgradeGscStorage(db), false);
});

test('a page whose write fails leaves the counters as they were, and the call ends without hanging', async () => {
  const site = await smallSite(6);
  try {
    const raw = new DatabaseSync(':memory:');
    let failPage = null;
    const db = {
      exec: (q) => raw.exec(q),
      prepare(q) {
        const st = raw.prepare(q);
        if (!/INSERT OR REPLACE INTO pages/.test(q)) return st;
        return { ...st, run: (...a) => { if (failPage && a[0] === failPage) throw new Error('disk'); return st.run(...a); } };
      },
    };
    db.exec(SCHEMA);
    await initCrawl(db, { start: site.start, max: 3, external: false });
    // the start page's write fails after it queued children and found the budget: none of that may stay
    failPage = site.start;
    await assert.rejects(crawlBatch(db, { size: 50, concurrency: 4 }), /disk/);
    assert.equal(raw.prepare("SELECT value FROM meta WHERE key = 'skipped_over_max'").get()?.value ?? '0', '0');
    assert.equal(raw.prepare("SELECT value FROM meta WHERE key = 'seen'").get().value, '1');
    // the next call reads the page again and finishes normally
    failPage = null;
    for (;;) if ((await crawlBatch(db, { size: 50 })).done) break;
    assert.equal(raw.prepare('SELECT count(*) AS n FROM pages').get().n, 3);
  } finally {
    site.close();
  }
});

test('a call whose deadline passed before it began does not finish a crawl with URLs still queued', async () => {
  const site = await smallSite(3);
  try {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA);
    await initCrawl(db, { start: site.start, external: false });
    const r = await crawlBatch(db, { size: 50, deadline: Date.now() - 1 });
    assert.equal(r.done, false);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'phase'").get().value, 'links');
  } finally {
    site.close();
  }
});

test('the plan guard binds parameters, and reads links_in only as one lookup', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  // with ? left unbound a Durable Object refuses even EXPLAIN: the guard binds them
  let bound = null;
  const strict = { prepare: (q) => { const st = db.prepare(q); return { all: (...p) => { bound = p.length; return st.all(...p); } }; } };
  assertLinearOverLinks(strict, "SELECT src FROM links_in WHERE dst = ? AND src != dst AND type = 'a?b' LIMIT ?");
  assert.equal(bound, 2);
  assert.throws(() => assertLinearOverLinks(db, "SELECT src FROM links_in WHERE dst > 'https://a/'"), /WHERE dst/);
  // one page by its URL (the covering index when only url is read) then one scan: allowed; a list of URLs: not
  assert.doesNotThrow(() => assertLinearOverLinks(db, "SELECT p.url, l.src FROM pages p CROSS JOIN links l ON l.dst = p.url WHERE p.url = 'https://a/'"));
  assert.throws(() => assertLinearOverLinks(db, "SELECT p.url, l.src FROM pages p CROSS JOIN links l ON l.dst = p.url WHERE p.url IN ('https://a/', 'https://b/')"), /once per row/);
});

test('two URLs that differ only far along stay two pages after a crawl is moved', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE links (src TEXT, dst TEXT, type TEXT, anchor TEXT, alt TEXT, has_alt INTEGER, dims INTEGER, rel TEXT, nofollow INTEGER DEFAULT 0, position TEXT, target TEXT);`);
  const base = `https://a/${'p'.repeat(5000)}`;
  for (const d of [`${base}1`, `${base}2`]) db.prepare("INSERT INTO links (src, dst, type) VALUES ('https://a/', ?, 'hyperlink')").run(d);
  upgradeLinkStorage(db);
  assert.equal(db.prepare('SELECT count(DISTINCT dst) AS n FROM links').get().n, 2);
});
