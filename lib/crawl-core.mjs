// Crawl one site into a crawl database, in batches that can run anywhere: a loop in Node (crawl.mjs),
// or one batch per step of a Cloudflare Workflow writing to a Durable Object. The queue lives in the
// database (`frontier`), so a batch that crashed halfway is simply claimed again by the next one.
//
// Breadth first from the start URL, then the sitemap URLs no link led to. Internal URLs are fetched
// one redirect hop at a time (redirect: 'manual'), so chains and loops are visible; external URLs
// are only checked (HEAD, then GET if HEAD is refused). Bodies are read with a byte cap.
//
// No Node import: `fetch` is injected, the database is a handle (see schema.mjs).
import { extract } from './extract.mjs';
import { LINKS_PER_PART, MAX_URL, PAGE_COLUMNS, packLink, packRows, readMeta, tx } from './schema.mjs';
import { parseRobots, robotsAllows, robotsCrawlDelay } from './robots.mjs';

export const CRAWL_DEFAULTS = {
  max: 5000,
  // Optional separate budget for images, stylesheets and scripts. Unset, every URL counts against `max`, as
  // before. Set, `max` counts pages only (everything a link, a redirect or a sitemap leads to that is not a
  // resource) and resources stop being read past `maxResources`: a site with a million images cannot spend
  // the page budget on them, nor run without bound.
  maxResources: null,
  concurrency: 5,
  external: true,
  userAgent: 'Mozilla/5.0 (compatible; SiteAuditCrawler/1.0; +https://github.com/DuvInc/site-audit-crawler)',
  // The token matched against robots.txt groups. Matching the whole user-agent string would let a
  // group named after a word of the URL above apply by accident.
  robotsToken: 'SiteAuditCrawler',
  timeoutMs: 20000,
  // Honour the Crawl-delay of the robots.txt group that matches the crawler: one request at a time, that many
  // seconds apart (CRAWL_DELAY_CAP_S at most). docs/crawl-timing.md.
  respectCrawlDelay: true,
  // How many of the slowest pages are timed again, one request at a time, when the crawl ran requests in
  // parallel (0: none). docs/crawl-timing.md says why a parallel timing is not a server's speed.
  ttfbProbe: 10,
  // Googlebot reads the first 2 MB of an HTML document (uncompressed); we read a little more so the
  // size control still sees pages over the limit, and never hold an unbounded body in memory.
  maxBodyBytes: 5 * 1024 * 1024,
  maxSitemaps: 100,
};

/** The longest Crawl-delay honoured, in seconds: a site that asks for more is read at this pace, and says so in the crawl's meta. */
export const CRAWL_DELAY_CAP_S = 10;

// Bots whose robots.txt treatment the audit reports. Tokens as their operators document them.
export const AI_BOTS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'Applebot-Extended', 'CCBot', 'Bytespider', 'meta-externalagent', 'Amazonbot'];

const bare = (h) => h.replace(/^www\./, '');
const errName = (e) => e?.cause?.code ?? e?.name ?? String(e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (v) => (v === undefined || v === null ? null : typeof v === 'boolean' ? Number(v) : typeof v === 'object' ? JSON.stringify(v) : v);
const typeOf = (ct, hint) => {
  if (/html/i.test(ct)) return 'html';
  if (/^image\//i.test(ct)) return 'image';
  if (/css/i.test(ct)) return 'css';
  if (/javascript|ecmascript/i.test(ct)) return 'js';
  if (/pdf/i.test(ct)) return 'pdf';
  return ct ? 'other' : ({ image: 'image', css: 'css', js: 'js', 'og-image': 'image' }[hint] ?? 'unknown');
};
const regex = (r) => (r ? { source: r.source, flags: r.flags } : null);
const unregex = (r) => (r ? new RegExp(r.source, r.flags) : null);

/**
 * Read a response body up to `max` bytes, then cancel the stream. Never `text()` first and measure
 * after: a hostile or broken server can send gigabytes.
 * @returns {Promise<{ bytes: Uint8Array, truncated: boolean }>}
 */
export async function readBounded(res, max) {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      chunks.push(value.subarray(0, max - size));
      size = max;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return { bytes, truncated };
}

/** The settings a crawl was started with, as initCrawl stored them. */
export function crawlSettings(db) {
  const raw = readMeta(db).crawl_settings;
  if (!raw) throw new Error('This database has no crawl: call initCrawl first.');
  const s = JSON.parse(raw);
  return { ...s, include: unregex(s.include), exclude: unregex(s.exclude) };
}

/** Link types that lead to a resource rather than a page. */
const RESOURCE_HINTS = new Set(['image', 'css', 'js', 'og-image']);

function context(db, o = {}) {
  const s = crawlSettings(db);
  // Bound: called as c.fetch(...), an unbound global fetch throws "Illegal invocation" in a Worker (every URL then
  // read as a connection error). Found 2026-11-30 running the crawler in workerd without a fetch of its own.
  const fetch = o.fetch ?? globalThis.fetch.bind(globalThis);
  const host = bare(new URL(s.start).hostname);
  const isInternal = (u) => bare(new URL(u).hostname) === host;
  const headers = { 'user-agent': s.userAgent, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'en' };
  const timeout = () => AbortSignal.timeout(s.timeoutMs);
  // Injected so a test never waits for real; the clock measures durations, the deadline stays on Date.now().
  const now = o.now ?? (() => performance.now());
  const wait = o.sleep ?? sleep;
  const setMeta = db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)');
  const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const insertFrontier = db.prepare('INSERT OR IGNORE INTO frontier (url, source, type_hint, state, seq) VALUES (?, ?, ?, 0, ?)');
  // The queue's counters live in memory for the length of a call and are written once at its end (flush):
  // writing them for every URL queued, and for every link past the budget, cost 20 to 25 writes a page.
  // `seen*` are counted again from the queue each time, so a call that crashed before its flush loses
  // nothing. The `skipped*` counts are statistics a crash can only make low, but that a budget was hit at all
  // is not: it says the crawl covers part of the site (a host stops verifying fixes on pages it did not read).
  // So the first skip is written at once, in the transaction of the page that found it.
  const RESOURCE_SQL = `coalesce(type_hint, '') IN (${[...RESOURCE_HINTS].map((h) => `'${h}'`).join(',')})`;
  const counts = {
    seen: db.prepare('SELECT count(*) AS n FROM frontier').get().n,
    seen_pages: db.prepare(`SELECT count(*) AS n FROM frontier WHERE NOT ${RESOURCE_SQL}`).get().n,
    seen_resources: db.prepare(`SELECT count(*) AS n FROM frontier WHERE ${RESOURCE_SQL}`).get().n,
    skipped_over_max: Number(getMeta.get('skipped_over_max')?.value ?? 0),
    skipped_resources_over_max: Number(getMeta.get('skipped_resources_over_max')?.value ?? 0),
  };
  const counter = (key) => counts[key] ?? Number(getMeta.get(key)?.value ?? 0);
  const bump = (key) => {
    counts[key]++;
    if (counts[key] === 1 && key.startsWith('skipped')) setMeta.run(key, '1');
  };
  const flush = () => {
    const split = s.maxResources !== null && s.maxResources !== undefined;
    const keys = ['seen', 'skipped_over_max', ...(split ? ['seen_pages', 'seen_resources', 'skipped_resources_over_max'] : [])];
    for (const k of keys) if (getMeta.get(k)?.value !== String(counts[k])) setMeta.run(k, String(counts[k]));
  };
  // What a page's transaction changed in the counters is undone with it when it rolls back.
  const snapshot = () => ({ ...counts });
  const restore = (saved) => Object.assign(counts, saved);
  // Crawl-delay: request starts to the site are at least `delayMs` apart. The next start is reserved before the
  // wait, so requests that overlap still queue in order. The last start is kept per database across calls (a
  // Workflow step runs one call after another in one process); a new process starts without waiting.
  // After a restart the last start comes from the meta, where each call leaves it: a new process does not open
  // with a request the site was told it would not get yet.
  let state = paceStates.get(db);
  if (!state) {
    const stored = Number(getMeta.get('crawl_delay_last_start')?.value);
    state = { last: Number.isFinite(stored) && stored > 0 ? now() - (Date.now() - stored) : -Infinity, waited: 0, written: 0 };
    paceStates.set(db, state);
  }
  const c = { s, fetch, host, isInternal, headers, timeout, now, wait, setMeta, counter, bump, flush, snapshot, restore, insertFrontier, delayMs: 0 };
  /** Wait for this request's turn. False, without waiting, when the turn comes after the deadline: the caller stops and the URL stays queued. */
  c.pace = async (deadline) => {
    if (!c.delayMs) return true;
    const at = Math.max(now(), state.last + c.delayMs);
    const ms = at - now();
    if (ms > 0 && deadline && Date.now() + ms > deadline) return false;
    state.last = at;
    if (ms > 0) {
      state.waited += ms;
      await wait(ms);
    }
    return true;
  };
  // The time spent waiting for the delay, added up in the meta: that is what says the crawl was slowed by it.
  /** A request to the site started now, outside `pace` (robots.txt, before the delay was known). */
  c.started = () => {
    state.last = now();
  };
  c.flushDelay = () => {
    // Where the last request started, as a date: what the next process reads (written only when a delay applies).
    if (c.delayMs && Number.isFinite(state.last)) {
      const at = String(Math.round(Date.now() - (now() - state.last)));
      if (getMeta.get('crawl_delay_last_start')?.value !== at) setMeta.run('crawl_delay_last_start', at);
    }
    if (state.waited === state.written) return;
    setMeta.run('crawl_delay_waited_ms', String(Math.round(Number(getMeta.get('crawl_delay_waited_ms')?.value ?? 0) + state.waited - state.written)));
    state.written = state.waited;
  };
  return c;
}
const paceStates = new WeakMap();

/** The delay to honour between two requests, in ms, from the robots.txt group of the crawler. */
function crawlDelay(robots, s) {
  const declared = robotsCrawlDelay(robots, s.robotsToken);
  const respected = s.respectCrawlDelay !== false;
  return { declared_s: declared, applied_ms: respected ? Math.round(Math.min(declared, CRAWL_DELAY_CAP_S) * 1000) : 0, capped: declared > CRAWL_DELAY_CAP_S, respected };
}


/**
 * Add a URL to the queue unless it was seen, is filtered out, or its budget is spent. With `maxResources`,
 * pages and resources have their own budgets (`seen_pages`, `seen_resources`); `seen` is always the total.
 */
function enqueue(db, c, url, source, typeHint) {
  if (source !== 'start' && c.isInternal(url) && ((c.s.include && !c.s.include.test(url)) || (c.s.exclude && c.s.exclude.test(url)))) return;
  const seen = c.counter('seen');
  if (db.prepare('SELECT 1 FROM frontier WHERE url = ?').get(url)) return;
  const split = c.s.maxResources !== null && c.s.maxResources !== undefined;
  const resource = split && RESOURCE_HINTS.has(typeHint);
  const key = !split ? 'seen' : resource ? 'seen_resources' : 'seen_pages';
  if (c.counter(key) >= (resource ? c.s.maxResources : c.s.max)) {
    c.bump(resource ? 'skipped_resources_over_max' : 'skipped_over_max');
    return;
  }
  c.insertFrontier.run(url, source, typeHint ?? null, seen);
  c.bump('seen');
  if (split) c.bump(key);
}

/**
 * Start a crawl in an empty crawl database: robots.txt, sitemaps, the soft-404 and AI-readiness
 * probes, and the start URL in the queue. Safe to call again on the same database (it re-reads robots.txt).
 * @param {object} db    a crawl database handle with the schema applied
 * @param {object} o     the crawl options: start, max, external, include, exclude, userAgent, robotsToken, timeoutMs, maxBodyBytes, respectCrawlDelay
 * @param {Function} [o.fetch]
 */
export async function initCrawl(db, o) {
  const opt = { ...CRAWL_DEFAULTS, ...o };
  const START = new URL(opt.start).href;
  const settings = {
    start: START,
    max: opt.max,
    maxResources: opt.maxResources ?? null,
    external: opt.external,
    include: regex(opt.include),
    exclude: regex(opt.exclude),
    userAgent: opt.userAgent,
    robotsToken: opt.robotsToken,
    timeoutMs: opt.timeoutMs,
    respectCrawlDelay: opt.respectCrawlDelay,
    maxBodyBytes: opt.maxBodyBytes,
    maxSitemaps: opt.maxSitemaps,
  };
  db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('crawl_settings', JSON.stringify(settings));
  const c = context(db, opt);
  const { setMeta, headers, timeout, fetch } = c;
  const origin = new URL(START).origin;
  const read = async (res) => new TextDecoder().decode((await readBounded(res, settings.maxBodyBytes)).bytes);

  setMeta.run('start_url', START);
  setMeta.run('host', c.host);
  setMeta.run('user_agent', settings.userAgent);
  setMeta.run('started_at', new Date().toISOString());
  setMeta.run('phase', 'links');

  // robots.txt
  let robots = { groups: [], sitemaps: [] };
  let robotsTxt = '';
  try {
    const res = await fetch(`${origin}/robots.txt`, { headers, signal: timeout() });
    robotsTxt = res.ok ? await read(res) : '';
    if (!res.ok) res.body?.cancel().catch(() => {});
    robots = parseRobots(robotsTxt);
    setMeta.run('robots_status', String(res.status));
    setMeta.run('robots_txt', robotsTxt);
  } catch (e) {
    setMeta.run('robots_status', errName(e));
  }
  // From here on the site's Crawl-delay applies to every request this function makes to it.
  const delay = crawlDelay(robots, settings);
  c.delayMs = delay.applied_ms;
  setMeta.run('crawl_delay', JSON.stringify(delay));
  // robots.txt was a request to the site: the next one waits its turn after it.
  if (c.delayMs) c.started();
  // The timeout of a request starts when the request does, after its wait (a signal made before a 10 s wait had
  // run out of time before the request left).
  const get = async (url, init) => {
    await c.pace();
    return fetch(url, { ...init, signal: timeout() });
  };
  // `deadline` (a Date.now() value): the sitemaps are read until then. A host that runs this function in a step
  // with a time limit passes one: a sitemap index of 60 files at 10 s each takes 10 minutes, and a step that
  // times out starts over. What was not read is counted, and the crawl goes on from the links.
  let sitemapsUnread = 0;
  const pastDeadline = () => Boolean(opt.deadline) && Date.now() + c.delayMs > opt.deadline;

  // Sitemaps: the ones robots.txt declares, otherwise the usual locations.
  const insertSitemap = db.prepare('INSERT OR REPLACE INTO sitemaps VALUES (?,?,?,?)');
  const insertSitemapUrl = db.prepare('INSERT OR IGNORE INTO sitemap_urls VALUES (?,?,?)');
  const seenMaps = new Set();
  async function readSitemap(url) {
    if (seenMaps.has(url) || seenMaps.size > settings.maxSitemaps) return;
    seenMaps.add(url);
    if (pastDeadline()) {
      sitemapsUnread++;
      return;
    }
    try {
      const res = await get(url, { headers });
      const xml = res.ok ? await read(res) : '';
      if (!res.ok) res.body?.cancel().catch(() => {});
      const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?([^<\]]+)/g)].map((m) => m[1].trim().replace(/&amp;/g, '&'));
      const isIndex = /<sitemapindex/i.test(xml);
      insertSitemap.run(url, res.status, isIndex ? 'index' : 'urlset', locs.length);
      if (isIndex) {
        for (const loc of locs) await readSitemap(loc);
        return;
      }
      const rows = [];
      for (const block of xml.split(/<url[\s>]/i).slice(1)) {
        const loc = block.match(/<loc>\s*(?:<!\[CDATA\[)?([^<\]]+)/)?.[1]?.trim().replace(/&amp;/g, '&');
        if (!loc) continue;
        try {
          rows.push([new URL(loc).href, url, block.match(/<lastmod>\s*([^<\s]+)/)?.[1] ?? null]);
        } catch {}
      }
      tx(db, () => {
        for (const r of rows) insertSitemapUrl.run(...r);
      });
    } catch (e) {
      insertSitemap.run(url, 0, errName(e), 0);
    }
  }
  const declared = robots.sitemaps.length ? robots.sitemaps : [`${origin}/sitemap.xml`, `${origin}/sitemap-index.xml`, `${origin}/sitemap_index.xml`];
  setMeta.run('sitemaps_declared_in_robots', String(robots.sitemaps.length));
  for (const s of declared) await readSitemap(s);
  setMeta.run('sitemap_urls', String(db.prepare('SELECT count(DISTINCT url) AS n FROM sitemap_urls').get().n));
  if (sitemapsUnread) setMeta.run('sitemaps_unread', String(sitemapsUnread));

  // Does an unknown URL answer 404? A site that answers 200 to anything has soft 404s everywhere.
  try {
    const res = await get(`${origin}/site-audit-missing-page-${Date.now()}`, { headers, redirect: 'manual' });
    res.body?.cancel().catch(() => {});
    setMeta.run('missing_page_status', String(res.status));
  } catch (e) {
    setMeta.run('missing_page_status', errName(e));
  }

  // How the site presents itself to AI crawlers and agents.
  const probe = async (url, extra = {}) => {
    try {
      const res = await get(url, { headers: { ...headers, ...extra }, redirect: 'follow' });
      const { bytes } = await readBounded(res, settings.maxBodyBytes);
      return { status: res.status, content_type: res.headers.get('content-type'), bytes: new TextDecoder().decode(bytes).length, vary: res.headers.get('vary') };
    } catch (e) {
      return { status: 0, error: errName(e) };
    }
  };
  setMeta.run('ai_readiness', JSON.stringify({
    llms_txt: await probe(`${origin}/llms.txt`),
    llms_full_txt: await probe(`${origin}/llms-full.txt`),
    home_as_gptbot: await probe(START, { 'user-agent': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)' }),
    home_as_markdown: await probe(START, { accept: 'text/markdown' }),
    content_signal_in_robots: /content-signal/i.test(robotsTxt),
    bots: Object.fromEntries(AI_BOTS.map((b) => [b, {
      named: robots.groups.some((g) => g.agents.includes(b.toLowerCase())),
      allowed: robotsAllows(robots, '/', b),
    }])),
  }));

  enqueue(db, c, START, 'start');
  c.flush();
  c.flushDelay();
  return { start: START, sitemapUrls: Number(readMeta(db).sitemap_urls) };
}

async function checkExternal(c, url, typeHint) {
  let last = { status: 0, error: 'unknown' };
  for (const method of ['HEAD', 'GET']) {
    const t0 = c.now();
    try {
      const res = await c.fetch(url, { method, headers: c.headers, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      res.body?.cancel().catch(() => {});
      const ct = res.headers.get('content-type') ?? '';
      last = {
        status: res.status,
        content_type: ct,
        type: typeOf(ct, typeHint),
        redirect_to: res.redirected ? res.url : null,
        size_bytes: Number(res.headers.get('content-length')) || null,
        // Through a redirect the figure would count every hop, not the page's first byte: not measured.
        ttfb_ms: res.redirected ? null : Math.round(c.now() - t0),
      };
      // Many servers refuse HEAD but answer GET.
      if (method === 'HEAD' && res.status >= 400) continue;
      return last;
    } catch (e) {
      last = { status: 0, error: errName(e) };
    }
  }
  return last;
}

/** Fetch and read one URL. Returns what to write; writes nothing (the batch commits everything at once). */
async function processUrl(c, robots, { url, source, type_hint: typeHint }, deadline) {
  const u = new URL(url);
  const internal = c.isInternal(url);
  const row = { url, internal, source };
  if (!internal) return { row: { ...row, type: typeOf('', typeHint), ...(await checkExternal(c, url, typeHint)) } };
  if (!robotsAllows(robots, u.pathname + u.search, c.s.robotsToken)) return { row: { ...row, type: typeOf('', typeHint), blocked_robots: 1 } };
  let res;
  let t0;
  for (let attempt = 0; ; attempt++) {
    // The Crawl-delay's turn, before every attempt. Past the deadline the URL is left in the queue.
    if (!(await c.pace(deadline))) return { skipped: true };
    // Timed from the attempt that answered: a failed first try and the wait before the retry are not the page's TTFB.
    t0 = c.now();
    try {
      res = await c.fetch(url, { headers: c.headers, redirect: 'manual', signal: c.timeout() });
      // One retry on a 5xx: a single hiccup should not become a finding.
      if (res.status >= 500 && attempt === 0) {
        res.body?.cancel().catch(() => {});
        await c.wait(1000);
        continue;
      }
      break;
    } catch (e) {
      if (attempt === 0) continue;
      return { row: { ...row, type: typeOf('', typeHint), status: 0, error: errName(e) } };
    }
  }
  const ct = res.headers.get('content-type') ?? '';
  Object.assign(row, {
    status: res.status,
    content_type: ct,
    type: typeOf(ct, typeHint),
    ttfb_ms: Math.round(c.now() - t0),
    content_encoding: res.headers.get('content-encoding'),
    x_robots_tag: res.headers.get('x-robots-tag'),
    headers: Object.fromEntries(res.headers),
  });
  if (res.status >= 300 && res.status < 400) {
    res.body?.cancel().catch(() => {});
    try {
      const target = new URL(res.headers.get('location'), url);
      target.hash = '';
      row.redirect_to = target.href;
      return { row, links: [{ dst: target.href, type: 'redirect' }], next: [[target.href, 'redirect', typeHint]] };
    } catch {}
    return { row };
  }
  if (row.type !== 'html') {
    const length = Number(res.headers.get('content-length'));
    // Without a Content-Length, an image is downloaded to be measured: its weight is a finding.
    if (!length && row.type === 'image') row.size_bytes = (await readBounded(res, c.s.maxBodyBytes)).bytes.byteLength;
    else {
      res.body?.cancel().catch(() => {});
      row.size_bytes = length || null;
    }
    return { row };
  }
  const { bytes } = await readBounded(res, c.s.maxBodyBytes);
  row.total_ms = Math.round(c.now() - t0);
  // Uncompressed size: Googlebot's 2 MB limit applies to the decompressed document.
  row.size_bytes = bytes.byteLength;
  if (res.status !== 200) return { row };
  const { page, links, text } = extract(new TextDecoder().decode(bytes), url);
  Object.assign(row, page);
  return { row, links, text, next: links.map((l) => [l.dst, 'link', l.type]) };
}

/**
 * Crawl up to `size` URLs of the queue, `concurrency` at a time. Each worker writes its URL as soon as
 * it is read and takes the next one, so the batch never waits for its slowest URL except at the very
 * end. One batch runs at a time per crawl: URLs a previous batch claimed and never finished (a crash)
 * are queued again first. When the queue is empty after the links, the sitemap URLs no link led to
 * are queued once; when it is empty after those too, the crawl is finished (indexes, timings).
 * @param {object} db
 * @param {object} [o]
 * @param {number} [o.size]          URLs to process in this batch (Infinity: until the queue is empty)
 * @param {number} [o.concurrency]
 * @param {Function} [o.fetch]
 * @param {number} [o.deadline]      a Date.now() value after which no new URL is started (nor a wait for a Crawl-delay that would pass it)
 * @param {number} [o.ttfbProbe]     slowest pages timed again one at a time once the crawl is done (default 10, 0: none)
 * @param {boolean|string} [o.stop]  end the crawl now with what it read; the URLs still queued are set aside and counted (meta `stopped_early`)
 * @param {Function} [o.now]         a clock in ms for durations, performance.now by default (tests)
 * @param {Function} [o.sleep]       async (ms) => void, for the Crawl-delay and the retry wait (tests)
 * @param {boolean} [o.storeTexts]   keep page text in `texts` (default true; only the AI layer and two GEO controls read it)
 * @param {Function} [o.onProgress]  called with { done, queued } every 100 URLs
 * @returns {Promise<{ done: boolean, processed: number, queued: number, seen: number }>}
 */
export function crawlBatch(db, o = {}) {
  // One call at a time per database: two overlapping calls (a retried Workflow step while the first still
  // runs) would each claim the same URLs and count the budget from their own snapshot, so a crawl could
  // read past its budget and a page keep the links of the last writer (review of 2026-11-30).
  const previous = running.get(db) ?? Promise.resolve();
  const call = previous.then(() => crawlBatchAlone(db, o));
  running.set(db, call.catch(() => {}));
  return call;
}
const running = new WeakMap();

async function crawlBatchAlone(db, o) {
  const c = context(db, o);
  const size = o.size ?? 100;
  const meta = readMeta(db);
  const robots = parseRobots(meta.robots_txt ?? '');
  // A site that asks for a Crawl-delay is read one request at a time.
  c.delayMs = crawlDelay(robots, c.s).applied_ms;
  const concurrency = c.delayMs ? 1 : o.concurrency ?? CRAWL_DEFAULTS.concurrency;
  // The most requests this crawl ever ran at once, which says how far to trust its timings (docs/crawl-timing.md).
  const parallel = Math.max(1, Math.min(concurrency, size));
  if (parallel > Number(meta.max_parallel ?? 0)) c.setMeta.run('max_parallel', String(parallel));
  // State 1 ("claimed") is no longer written: what this call is working on is held in `claimed` below, and a
  // call that crashed simply leaves its URLs queued. Databases from before may still hold some.
  db.prepare('UPDATE frontier SET state = 0 WHERE state = 1').run();

  // `stop`: the host has no more time for this crawl (a site that asks for 10 s between requests and holds
  // 60,000 URLs takes a week). The crawl ends now with what it read: the URLs still queued are set aside
  // (state 3, never fetched) and counted, so the audit says it covers part of the site instead of failing.
  if (o.stop && meta.phase !== 'finished') {
    const unread = db.prepare('SELECT count(*) AS n FROM frontier WHERE state = 0').get().n;
    tx(db, () => {
      db.prepare('UPDATE frontier SET state = 3 WHERE state = 0').run();
      c.setMeta.run('stopped_early', JSON.stringify({ unread, reason: typeof o.stop === 'string' ? o.stop : 'stopped', phase: meta.phase }));
    });
    c.flushDelay();
    finish(db, c);
    return { done: true, processed: 0, ...progress(db, c) };
  }

  // The next queued URL that no worker of this call holds yet. One call runs at a time per crawl.
  const claimed = new Set();
  const nextQueued = db.prepare('SELECT url, source, type_hint FROM frontier WHERE state = 0 ORDER BY seq LIMIT ?');
  const nextJob = () => nextQueued.all(claimed.size + 1).find((j) => !claimed.has(j.url));
  const insertPage = db.prepare(`INSERT OR REPLACE INTO pages (${PAGE_COLUMNS.join(',')}) VALUES (${PAGE_COLUMNS.map(() => '?').join(',')})`);
  const insertLinks = db.prepare('INSERT OR REPLACE INTO link_rows (src, part, links) VALUES (?, ?, ?)');
  // A URL written again (its first attempt crashed after the write, before the queue moved on) must not
  // keep parts the first attempt wrote past the new ones. Nothing to delete is the usual case: no write.
  const dropLinksFrom = db.prepare('DELETE FROM link_rows WHERE src = ? AND part >= ?');
  const insertText = db.prepare('INSERT OR REPLACE INTO texts VALUES (?, ?)');
  const inSitemap = db.prepare('SELECT 1 FROM sitemap_urls WHERE url = ? LIMIT 1');
  const markDone = db.prepare('UPDATE frontier SET state = 2 WHERE url = ?');
  const storeTexts = o.storeTexts ?? true;
  const write = (result) => {
    const saved = c.snapshot();
    try {
      writeTx(result);
    } catch (e) {
      c.restore(saved);
      throw e;
    }
  };
  // A link to a URL longer than MAX_URL is neither stored nor followed: no server answers one.
  const writeTx = ({ row, links: all, text, next: allFound }) => tx(db, () => {
    const links = all?.filter((l) => (l.dst ?? '').length <= MAX_URL);
    const found = allFound?.filter(([dst]) => dst.length <= MAX_URL);
    row.in_sitemap = inSitemap.get(row.url) ? 1 : 0;
    insertPage.run(...PAGE_COLUMNS.map((col) => norm(row[col])));
    const parts = packRows((links ?? []).map(packLink), LINKS_PER_PART);
    parts.forEach((json, part) => insertLinks.run(row.url, part, json));
    dropLinksFrom.run(row.url, parts.length);
    if (text !== undefined && storeTexts) insertText.run(row.url, text);
    for (const [dst, source, hint] of found ?? []) if (c.isInternal(dst) || c.s.external) enqueue(db, c, dst, source, hint);
    markDone.run(row.url);
  });

  let started = 0;
  let active = 0;
  let failed = false;
  const worker = async () => {
    for (;;) {
      if (failed || started >= size || (o.deadline && Date.now() > o.deadline)) return;
      const job = nextJob();
      if (!job) {
        // Others may still discover URLs: wait for them, stop when nobody is working.
        if (active === 0) return;
        await c.wait(20);
        continue;
      }
      claimed.add(job.url);
      started++;
      active++;
      let result;
      try {
        result = await processUrl(c, robots, job, o.deadline);
      } catch (e) {
        result = { row: { url: job.url, internal: c.isInternal(job.url), source: job.source, status: 0, error: `crawler: ${e.message}` } };
      }
      if (result.skipped) {
        // The Crawl-delay's next turn is after the deadline: the URL stays queued for the next call.
        claimed.delete(job.url);
        active--;
        started--;
        return;
      }
      try {
        write(result);
      } catch (e) {
        // The others stop taking URLs; this one's URL stays queued for the next call.
        failed = true;
        throw e;
      } finally {
        claimed.delete(job.url);
        active--;
      }
      if (o.onProgress && started % 100 === 0) o.onProgress({ done: started, queued: progress(db, c).queued });
    }
  };
  // Every worker settles before the call returns or throws: one that failed must not leave others writing
  // after the next call has started (the next call's claims and counters would not know about them).
  try {
    const settled = await Promise.allSettled(Array.from({ length: concurrency }, worker));
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  } finally {
    c.flush();
    c.flushDelay();
  }
  if (started) return { done: false, processed: started, ...progress(db, c) };
  // Nothing was started but URLs are queued: the deadline passed before this call began (it waited for another).
  // Only an empty queue moves the crawl to its next phase.
  if (db.prepare('SELECT 1 FROM frontier WHERE state = 0 LIMIT 1').get()) return { done: false, processed: 0, ...progress(db, c) };

  if (meta.phase === 'links') {
    // Sitemap URLs that no link led to: orphans, still worth auditing.
    tx(db, () => {
      for (const { url } of db.prepare('SELECT DISTINCT url FROM sitemap_urls').all()) if (c.isInternal(url)) enqueue(db, c, url, 'sitemap');
      c.setMeta.run('phase', 'sitemap');
      c.setMeta.run('from_links', String(c.counter('seen')));
      c.flush();
    });
    return { done: false, processed: 0, ...progress(db, c) };
  }
  if (meta.phase !== 'finished') {
    // Past the deadline the probe stops and the next call goes on with the pages it has not timed.
    if (!(await probeTtfb(db, c, o))) {
      c.flushDelay();
      return { done: false, processed: 0, ...progress(db, c) };
    }
    c.flushDelay();
    finish(db, c);
  }
  return { done: true, processed: 0, ...progress(db, c) };
}

/**
 * Times the slowest pages again, one request at a time, now that no other request is running. Under parallel
 * requests a small server queues them and the figure measured is the queue, not the server (a median of 1.96 s
 * measured on a site that answers in 0.15 to 0.19 s alone). The analysis judges TTFB on this figure
 * (`ttfb_alone_ms`), or on `ttfb_ms` when the whole crawl ran one request at a time. Resumable: the pages
 * already tried are in the meta. Returns false when the deadline stopped it.
 */
async function probeTtfb(db, c, o) {
  const want = o.ttfbProbe ?? CRAWL_DEFAULTS.ttfbProbe;
  const parallel = Number(readMeta(db).max_parallel ?? 0);
  if (want <= 0 || parallel === 1) {
    c.setMeta.run('ttfb_probe', JSON.stringify({ skipped: want <= 0 ? 'disabled' : 'sequential crawl', parallel }));
    return true;
  }
  const tried = new Set(JSON.parse(readMeta(db).ttfb_probe_tried ?? '[]'));
  const slowest = db.prepare("SELECT url FROM pages WHERE internal = 1 AND type = 'html' AND status = 200 ORDER BY ttfb_ms DESC, url LIMIT ?").all(want).map((r) => r.url);
  const save = db.prepare('UPDATE pages SET ttfb_alone_ms = ? WHERE url = ?');
  for (const url of slowest) {
    if (tried.has(url)) continue;
    if (o.deadline && Date.now() > o.deadline) return false;
    if (!(await c.pace(o.deadline))) return false;
    const t0 = c.now();
    try {
      const res = await c.fetch(url, { headers: c.headers, redirect: 'manual', signal: c.timeout() });
      const ms = Math.round(c.now() - t0);
      res.body?.cancel().catch(() => {});
      if (res.status === 200) save.run(ms, url);
    } catch {}
    tried.add(url);
    c.setMeta.run('ttfb_probe_tried', JSON.stringify([...tried]));
  }
  const measured = db.prepare('SELECT count(*) AS n FROM pages WHERE ttfb_alone_ms IS NOT NULL').get().n;
  c.setMeta.run('ttfb_probe', JSON.stringify({ requested: want, tried: tried.size, measured, parallel }));
  return true;
}

function progress(db, c) {
  return {
    queued: db.prepare('SELECT count(*) AS n FROM frontier WHERE state < 2').get().n,
    seen: c.counter('seen'),
    // Pages and resources apart, when the crawl has a resource budget (pages = seen otherwise).
    pages: c.s.maxResources === null || c.s.maxResources === undefined ? c.counter('seen') : c.counter('seen_pages'),
  };
}

function finish(db, c) {
  const meta = readMeta(db);
  tx(db, () => {
    const seconds = Math.round((Date.now() - Date.parse(meta.started_at)) / 1000);
    c.setMeta.run('finished_at', new Date().toISOString());
    c.setMeta.run('seconds', String(seconds));
    c.flush();
    c.setMeta.run('phase', 'finished');
  });
}
