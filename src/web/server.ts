// The read-only human web UI — docs/PLAN.md §5/§6, issue #14.
//
// A browsable surface over the same resident {@link ReadModel} the machine read
// API serves (so the UI and the agents see identical slices/pages). It is
// read-only: no write routes, no mutation — just the L1 browse index, search,
// the three reverse lookups (by repo / concept / capability), and record/page
// detail. Every page shows a record's/page's **trust**, **altitude**, and
// **staleness** so a human weighs freshness the same way an agent would.
//
// Auth. The ALB runs Entra OIDC for these routes and forwards the authenticated
// email in `x-amzn-oidc-data` (see http/oidc.ts). We fail closed: a request
// without a decodable identity is refused 401 — in production the ALB would have
// already bounced it to the IdP, so this only trips on misconfig/direct access.
//
// Telemetry. Every read records a query→hit usage event (telemetry/usage.ts) for
// coverage and token-savings measurement.

import type http from "node:http";
import type { ReadModel, ApiPointer, PageView, GetResult } from "../read/ReadModel.js";
import type { Altitude } from "../corpus/curator.js";
import { parseOidcData, type OidcIdentity } from "../http/oidc.js";
import type { UsageAction, UsageTelemetry } from "../telemetry/usage.js";

/** Escape the five characters that are unsafe in HTML text/attribute context. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Build a same-origin relative URL with an encoded query string. */
function href(path: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  return query ? `${path}?${query}` : path;
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
  const body = `<!doctype html>\n${html}`;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

// ── badges ──────────────────────────────────────────────────────────────────

function trustBadge(trust: string): string {
  return `<span class="badge trust-${escapeHtml(trust)}">${escapeHtml(trust)}</span>`;
}

function altitudeBadge(altitude: Altitude | null): string {
  if (!altitude) return "";
  return `<span class="badge alt">${escapeHtml(altitude)}</span>`;
}

/** A staleness badge: red "stale" past the TTL, otherwise the fresh-until date. */
function staleBadge(stale: boolean, staleAfter: string | null): string {
  if (stale) {
    const until = staleAfter ? ` since ${escapeHtml(staleAfter)}` : "";
    return `<span class="badge stale">stale${until}</span>`;
  }
  if (staleAfter) return `<span class="badge fresh">fresh until ${escapeHtml(staleAfter)}</span>`;
  return `<span class="badge">no TTL</span>`;
}

// ── layout ────────────────────────────────────────────────────────────────────

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0; }
  header { display: flex; align-items: baseline; gap: 1rem; padding: .75rem 1.25rem;
    border-bottom: 1px solid #8884; flex-wrap: wrap; }
  header a.brand { font-weight: 600; text-decoration: none; color: inherit; }
  header nav { display: flex; gap: .75rem; font-size: .9rem; }
  header .who { margin-left: auto; font-size: .85rem; opacity: .7; }
  main { max-width: 60rem; margin: 0 auto; padding: 1.25rem; }
  form.search { display: flex; gap: .5rem; margin: 0 0 1rem; }
  form.search input[type=search] { flex: 1; padding: .5rem .6rem; font-size: 1rem; }
  form.search button { padding: .5rem 1rem; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; margin-top: 1.5rem; }
  ul.tags { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: .4rem; }
  ul.tags li a { display: inline-block; padding: .15rem .5rem; border: 1px solid #8886;
    border-radius: .4rem; text-decoration: none; color: inherit; font-size: .9rem; }
  .result { padding: .6rem 0; border-bottom: 1px solid #8883; }
  .result .title { font-size: 1.05rem; }
  .meta { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; margin: .25rem 0; }
  .badge { font-size: .72rem; padding: .05rem .4rem; border-radius: .3rem;
    border: 1px solid #8886; text-transform: uppercase; letter-spacing: .02em; }
  .badge.trust-canonical { border-color: #2a7; color: #2a7; }
  .badge.stale { border-color: #d33; color: #d33; }
  .badge.fresh { border-color: #2a7; }
  .badge.alt { border-color: #58f; color: #58f; }
  pre { white-space: pre-wrap; word-wrap: break-word; background: #8881; padding: 1rem;
    border-radius: .4rem; overflow-x: auto; }
  .muted { opacity: .65; } .empty { opacity: .65; font-style: italic; }
  table.stats { border-collapse: collapse; } table.stats td { padding: .15rem .75rem .15rem 0; }
`;

/** Wrap page content in the shared document, with the search bar and identity. */
function layout(title: string, identity: OidcIdentity, body: string): string {
  return `<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · knowledge</title><style>${STYLE}</style></head>
<body>
<header>
  <a class="brand" href="/">knowledge</a>
  <nav><a href="/">browse</a><a href="/stats">stats</a></nav>
  <span class="who">${escapeHtml(identity.email)}</span>
</header>
<main>
<form class="search" action="/search" method="get">
  <input type="search" name="q" placeholder="Search the corpus…" aria-label="Search">
  <button type="submit">Search</button>
</form>
${body}
</main></body></html>`;
}

// ── views ──────────────────────────────────────────────────────────────────────

/** A sorted list of tag chips linking to a reverse-lookup page. */
function tagList(path: string, param: string, entries: Record<string, number>): string {
  const keys = Object.keys(entries).sort((a, b) => a.localeCompare(b));
  if (keys.length === 0) return `<p class="empty">none</p>`;
  const items = keys
    .map(
      (key) =>
        `<li><a href="${escapeHtml(href(path, { [param]: key }))}">${escapeHtml(key)} ` +
        `<span class="muted">(${entries[key]})</span></a></li>`,
    )
    .join("");
  return `<ul class="tags">${items}</ul>`;
}

/** The L1 browse index: corpus size + the repos / capabilities / concepts to drill into. */
function renderIndex(model: ReadModel, identity: OidcIdentity): string {
  // An empty query with no filters lists the whole live corpus; its facet counts
  // are the full set of repos / concepts / capabilities to browse by.
  const all = model.search("");
  const body = `
<h1>Knowledge corpus</h1>
<p class="muted">${model.recordCount} records · ${all.total} live · browse by scope, or search above.</p>
<h2>Repositories <span class="muted">(L2 cards)</span></h2>
${tagList("/repo", "repo", all.facets.repos)}
<h2>Capabilities <span class="muted">(L3 traces)</span></h2>
${tagList("/capability", "slug", all.facets.capabilities)}
<h2>Concepts</h2>
${tagList("/concept", "slug", all.facets.concepts)}
`;
  return layout("Browse", identity, body);
}

/** One search/reverse-lookup hit row. */
function renderPointer(p: ApiPointer): string {
  const tags = [...p.repos, ...p.concepts, ...p.capabilities]
    .map((t) => `<span class="badge">${escapeHtml(t)}</span>`)
    .join(" ");
  const superseded = p.supersedes
    ? ` <span class="badge muted">supersedes ${escapeHtml(p.supersedes)}</span>`
    : "";
  return `<div class="result">
  <div class="title"><a href="${escapeHtml(href("/record", { id: p.id }))}">${escapeHtml(p.title)}</a></div>
  <div class="meta">${trustBadge(p.trust)}${altitudeBadge(p.altitude)}${staleBadge(p.stale, p.staleAfter)}
    <span class="badge">${escapeHtml(p.kind)}</span>${superseded}</div>
  <div class="muted">${escapeHtml(p.summary)}</div>
  <div class="meta">${tags}</div>
</div>`;
}

function renderPointerList(pointers: readonly ApiPointer[]): string {
  if (pointers.length === 0) return `<p class="empty">No matching records.</p>`;
  return pointers.map(renderPointer).join("");
}

function renderSearch(model: ReadModel, identity: OidcIdentity, query: string): { html: string; hits: ApiPointer[] } {
  const result = model.search(query);
  const heading = query
    ? `<h1>Results for “${escapeHtml(query)}”</h1>`
    : `<h1>All records</h1>`;
  const body = `${heading}
<p class="muted">${result.total} match${result.total === 1 ? "" : "es"}${
    result.pointers.length < result.total ? `, showing ${result.pointers.length}` : ""
  }.</p>
${renderPointerList(result.pointers)}`;
  return { html: layout(query ? `Search: ${query}` : "All records", identity, body), hits: result.pointers };
}

/** A compiled L2/L3 page block (content rendered verbatim, staleness surfaced). */
function renderPageBlock(page: PageView): string {
  const split = page.overThreshold
    ? ` <span class="badge stale">over ${page.lineCount} lines — split candidate</span>`
    : "";
  const seams = page.seams.length
    ? `<p class="muted">seams: ${page.seams.map(escapeHtml).join(", ")}</p>`
    : "";
  return `<div class="meta">${altitudeBadge(page.altitude)}${staleBadge(page.stale, page.staleAfter)}
  <span class="badge">${page.records.length} records</span>${split}</div>
${seams}
<pre>${escapeHtml(page.content)}</pre>`;
}

/** A reverse-lookup page: the compiled card (if any) + the record slice. */
function renderReverse(
  identity: OidcIdentity,
  kind: "repo" | "concept" | "capability",
  key: string,
  pointers: readonly ApiPointer[],
  page: PageView | null,
): string {
  const label = { repo: "Repository", concept: "Concept", capability: "Capability" }[kind];
  const body = `<h1>${label}: ${escapeHtml(key)}</h1>
${page ? `<h2>Compiled page</h2>${renderPageBlock(page)}` : ""}
<h2>Records</h2>
${renderPointerList(pointers)}`;
  return layout(`${label}: ${key}`, identity, body);
}

/** Record / page / artifact detail from a `get`. */
function renderGet(identity: OidcIdentity, ref: string, result: GetResult): string {
  if (result.type === "record") {
    const fm = result.frontmatter;
    const repoLinks = (arr: readonly string[], path: string, param: string) =>
      arr.length
        ? arr
            .map((v) => `<a href="${escapeHtml(href(path, { [param]: v }))}">${escapeHtml(v)}</a>`)
            .join(", ")
        : `<span class="muted">none</span>`;
    const body = `<h1>${escapeHtml(fm.title)}</h1>
<div class="meta">${trustBadge(fm.trust)}${altitudeBadge(result.freshness.altitude)}
  ${staleBadge(result.freshness.stale, result.freshness.staleAfter)}
  <span class="badge">${escapeHtml(fm.kind)}</span></div>
<p class="muted">${escapeHtml(fm.summary)}</p>
<p><span class="muted">id</span> ${escapeHtml(fm.id)} ·
  <span class="muted">repos</span> ${repoLinks(fm.repos, "/repo", "repo")} ·
  <span class="muted">concepts</span> ${repoLinks(fm.concepts, "/concept", "slug")} ·
  <span class="muted">capabilities</span> ${repoLinks(fm.capabilities, "/capability", "slug")}</p>
<p class="muted">last verified ${escapeHtml(fm.last_verified)} · by ${escapeHtml(fm.author)}</p>
<pre>${escapeHtml(result.body)}</pre>`;
    return layout(fm.title, identity, body);
  }
  if (result.type === "page") {
    const body = `<h1>${escapeHtml(result.path)}</h1>${renderPageBlock(result.page)}`;
    return layout(result.path, identity, body);
  }
  const body = `<h1>${escapeHtml(ref)}</h1><pre>${escapeHtml(result.content)}</pre>`;
  return layout(ref, identity, body);
}

function renderStats(model: ReadModel, identity: OidcIdentity, telemetry: UsageTelemetry): string {
  const s = telemetry.stats();
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const actionRows = (Object.entries(s.byAction) as [UsageAction, number][])
    .map(([a, n]) => `<tr><td>${escapeHtml(a)}</td><td>${n}</td></tr>`)
    .join("");
  const body = `<h1>Usage telemetry</h1>
<p class="muted">query→hit over the retained window — the coverage &amp; token-savings signal.</p>
<table class="stats">
  <tr><td>reads recorded</td><td>${s.events}</td></tr>
  <tr><td>hits</td><td>${s.hits}</td></tr>
  <tr><td>misses</td><td>${s.misses}</td></tr>
  <tr><td>hit rate</td><td>${pct(s.hitRate)}</td></tr>
  <tr><td>records answering ≥1 read</td><td>${s.recordsAnswered} / ${model.recordCount}</td></tr>
  ${actionRows}
</table>`;
  return layout("Usage", identity, body);
}

function sendNotFound(res: http.ServerResponse, identity: OidcIdentity): void {
  sendHtml(res, 404, layout("Not found", identity, `<h1>Not found</h1><p class="empty">No such page.</p>`));
}

function sendBadRequest(res: http.ServerResponse, identity: OidcIdentity, message: string): void {
  sendHtml(res, 400, layout("Bad request", identity, `<h1>Bad request</h1><p class="empty">${escapeHtml(message)}</p>`));
}

/**
 * Serve one human web request. Fails closed on auth, answers 503 until the model
 * is built, then routes the browse/search/lookup/detail views. Records a query→hit
 * usage event for every read. Only handles GET (the UI is read-only).
 */
export function handleWeb(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  model: ReadModel | undefined,
  telemetry: UsageTelemetry,
  path: string,
  url: URL,
): void {
  // Fail closed first: no ALB-issued OIDC identity → no access, whatever the
  // method. The ALB would normally have redirected to the IdP already, so this
  // only trips on misconfig/direct hit. Authenticate before applying the
  // read-only (GET-only) restriction so an unauthenticated request always 401s.
  const identity = parseOidcData(req.headers["x-amzn-oidc-data"]);
  if (!identity) {
    res.setHeader("WWW-Authenticate", "OIDC");
    sendHtml(
      res,
      401,
      `<html><head><title>Sign-in required</title></head><body>
<h1>Sign-in required</h1>
<p>This UI is behind Entra OIDC. Authenticate through the load balancer to continue.</p>
</body></html>`,
    );
    return;
  }

  if ((req.method ?? "GET") !== "GET") {
    res.setHeader("Allow", "GET");
    sendHtml(res, 405, `<html><body><h1>Method not allowed</h1></body></html>`);
    return;
  }

  if (!model) {
    sendHtml(res, 503, layout("Starting", identity, `<h1>Starting…</h1><p class="empty">The corpus index is still building.</p>`));
    return;
  }

  const record = (action: UsageAction, query: string, hit: boolean, hits: number, recordIds: readonly string[]) =>
    telemetry.record({ surface: "web", action, actor: identity.email, query, hit, hits, recordIds });

  const params = url.searchParams;
  switch (path) {
    case "/": {
      sendHtml(res, 200, renderIndex(model, identity));
      return;
    }
    case "/search": {
      const query = (params.get("q") ?? "").trim();
      const { html, hits } = renderSearch(model, identity, query);
      record("search", query, hits.length > 0, hits.length, hits.map((p) => p.id));
      sendHtml(res, 200, html);
      return;
    }
    case "/record": {
      const id = params.get("id") ?? params.get("path");
      if (!id) {
        sendBadRequest(res, identity, "Supply an 'id' or 'path'.");
        return;
      }
      const result = model.get(id);
      if (!result) {
        record("get", id, false, 0, []);
        sendNotFound(res, identity);
        return;
      }
      record("get", id, true, 1, result.type === "record" ? [result.id] : []);
      sendHtml(res, 200, renderGet(identity, id, result));
      return;
    }
    case "/page": {
      const ref = params.get("path");
      if (!ref) {
        sendBadRequest(res, identity, "Supply a 'path'.");
        return;
      }
      const result = model.get(ref);
      if (!result) {
        record("get", ref, false, 0, []);
        sendNotFound(res, identity);
        return;
      }
      record("get", ref, true, 1, result.type === "record" ? [result.id] : []);
      sendHtml(res, 200, renderGet(identity, ref, result));
      return;
    }
    case "/repo": {
      const repo = params.get("repo");
      if (!repo) {
        sendBadRequest(res, identity, "Supply a 'repo'.");
        return;
      }
      const lookup = model.byRepo(repo);
      record("by-repo", repo, lookup.pointers.length > 0 || lookup.page !== null, lookup.pointers.length + (lookup.page ? 1 : 0), lookup.pointers.map((p) => p.id));
      sendHtml(res, 200, renderReverse(identity, "repo", repo, lookup.pointers, lookup.page));
      return;
    }
    case "/concept": {
      const slug = params.get("slug");
      if (!slug) {
        sendBadRequest(res, identity, "Supply a 'slug'.");
        return;
      }
      const lookup = model.byConcept(slug);
      record("by-concept", slug, lookup.pointers.length > 0, lookup.pointers.length, lookup.pointers.map((p) => p.id));
      sendHtml(res, 200, renderReverse(identity, "concept", slug, lookup.pointers, lookup.page));
      return;
    }
    case "/capability": {
      const slug = params.get("slug");
      if (!slug) {
        sendBadRequest(res, identity, "Supply a 'slug'.");
        return;
      }
      const lookup = model.byCapability(slug);
      record("by-capability", slug, lookup.pointers.length > 0 || lookup.page !== null, lookup.pointers.length + (lookup.page ? 1 : 0), lookup.pointers.map((p) => p.id));
      sendHtml(res, 200, renderReverse(identity, "capability", slug, lookup.pointers, lookup.page));
      return;
    }
    case "/stats": {
      sendHtml(res, 200, renderStats(model, identity, telemetry));
      return;
    }
    default:
      sendNotFound(res, identity);
  }
}
