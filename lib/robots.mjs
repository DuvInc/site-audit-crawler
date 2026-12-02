// robots.txt, read the way RFC 9309 describes it: groups of user-agents, the most specific
// group wins over `*`, and inside a group the longest matching rule wins (Allow on a tie).

export function parseRobots(txt) {
  const groups = [];
  const sitemaps = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const i = line.indexOf(':');
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    if (k === 'user-agent') {
      // Consecutive User-agent lines share one group.
      if (!lastWasAgent) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (k === 'sitemap') sitemaps.push(v);
    // Crawl-delay is not in RFC 9309 but Bing, Yandex and most servers' own bots read it: seconds between requests.
    else if (cur && k === 'crawl-delay') {
      const n = /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
      if (Number.isFinite(n)) cur.crawlDelay = n;
    }
    else if (cur && (k === 'allow' || k === 'disallow') && v) cur.rules.push({ allow: k === 'allow', path: v });
  }
  return { groups, sitemaps };
}

/** The group that applies to `agent`: its own, whole, else `*`. A crawler that matches its own group ignores `*`. */
function groupFor(robots, agent) {
  const ua = agent.toLowerCase();
  return robots.groups.find((x) => x.agents.some((a) => a !== '*' && ua.includes(a))) ?? robots.groups.find((x) => x.agents.includes('*'));
}

/** Is `path` (pathname plus query) allowed for `agent`, a full user-agent string or a bot token? */
export function robotsAllows(robots, path, agent) {
  const g = groupFor(robots, agent);
  if (!g) return true;
  let best = null;
  for (const r of g.rules) {
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(path) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return best ? best.allow : true;
}

/** Seconds the group that applies to `agent` asks between two requests, 0 when it asks none. */
export function robotsCrawlDelay(robots, agent) {
  return groupFor(robots, agent)?.crawlDelay ?? 0;
}
