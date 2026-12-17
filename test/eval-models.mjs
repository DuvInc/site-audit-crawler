// Compare decision models on the three decision steps of lib/ai.mjs, against
// cases a human labelled, at the thresholds of lib/analyze-core.mjs. Sends
// exactly what runAi sends (PAGE_QUESTIONS, pageState, sameSearchQuestion,
// linkQuestion). Paid and networked, so it is not a test: `npm test` never runs
// it (its name does not end in .test.mjs).
//
//   OPENROUTER_API_KEY=... node test/eval-models.mjs                       # typesafe/jev-1.14 and typesafe/jev-1.16
//   OPENROUTER_API_KEY=... node test/eval-models.mjs typesafe/jev-1.16     # one model
//
// About 0.0005 $ per model. Exits 1 when a model lands on the wrong side of a threshold.
import { linkQuestion, PAGE_QUESTIONS, pageState, sameSearchQuestion } from '../lib/ai.mjs';
import { openRouterClient } from '../lib/openrouter.mjs';

// Thresholds of the AI rules in lib/analyze-core.mjs (sourced in docs/thresholds.md).
const FLAG = {
  title_fit: (p) => p < 0.3,
  description_fit: (p) => p < 0.3,
  answer_first: (p) => p < 0.3,
  thin: (p) => p > 0.7,
  error_page: (p) => p > 0.7,
};
const FITS = ['title_fit', 'description_fit', 'answer_first'];
const CANNIBAL = 0.75;
const LINK = 0.8;

const page = (path, title, description, h1, text) => ({ url: `https://csvtranslate.example${path}`, title, description, h1, word_count: text.split(/\s+/).length, text });
const GUIDE = 'To translate a CSV file, upload it, choose the columns that hold text, pick the target languages, then download the translated file with the same columns and the same order. Numbers, IDs and empty cells are left alone. A 2,000 row product catalogue takes about a minute. The rest of this guide covers encodings, delimiters and how to check the result before importing it back into Shopify or a database. ' +
  'Encoding first: save the file as UTF-8, because Excel on Windows still writes Windows-1252 by default and turns every accent into a question mark. If the first column name starts with three odd characters, the file has a byte order mark; keep it, it tells Excel the file is UTF-8. ' +
  'Delimiters next: a CSV exported in France or Germany usually separates columns with semicolons, because the comma is the decimal separator there. The delimiter is detected from the first lines, and you can force it if a description field holds many semicolons. ' +
  'Finally, check the result: open the translated file next to the original, compare the row count and the number of columns, and read twenty rows at random in each language. Product names that should stay in English, such as model names, can be listed in a glossary so they are never translated.';

// expected: the codes that must be flagged; every other code must not be.
const PAGES = [
  { id: 'good-guide', expected: [], p: page('/guides/translate-csv', 'How to translate a CSV file without breaking its columns', 'Upload a CSV, pick the text columns and languages, and download the same file translated, with numbers and IDs untouched.', 'How to translate a CSV file', GUIDE) },
  { id: 'good-product', expected: [], p: page('/features/shopify', 'Translate your Shopify product export in 50 languages', 'Translate the title, description and SEO fields of a Shopify product CSV, then import it back. Variants and SKUs stay as they are.', 'Translate a Shopify product export', 'Export your products from Shopify as CSV, upload the file here and choose which fields to translate: title, body, SEO title and SEO description. Variants, SKUs, prices and image links are left exactly as they are, so the file imports back without a single error. Each language comes out as its own file, ready for Shopify Markets. A catalogue of 800 products in five languages costs about 4 euros and takes three minutes.') },
  { id: 'soft-404', expected: ['error_page', 'thin'], p: page('/guides/old-tutorial', 'Page not found', 'The page you are looking for does not exist.', 'Oops, page not found', 'Sorry, we could not find the page you were looking for. It may have been moved or deleted. Go back to the homepage or use the search bar to find what you need.') },
  { id: 'coming-soon', expected: ['error_page', 'thin'], p: page('/features/xml', 'XML translation', 'XML translation is coming soon.', 'XML translation', 'Coming soon. We are working on XML translation. Leave your email and we will tell you when it is ready.') },
  { id: 'thin-tag', expected: ['thin'], p: page('/tags/csv', 'CSV | CSV Translate', 'Posts tagged CSV.', 'Tag: CSV', 'Posts tagged CSV. Translate CSV. Read more. CSV guide. Read more. Older posts. Newer posts. Subscribe to our newsletter.') },
  { id: 'title-off-topic', expected: ['title_fit'], p: page('/guides/translate-json', 'Our 2024 company retreat in Lisbon', 'How to translate a JSON file while keeping its keys, nesting and placeholders intact.', 'How to translate a JSON file', 'To translate a JSON file, upload it and choose which keys hold text to translate. Keys, nesting, numbers and placeholders such as {name} stay untouched, so your app loads the translated file without a code change. Arrays are translated item by item. ' + GUIDE.replace(/CSV/g, 'JSON')) },
  { id: 'description-generic', expected: ['description_fit'], p: page('/guides/translate-tsv', 'How to translate a TSV file', 'Welcome to our website. We are passionate about quality and innovation.', 'How to translate a TSV file', 'A TSV file is a CSV with tabs instead of commas. To translate one, upload it as is: the tab delimiter is detected, the columns that hold text are proposed, and the file comes back with the same tabs and the same column order. Empty cells stay empty. Large files up to 200,000 rows are supported.') },
  { id: 'opening-fluff', expected: ['answer_first'], p: page('/guides/encoding', 'Fix broken characters in a translated CSV', 'Why accents turn into strange symbols in a CSV and how to fix the encoding in two clicks.', 'Fix broken characters in a CSV', 'Back in 2009, when I started my first web agency in a tiny office above a bakery, the smell of croissants filled every meeting. Those were the days. We had big dreams and small budgets, and every Friday we shared a long lunch. My co-founder loved Excel more than anything. Years later, a lot has changed, and I often think about those mornings. ' + GUIDE) },
];

const card = (path, title, target_query, summary) => ({ path, title, target_query, summary });
// expected: which candidates must be at or above the cannibalisation threshold.
const CANNIBALS = [
  {
    id: 'csv-guides', expected: [true, false],
    page: card('/guides/translate-csv', 'How to translate a CSV file', 'how to translate a csv file', 'Step by step guide to translating a CSV file while keeping its columns.'),
    candidates: [
      card('/blog/csv-translation-guide', 'CSV translation: a step by step guide', 'translate csv file', 'A guide to translating CSV files column by column without breaking them.'),
      card('/pricing', 'Pricing', 'csv translation price', 'Plans and prices for translating CSV files, from 9 euros a month.'),
    ],
  },
  {
    id: 'de-pages', expected: [true, false],
    page: card('/de/anleitung/csv-uebersetzen', 'CSV-Datei übersetzen: Anleitung', 'csv datei übersetzen', 'Anleitung, wie man eine CSV-Datei übersetzt, ohne die Spalten zu zerstören.'),
    candidates: [
      card('/de/blog/csv-datei-uebersetzen', 'So übersetzen Sie eine CSV-Datei', 'csv datei übersetzen anleitung', 'Schritt für Schritt eine CSV-Datei übersetzen, Spalten bleiben erhalten.'),
      card('/de/tools/csv-zu-excel', 'CSV in Excel umwandeln', 'csv in excel umwandeln', 'Kostenloses Tool, das eine CSV-Datei in eine Excel-Datei umwandelt.'),
    ],
  },
];

// expected: which passages must be at or above the link threshold.
const LINKS = [
  {
    id: 'shopify-guide', expected: [true, false],
    target: { path: '/features/shopify', title: 'Translate your Shopify product export', summary: 'Translates the text fields of a Shopify product CSV and keeps variants and SKUs.' },
    passages: [
      { from_page: 'How to sell in five countries', phrase: 'shopify product export', passage: 'Before launching in Germany, translate your Shopify product export so titles and descriptions read naturally; the rest of the catalogue can stay as it is until the first orders come in.' },
      { from_page: 'Our 2026 changelog', phrase: 'shopify product export', passage: 'Version 3.2 is out. Among forty other small changes, the date column of a Shopify product export is no longer parsed as a number. Thanks to everyone who reported it.' },
    ],
  },
];

if (!process.env.OPENROUTER_API_KEY) {
  console.error('Set OPENROUTER_API_KEY.');
  process.exit(2);
}
const client = openRouterClient({ apiKey: process.env.OPENROUTER_API_KEY });
const models = process.argv.slice(2).length ? process.argv.slice(2) : ['typesafe/jev-1.14', 'typesafe/jev-1.16'];
const verdicts = {};
let failed = false;

for (const model of models) {
  const decide = (state, questions) => client.decide(JSON.stringify({ model, state, questions }));
  verdicts[model] = {};
  const misses = [];
  let total = 0;
  let cost = 0;
  const log = [];

  const pageAnswers = await Promise.all(PAGES.map((c) => decide(pageState(c.p), PAGE_QUESTIONS)));
  for (const [i, c] of PAGES.entries()) {
    const a = pageAnswers[i];
    cost += a.cost;
    const parts = [];
    // analyze-core.mjs reports an error page as a soft 404 alone: its fit scores make no finding.
    const errorPage = FLAG.error_page(a.answers.error_page.noul);
    for (const [code, flagged] of Object.entries(FLAG)) {
      const p = a.answers[code].noul;
      if (errorPage && FITS.includes(code)) {
        parts.push(`${code} ${p.toFixed(2)} (error page)`);
        continue;
      }
      const got = flagged(p);
      verdicts[model][`${c.id}:${code}`] = got;
      total++;
      parts.push(`${code} ${p.toFixed(2)}`);
      if (got !== c.expected.includes(code)) misses.push(`${c.id} ${code}=${p.toFixed(2)} (expected ${c.expected.includes(code) ? 'flag' : 'pass'})`);
    }
    log.push(`  ${c.id.padEnd(20)} ${parts.join('  ')}`);
  }

  const cannibalAnswers = await Promise.all(CANNIBALS.map((c) => decide(
    { page: c.page, candidates: c.candidates.map((x, n) => ({ n: n + 1, ...x })) },
    Object.fromEntries(c.candidates.map((_, n) => [`same_${n + 1}`, sameSearchQuestion(n + 1)])),
  )));
  for (const [i, c] of CANNIBALS.entries()) {
    cost += cannibalAnswers[i].cost;
    c.candidates.forEach((x, n) => {
      const p = cannibalAnswers[i].answers[`same_${n + 1}`].noul;
      const got = p >= CANNIBAL;
      verdicts[model][`${c.id}:${x.path}`] = got;
      total++;
      log.push(`  ${`${c.id} ${x.path}`.padEnd(44)} same search ${p.toFixed(2)}`);
      if (got !== c.expected[n]) misses.push(`${c.id} ${x.path} same=${p.toFixed(2)} (expected ${c.expected[n] ? '>=' : '<'} ${CANNIBAL})`);
    });
  }

  const linkAnswers = await Promise.all(LINKS.map((c) => decide(
    { target_page: c.target, passages: c.passages.map((x, n) => ({ n: n + 1, ...x })) },
    Object.fromEntries(c.passages.map((_, n) => [`link_${n + 1}`, linkQuestion(n + 1)])),
  )));
  for (const [i, c] of LINKS.entries()) {
    cost += linkAnswers[i].cost;
    c.passages.forEach((x, n) => {
      const p = linkAnswers[i].answers[`link_${n + 1}`].noul;
      const got = p >= LINK;
      verdicts[model][`${c.id}:${n + 1}`] = got;
      total++;
      log.push(`  ${`${c.id} passage ${n + 1}`.padEnd(44)} link ${p.toFixed(2)}`);
      if (got !== c.expected[n]) misses.push(`${c.id} passage ${n + 1} link=${p.toFixed(2)} (expected ${c.expected[n] ? '>=' : '<'} ${LINK})`);
    });
  }

  console.log(`\n${model}: ${total - misses.length}/${total} on the right side of the threshold, ${cost.toFixed(5)} $`);
  for (const l of log) console.log(l);
  for (const m of misses) console.log(`  MISS ${m}`);
  if (misses.length) failed = true;
}

if (models.length === 2) {
  const [a, b] = models;
  const diff = Object.keys(verdicts[a]).filter((k) => verdicts[a][k] !== verdicts[b][k]);
  console.log(`\n${a} vs ${b}: ${diff.length} verdict(s) differ${diff.length ? `: ${diff.join(', ')}` : ''}`);
}
process.exit(failed ? 1 : 0);
