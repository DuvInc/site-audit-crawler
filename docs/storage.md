# How a crawl is stored, and why

The crawl database is plain SQLite, so the same code runs on a laptop (`node:sqlite`) and in a Cloudflare Durable Object. On a laptop a write costs nothing. A Durable Object bills **rows written**, one per row and one per index entry, whatever the row's size, plus storage by the gigabyte. This page says how the database is laid out so that a crawl costs few writes, what was measured, and what was tried and left aside. It was written on 2026-11-30, when the layout changed.

## The layout

| Stored | One row per | Read through |
| --- | --- | --- |
| `pages` | URL | the table itself |
| `link_rows` | page (a second row past 500 links) | the `links` view, one row per link, as the table it replaced |
| `link_targets` | crawled URL that something links to | the `links_in` view: who links to a page |
| `gsc_query_rows` | page with Search Console queries (a second row past 2,000) | the `gsc_queries` view |
| `frontier` | URL queued | the crawler only |
| `issues`, `texts`, `sitemap_urls`, `sitemaps`, `meta` | as before | the tables |

The views give back exactly the columns of the tables they replaced, so every query written against `links` or `gsc_queries` still runs.

## What changed, and what it saves

Measured in workerd (`wrangler dev`, the runtime of a Durable Object) on two real sites, 600 URLs a crawl, the version before (3778bc4) against this one:

| Site | URLs read | HTML pages | Rows written before | After | Database before | After |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| ai-glot.com | 977 | 552 | 198,988 | 15,545 | 34.7 MB | 25.6 MB |
| atelier201.com | 1,041 | 500 | 144,685 | 13,871 | 22.5 MB | 19.4 MB |

About 28 rows written per HTML page after, against 270 to 360 before. A host that also built the `src` index at the start of the crawl (Crawl82 did) wrote about 400 per page before.

Where the writes went before, and what removed them:

1. **Links, 90 % of the writes.** About 128 links a page, each a row plus two index entries. Now one row per page. The `links_src` and `links_dst` indexes are gone: a page's links are found by the primary key of `link_rows`, the pages linking to a URL by `link_targets`, filled by the analysis.
2. **The queue's counters, 20 to 25 writes a page.** `seen`, `seen_pages`, `seen_resources` were rewritten in `meta` for every URL queued, and `skipped_over_max` for every link past the budget (12,810 writes for that one counter on ai-glot.com). They are now held in memory for one call and written once at its end. `seen*` are counted again from the queue at the start of each call, so a call that crashed loses nothing; the `skipped*` statistics can only come out low after a crash.
3. **The queue, 7 writes a URL.** The "claimed" state is no longer written (a call holds what it works on in memory; a crashed call leaves its URLs queued), and the queue is `WITHOUT ROWID` with a partial index on what is still queued.
4. **A second analysis of the same crawl** (after Search Console joins) rewrote every page's analysis columns. It now writes a page only when one of them changed, and `link_targets` likewise.
5. **Search Console queries**, up to 100,000 rows a crawl, are packed per page like links.

## The trap, and the guard

A view over packed rows has no index on `dst`. A query that starts from pages and reaches the links on their target, or a correlated subquery over links, expands every page's links once per row of the outer loop. On a 10,000-page site (1.3 million links, node:sqlite) the analysis went from 7 seconds to more than 10 minutes before the queries were rewritten. After the rewrite it takes 21 seconds, with the same findings, control by control, and the same page metrics on every one of the 9,704 pages.

The rule, for any query on `links` or `gsc_queries`:

- start from links: `FROM links l CROSS JOIN pages p ON p.url = l.dst` (SQLite keeps the written order of a `CROSS JOIN`);
- for one page's inlinks, `links_in WHERE dst = ?`, a lookup;
- `url NOT IN (SELECT dst FROM links ...)` rather than a correlated `NOT EXISTS`.

`assertLinearOverLinks(db, sql)` reads a query's plan, without running it, and throws when a packed table is scanned inside another loop or a correlated subquery. `test/links.test.mjs` runs every query of a crawl, its analysis and a Search Console import through it. A host can run outside SQL through it too (Crawl82 runs its agents' SQL and its own queries through it).

## Edge cases covered

- **A URL written twice** (its first attempt crashed after the write, before the queue moved on): its parts are replaced, and parts the first attempt wrote past the new ones are deleted. Tested.
- **A page with thousands of links** is split into rows of 500, read back whole and in order. A row stays far below the 2 MB a Durable Object allows. Tested.
- **A crawl made before this layout**, finished or half done: `upgradeLinkStorage` moves its links table to packed rows, streaming page by page through an index on `src` (never all links in memory), one write per page. Measured in workerd on a crawl half done with the old version: 9,515 links moved for 241 writes, none lost, the crawl finished with the new code. Tested.
- **Memory**: `link_targets` is built from integer pairs, in several passes past 15,000 pages, so a large site never holds every link at once.

## Tried and left aside

- **One table, clustered on `(dst, src)`, no other index.** One write per link instead of three, every query unchanged. Three times cheaper than before, but still about 130 writes a page: packed rows are five times cheaper again.
- **Compressing packed links (deflate in a BLOB).** Saves storage, which was never the cost, and makes `links` unreadable from SQL. The views are worth more than the bytes.
- **Template blocks stored once** (the navigation and footer links every page repeats, 72 to 78 % of links). Saves rows only with one row per link; with one row per page the gain is bytes. On multilingual sites the blocks differ per page, and the saving fell to 25 %.
- **An incremental crawl** that writes nothing for an unchanged page. A page still has to be fetched and read to know it is unchanged, the analysis needs the whole site in one database, and an unchanged page now costs about 28 rows. The saving is small for a large change in how crawls are kept.

## Measuring it again

`wrangler dev` with a small Durable Object that runs `initCrawl`, `crawlBatch` and `analyzeDb` on its `ctx.storage` and sums `cursor.rowsWritten` per phase gives the numbers above. A crawl's `rowsWritten` is the billed unit; `ctx.storage.sql.databaseSize` is the stored size.
