// The crawl database's schema and the few helpers every step shares. No Node import here: this file
// runs in Node (node:sqlite) and in a Cloudflare Durable Object (ctx.storage.sql) alike.
//
// A database handle is anything with:
//   exec(sql)                         run one or more statements, no parameters
//   prepare(sql) -> { run, all, get } run one statement with positional parameters
//   transaction?(fn)                  optional: run fn atomically (a Durable Object's transactionSync)
// node:sqlite's DatabaseSync is one as is; lib/durable-object-db.mjs adapts a Durable Object's storage.

/**
 * The most a packed row holds: LINKS_PER_PART links, or PART_BYTES of JSON, whichever comes first. A Durable
 * Object refuses a row over 2 MB (the local runtime does not, so it has to be enforced here): a 2 MB page
 * of links made a 2.1 MB row before the byte limit (review of 2026-11-30).
 */
export const LINKS_PER_PART = 500;
export const PART_BYTES = 256 * 1024;
/**
 * Text fields of a link longer than this are cut, so one link can never fill a row. The URL is never cut (two
 * URLs that differ past the cut would become one); a link whose URL is longer than MAX_URL is not stored nor
 * followed: no server answers one (review of 2026-11-30).
 */
export const LINK_FIELD_MAX = { anchor: 1000, alt: 1000, rel: 200, target: 200 };
export const MAX_URL = 16_384;

/** The fields of one packed link, in order, with the type each had as a table column. */
export const LINK_FIELDS = ['dst', 'type', 'anchor', 'alt', 'has_alt', 'dims', 'rel', 'nofollow', 'position', 'target', 'link_only'];
const LINK_TYPES = { dst: 'TEXT', type: 'TEXT', anchor: 'TEXT', alt: 'TEXT', has_alt: 'INTEGER', dims: 'INTEGER', rel: 'TEXT', nofollow: 'INTEGER', position: 'TEXT', target: 'TEXT', link_only: 'INTEGER' };

/**
 * The link views, every link as a row like the table they replace (each field cast to its old column type, so
 * `nofollow = '1'` still matches as it did).
 * - `links`: filter or join on `src` (a page's outlinks) is a lookup; on `dst` it reads every page's links, so
 *   a query that starts from pages and joins links on dst must put links first (`FROM links l CROSS JOIN pages p`),
 *   or it reads all links once per page. `assertLinearOverLinks` refuses a query that does.
 * - `links_in`: the same rows, for `WHERE dst = ?` only (who links to one page): a lookup through link_targets,
 *   filled by the analysis. Read whole, it re-expands each source page once per target: the guard refuses that.
 */
const LINK_VIEWS = `
CREATE VIEW links AS SELECT packed_links.src AS src, ${LINK_FIELDS.map((f, i) => `CAST(l.value->>${i} AS ${LINK_TYPES[f]}) AS ${f}`).join(', ')}
  FROM link_rows packed_links, json_each(packed_links.links) l;
CREATE VIEW links_in AS SELECT l.src AS src, packed_targets.dst AS dst, ${LINK_FIELDS.slice(1).map((f) => `l.${f} AS ${f}`).join(', ')}
  FROM link_targets packed_targets, json_each(packed_targets.srcs) s, links l WHERE l.src = s.value AND l.dst = packed_targets.dst;
`;
const LINK_TABLES = `CREATE TABLE IF NOT EXISTS link_rows (src TEXT NOT NULL, part INTEGER NOT NULL, links TEXT NOT NULL, PRIMARY KEY (src, part)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS link_targets (dst TEXT NOT NULL, part INTEGER NOT NULL, srcs TEXT NOT NULL, PRIMARY KEY (dst, part)) WITHOUT ROWID;`;

const utf8 = new TextEncoder();
/**
 * Splits items into packed rows: at most `maxItems` each, and at most PART_BYTES of JSON (counted in UTF-8).
 * Returns the JSON text of each row.
 */
export function packRows(items, maxItems) {
  const rows = [];
  let buf = [];
  let bytes = 2;
  for (const item of items) {
    const size = utf8.encode(JSON.stringify(item)).length + 1;
    // Callers bound their items (MAX_URL, LINK_FIELD_MAX) so one always fits; a row over the limit is a bug.
    if (size > PART_BYTES) throw new Error(`One packed item is ${size} bytes, over the ${PART_BYTES} a row may hold.`);
    if (buf.length && (buf.length >= maxItems || bytes + size > PART_BYTES)) {
      rows.push(JSON.stringify(buf));
      buf = [];
      bytes = 2;
    }
    buf.push(item);
    bytes += size;
  }
  if (buf.length) rows.push(JSON.stringify(buf));
  return rows;
}

export const SCHEMA = `
CREATE TABLE pages (
  url TEXT PRIMARY KEY, internal INTEGER, type TEXT, source TEXT,
  status INTEGER, error TEXT, blocked_robots INTEGER DEFAULT 0, content_type TEXT, redirect_to TEXT,
  ttfb_ms INTEGER, ttfb_alone_ms INTEGER, total_ms INTEGER, size_bytes INTEGER, content_encoding TEXT, headers TEXT,
  title TEXT, title_count INTEGER, title_len INTEGER, title_outside_head INTEGER, title_px INTEGER, md_alternate TEXT,
  description TEXT, description_count INTEGER, description_len INTEGER,
  h1 TEXT, h1_count INTEGER, h1_len INTEGER, h2 TEXT, h2_count INTEGER, heading_order_ok INTEGER,
  canonical TEXT, canonical_count INTEGER, canonical_relative INTEGER, canonical_outside_head INTEGER,
  meta_robots TEXT, x_robots_tag TEXT, meta_refresh TEXT, lang TEXT, viewport TEXT, charset TEXT,
  rel_next TEXT, rel_prev TEXT, hreflang TEXT, og TEXT, twitter TEXT,
  schema_types TEXT, schema_formats TEXT, schema_parse_errors INTEGER, schema_json TEXT,
  word_count INTEGER, text_ratio REAL, text_hash TEXT, simhash TEXT, dom_nodes INTEGER, img_count INTEGER,
  mixed_content INTEGER, insecure_forms INTEGER, empty_anchors INTEGER, uncrawlable_links INTEGER,
  unsafe_blank_links INTEGER, has_lorem INTEGER, in_sitemap INTEGER DEFAULT 0,
  struct_sig TEXT, field_evidence TEXT, text_cut INTEGER,
  -- filled by analyze()
  indexable INTEGER, indexability TEXT, depth INTEGER, inlinks INTEGER, unique_inlinks INTEGER,
  outlinks INTEGER, unique_outlinks INTEGER, external_outlinks INTEGER, link_score REAL,
  near_dup_of TEXT, near_dup_distance INTEGER
);
-- A page's links, packed: one row per page (more past LINKS_PER_PART links), each a JSON array of
-- [dst, type, anchor, alt, has_alt, dims, rel, nofollow, position, target, link_only]. Hosts that bill per row written
-- (a Durable Object) pay one write per page instead of three per link (the row and two indexes): about
-- 400 writes a page on a typical site before, measured in production. docs/storage.md says why and what was tried.
-- link_targets: the pages each URL is linked from (more rows past PART_BYTES), filled by the analysis: what
-- makes "who links here" a lookup, not a scan.
${LINK_TABLES}
CREATE TABLE texts (url TEXT PRIMARY KEY, text TEXT);
-- WITHOUT ROWID, keyed by url: one write a listed URL instead of two (the row and an index on url).
CREATE TABLE sitemap_urls (url TEXT NOT NULL, sitemap TEXT NOT NULL, lastmod TEXT, PRIMARY KEY (url, sitemap)) WITHOUT ROWID;
CREATE TABLE sitemaps (url TEXT PRIMARY KEY, status INTEGER, kind TEXT, urls INTEGER);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
-- The crawl queue, kept in the database so a crawl can run in batches and resume after a crash.
-- state: 0 queued, 1 claimed by a batch, 2 done. seq keeps breadth-first order.
-- WITHOUT ROWID and a partial index: two writes to queue a URL and two to mark it done, against seven before.
CREATE TABLE frontier (url TEXT PRIMARY KEY, source TEXT, type_hint TEXT, state INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX frontier_queue ON frontier(seq) WHERE state = 0;
${LINK_VIEWS}`;

/** The columns of the pages table, in order, read from the schema (no PRAGMA: not every SQLite host allows it). */
export const PAGE_COLUMNS = SCHEMA.match(/CREATE TABLE pages \(([\s\S]*?)\n\);/)[1]
  .replace(/--[^\n]*/g, '')
  .split(',')
  .map((c) => c.trim().split(/\s+/)[0])
  .filter(Boolean);

/**
 * Adds the pages columns a newer version declares to a database made by an older one (ALTER TABLE ADD
 * COLUMN, which keeps the rows), so a crawl started before an upgrade still takes the new code's
 * writes. Reads the table's CREATE statement, not PRAGMA. Returns the columns added.
 */
export function upgradeSchema(db) {
  upgradeLinkViews(db);
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pages'").get();
  if (!row?.sql) return [];
  const have = new Set(row.sql.replace(/^[^(]*\(/, '').replace(/--[^\n]*/g, '').split(',').map((c) => c.trim().split(/\s+/)[0].toLowerCase()));
  const missing = PAGE_COLUMNS.filter((c) => !have.has(c.toLowerCase()));
  const types = Object.fromEntries(SCHEMA.match(/CREATE TABLE pages \(([\s\S]*?)\n\);/)[1].replace(/--[^\n]*/g, '').split(',').map((c) => c.trim().split(/\s+/)).filter((p) => p[0]).map((p) => [p[0], p[1] ?? '']));
  for (const c of missing) db.exec(`ALTER TABLE pages ADD COLUMN ${c} ${types[c]}`);
  return missing;
}

/**
 * Recreates the links views when they are older than LINK_FIELDS (a crawl made before a field was added to the
 * packed array): a row packed by the older version has fewer items, and the view then reads the missing ones as
 * NULL, so nothing is lost. Returns whether the views were recreated.
 */
export function upgradeLinkViews(db) {
  const view = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'links'").get();
  if (!view?.sql || view.sql.includes(`AS ${LINK_FIELDS.at(-1)}`)) return false;
  tx(db, () => db.exec(`DROP VIEW IF EXISTS links_in; DROP VIEW links; ${LINK_VIEWS}`));
  return true;
}

export const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").all(name).length > 0;
export const readMeta = (db) => Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((r) => [r.key, r.value]));

/** Run fn in one transaction: the host's own when it has one, BEGIN/COMMIT otherwise. */
export function tx(db, fn) {
  if (typeof db.transaction === 'function') return db.transaction(fn);
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// For a long synchronous block that declares what later code reads, where a callback would not fit.
// A Durable Object has no BEGIN: its synchronous writes are already committed together (write
// coalescing), so these are no-ops there. Never put an await between them.
export function begin(db) {
  if (typeof db.transaction !== 'function') db.exec('BEGIN');
}
export function commit(db) {
  if (typeof db.transaction !== 'function') db.exec('COMMIT');
}

/** A link as extract() returns it, as the packed array link_rows stores (long fields cut, LINK_FIELD_MAX). */
export const packLink = (l) => LINK_FIELDS.map((f) => {
  const v = l[f];
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return Number(v);
  return typeof v === 'string' && LINK_FIELD_MAX[f] && v.length > LINK_FIELD_MAX[f] ? v.slice(0, LINK_FIELD_MAX[f]) : v;
});

/**
 * Moves a crawl made before packed links (a `links` table, one row per link) to link_rows and the views,
 * so the new code can go on writing it and every reader keeps working. Streams page by page through an index
 * on src, never holding the links in memory; costs one write per page once. Returns whether it moved anything.
 */
export function upgradeLinkStorage(db) {
  const kind = db.prepare("SELECT type FROM sqlite_master WHERE name = 'links'").get()?.type;
  if (kind !== 'table') return false;
  tx(db, () => {
    db.exec('CREATE INDEX IF NOT EXISTS links_src ON links(src)');
    db.exec(LINK_TABLES);
    const put = db.prepare('INSERT OR REPLACE INTO link_rows VALUES (?, ?, ?)');
    let src = null;
    let buf = [];
    const flush = () => {
      packRows(buf, LINKS_PER_PART).forEach((json, part) => put.run(src, part, json));
      buf = [];
    };
    // SELECT *: the table of an older version lacks the newest fields, which pack as null.
    const rows = db.prepare('SELECT * FROM links INDEXED BY links_src ORDER BY src');
    for (const r of typeof rows.iterate === 'function' ? rows.iterate() : rows.all()) {
      if (r.src !== src) {
        flush();
        src = r.src;
      }
      if ((r.dst ?? '').length <= MAX_URL) buf.push(packLink(r));
    }
    flush();
    db.exec(`DROP TABLE links; ${LINK_VIEWS}`);
  });
  return true;
}

/**
 * Throws when a query would read every page's links (or Search Console queries, packed the same way) more than once: link_rows scanned inside another loop
 * (a join that starts from pages and reaches links on dst) or inside a correlated subquery. On a site of
 * 10,000 pages that is a million links read per outer row, minutes instead of a second (measured 2026-11-30).
 * Reads the query plan only; the query does not run. Tests run every query of the analysis through it;
 * a host can run an outside query (an agent's SQL) through it before running it.
 */
export function assertLinearOverLinks(db, sql) {
  // Bound with nulls: a Durable Object refuses a statement with unbound parameters, even under EXPLAIN (found
  // in workerd, review of 2026-11-30; node:sqlite accepts it). The plan does not depend on the values.
  const params = Array.from({ length: placeholders(sql) }, () => null);
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  const byId = new Map(plan.map((r) => [r.id, r]));
  // At most one row: an equality on a whole unique key (pages.url, a primary key). Not a loop. An IN list looks
  // the same in a plan but is several rows, so a query with one is not granted this.
  const listed = /\bIN\s*\(/i.test(sql.replace(/'(?:[^']|'')*'/g, "''"));
  const oneRow = (d) => !listed && /^SEARCH \S+ USING (PRIMARY KEY|INTEGER PRIMARY KEY|(COVERING )?INDEX sqlite_autoindex_\S+) \(\w+=\?\)$/.test(d);
  for (const node of plan) {
    // links_in answers for one page: link_targets read any other way than `dst = ?` (whole, or a range)
    // re-expands every source page for each target.
    if (/ packed_targets\b/.test(node.detail) && !/^SEARCH packed_targets USING PRIMARY KEY \(dst=\?\)$/.test(node.detail)) {
      throw new Error(`links_in answers for one page: filter it with WHERE dst = '...'. Across the site, read links (GROUP BY dst).\n${sql}`);
    }
    // Reads packed rows in bulk: a scan, or a range of a primary key (a correlated `src > ?` reads most of them).
    const bulk = /^SCAN packed_(links|gsc)\b/.test(node.detail) || /^SEARCH packed_(links|gsc) USING PRIMARY KEY \([^)]*[<>]/.test(node.detail);
    if (!bulk) continue;
    const loopBefore = plan.some((o) => o.parent === node.parent && o.id < node.id && /^(SCAN|SEARCH) /.test(o.detail) && !oneRow(o.detail));
    let correlated = false;
    for (let p = byId.get(node.parent); p; p = byId.get(p.parent)) if (/CORRELATED/.test(p.detail)) correlated = true;
    if (loopBefore || correlated) {
      throw new Error(`This query reads every link once per row of another loop. Start from links (FROM links l CROSS JOIN pages p ON p.url = l.dst), use links_in for one page's inlinks, or NOT IN (SELECT dst FROM links ...) instead of a correlated NOT EXISTS.\n${sql}`);
    }
  }
}

/** The `?` parameters of a statement, outside string literals, identifiers and comments. */
function placeholders(sql) {
  return (sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, '').match(/\?/g) ?? []).length;
}
