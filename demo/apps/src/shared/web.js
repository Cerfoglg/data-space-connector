// The little a server-rendered site needs: escaped HTML, sessions, form posts and one place that
// turns a problem into a page. No dependencies.
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

const MAX_FORM_BYTES = 4_096;
const MAX_SESSIONS = 2_000;

class Markup {
  constructor(text) {
    this.text = text;
  }

  toString() {
    return this.text;
  }
}

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" };

function render(value) {
  if (value instanceof Markup) return value.text;
  if (Array.isArray(value)) return value.map(render).join("");
  if (value === undefined || value === null || value === false) return "";
  return String(value).replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

/** HTML in which every inserted value is escaped, unless it is itself made with html`…`. */
export function html(strings, ...values) {
  return new Markup(strings.reduce((text, part, index) => text + render(values[index - 1]) + part));
}

/** A problem whose title and message are written for the person in front of the page. */
export class PageError extends Error {
  constructor(reason, { status = 400, title = "That did not work", message, retry, cause } = {}) {
    super(message, { cause });
    Object.assign(this, { reason, status, title, retry });
  }
}

export const opaque = () => randomBytes(32).toString("base64url");

export function log(event, details = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));
}

/** Keeps the newest entries of a map that a browser can add to. */
export function remember(map, key, value, limit = 10) {
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

export class Sessions {
  constructor({ cookie, ttlMs, now = Date.now, create }) {
    Object.assign(this, { cookie, ttlMs, now, createData: create, sessions: new Map() });
  }

  create() {
    for (const [id, { expiresAt }] of this.sessions) if (expiresAt <= this.now()) this.sessions.delete(id);
    if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    const session = { ...this.createData(), id: opaque(), expiresAt: this.now() + this.ttlMs };
    this.sessions.set(session.id, session);
    return session;
  }

  /** A new id for the same session, so that an id known before the sign-in is worthless after it. */
  renew(session) {
    this.sessions.delete(session.id);
    session.id = opaque();
    session.expiresAt = this.now() + this.ttlMs;
    this.sessions.set(session.id, session);
  }

  drop(session) {
    this.sessions.delete(session.id);
  }

  ofRequest(request) {
    for (const part of (request.headers.cookie ?? "").split(";")) {
      const [name, ...value] = part.trim().split("=");
      if (name !== this.cookie) continue;
      const session = this.sessions.get(value.join("="));
      if (session && session.expiresAt > this.now()) return session;
    }
    return undefined;
  }

  headerFor(session) {
    const value = session ? `${session.id}; Max-Age=${Math.floor(this.ttlMs / 1000)}` : "; Max-Age=0";
    return { "Set-Cookie": `${this.cookie}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax` };
  }
}

async function readForm(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_FORM_BYTES) throw new PageError("form_too_large", { status: 413, message: "That form was too large." });
  }
  return new URLSearchParams(body);
}

/**
 * A server for the routes, keyed "GET /path". A route may also be found by `match(url)`, which
 * returns a handler. Every handler gets { request, response, url, session, form } and the helpers.
 */
export function createSite({ baseUrl, sessions, routes, match = () => undefined, problemPage, formTargets = [], files = {} }) {
  const policy = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "script-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    // browsers hold the redirects that follow a form to this list as well
    `form-action ${["'self'", ...new Set(formTargets.map((target) => new URL(target).origin))].join(" ")}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const headers = (contentType, extra) => ({
    "Cache-Control": "no-store",
    "Content-Type": contentType,
    "Content-Security-Policy": policy,
    // not "no-referrer": browsers then send "Origin: null" with forms, which the check below refuses
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });

  const send = (response, status, contentType, body, extra) => {
    response.writeHead(status, headers(contentType, extra));
    response.end(body);
  };
  const helpers = {
    page: (response, page, { status = 200, ...extra } = {}) => send(response, status, "text/html; charset=utf-8", String(page), extra),
    json: (response, value) => send(response, 200, "application/json; charset=utf-8", JSON.stringify(value)),
    redirect: (response, location, extra) => send(response, 303, "text/plain; charset=utf-8", "", { Location: location, ...extra }),
  };

  return http.createServer(async (request, response) => {
    let url;
    let session;
    try {
      url = new URL(request.url, baseUrl);
      if (request.method === "GET" && files[url.pathname]) {
        const { type, body } = files[url.pathname];
        send(response, 200, type, body, { "Cache-Control": "public, max-age=86400" });
        return;
      }
      if (request.method === "GET" && url.pathname === "/health") {
        helpers.json(response, { status: "ok" });
        return;
      }
      const handler = routes[`${request.method} ${url.pathname}`] ?? (request.method === "GET" ? match(url) : undefined);
      session = sessions.ofRequest(request);
      if (!handler) throw new PageError("not_found", { status: 404, title: "There is no page at this address", message: "Check the address, or start again from the first page." });
      let form;
      if (request.method === "POST") {
        // SameSite=Lax already keeps the cookie off a form on another site; this says so explicitly
        if (request.headers.origin !== baseUrl) throw new PageError("origin_invalid", { status: 403, message: "That form did not come from this site." });
        form = await readForm(request);
      }
      await handler({ request, response, url, session, form, ...helpers });
    } catch (error) {
      const known = error instanceof PageError;
      log("request_failed", { path: url?.pathname, reason: known ? error.reason : "internal", detail: known ? error.cause?.message : error.stack });
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const shown = known ? error : new PageError("internal", { status: 500, title: "Something went wrong here", message: "Try again in a moment." });
      helpers.page(response, problemPage(shown, session), { status: shown.status });
    }
  });
}

export function readAsset(name, type) {
  return { type, body: readFileSync(new URL(`../assets/${name}`, import.meta.url)) };
}

/** True when the module was started directly. Kubernetes serves the files through links, so both sides are resolved. */
export function isMain(moduleUrl) {
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

export function serve(server, port = Number(process.env.PORT ?? 3000)) {
  server.listen(port, "0.0.0.0", () => log("started", { port }));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
