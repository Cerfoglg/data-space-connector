import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { emailPage, homePage, problemPage, sharePage } from "./pages.js";
import { createWallet, selectForQuery, WalletError } from "./wallet.js";

const SESSION_COOKIE = "__Host-browser_wallet";
const MAX_SESSIONS = 1_000;
const MAX_REQUESTS_PER_SESSION = 10;
const MAX_FORM_BYTES = 4_096;
// the login parameters an app may send; anything else on the login page's address is dropped
const LOGIN_PARAMETERS = [
  "client_id", "redirect_uri", "request_uri", "response_type", "scope", "state", "nonce", "code_challenge", "code_challenge_method",
];

export function createConfig(source) {
  const origin = (value) => new URL(value).origin;
  const domains = source.issuers.flatMap(({ emailDomains }) => emailDomains);
  const repeated = domains.find((domain, index) => domains.indexOf(domain) !== index);
  if (repeated) throw new Error(`two issuers claim the email domain ${repeated}`);
  const numberedIssuers = source.numberedIssuers ?? [];
  const unnumbered = numberedIssuers.find(({ emailDomain, realmUrl }) => ![emailDomain, realmUrl].every((value) => value.split("{n}").length === 2));
  if (unnumbered) throw new Error(`emailDomain and realmUrl of ${unnumbered.id} need {n} exactly once`);
  return Object.freeze({
    ...source,
    numberedIssuers,
    port: source.port ?? 3000,
    publicBaseUrl: origin(source.publicBaseUrl),
    verifierPublicUrl: origin(source.verifierPublicUrl),
    verifierInternalUrl: origin(source.verifierInternalUrl),
    sessionTtlMs: source.sessionTtlMs ?? 30 * 60 * 1000,
    fetchTimeoutMs: source.fetchTimeoutMs ?? 10_000,
  });
}

class SessionStore {
  constructor(now, ttlMs) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  create(id) {
    for (const [key, { expiresAt }] of this.sessions) if (expiresAt <= this.now()) this.sessions.delete(key);
    if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    const session = { id, expiresAt: this.now() + this.ttlMs, requests: new Map(), signIns: new Map(), account: undefined };
    this.sessions.set(id, session);
    return session;
  }

  get(id) {
    const session = this.sessions.get(id);
    if (session && session.expiresAt <= this.now()) this.sessions.delete(id);
    return this.sessions.get(id);
  }

  // a new id for the same session, so that an id known before the sign-in is worthless after it
  rename(session, id) {
    this.sessions.delete(session.id);
    session.id = id;
    this.sessions.set(id, session);
  }
}

function readCookie(header = "", name) {
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

// keeps the newest entries of a map the browser can add to
function remember(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_REQUESTS_PER_SESSION) map.delete(map.keys().next().value);
}

async function readForm(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > MAX_FORM_BYTES) throw new WalletError("form_too_large", "That request was not understood.");
  }
  return new URLSearchParams(body);
}

function defaultLogger(event, details = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));
}

/** The organisation whose Keycloak knows this email address, judged by the part after the "@". */
export function issuerFor(config, email) {
  const [, domain] = /^[^\s@]+@([^\s@]+)$/.exec(email) ?? [];
  return config.issuers.find(({ emailDomains }) => emailDomains.includes(domain)) ?? numberedIssuerFor(config, domain);
}

// One of a series that grows while the wallet runs: its number is in the address and stands for {n}.
// Whether that company exists is for Keycloak to say.
function numberedIssuerFor(config, domain = "") {
  for (const series of config.numberedIssuers) {
    const [before, after] = series.emailDomain.split("{n}");
    const number = domain.startsWith(before) && domain.endsWith(after) ? domain.slice(before.length, domain.length - after.length) : "";
    if (/^[1-9][0-9]{0,3}$/.test(number)) {
      return Object.fromEntries(Object.entries(series).map(([name, value]) => [name, value.replaceAll("{n}", number)]));
    }
  }
  return undefined;
}

export function createWalletServer({
  config,
  fetchImpl = globalThis.fetch,
  randomBytesImpl = randomBytes,
  now = Date.now,
  logger = defaultLogger,
}) {
  const wallet = createWallet({ config, fetchImpl, now, randomBytesImpl });
  const sessions = new SessionStore(now, config.sessionTtlMs);
  const opaque = () => randomBytesImpl(32).toString("base64url");
  const apps = config.relyingParties;

  // a form here ends at Keycloak or at an app, and browsers hold the redirects of a form to this list
  const formTargets = [...[...config.issuers, ...config.numberedIssuers].map(({ realmUrl }) => realmUrl), ...apps.map(({ callbackUrl }) => callbackUrl)];
  const formAction = ["'self'", ...new Set(formTargets.map((url) => new URL(url).origin))].join(" ");
  const headers = (contentType) => ({
    "Cache-Control": "no-store",
    "Content-Type": contentType,
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
    // not "no-referrer": browsers then send "Origin: null" with the forms, which the check below refuses
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  const cookie = (id) => `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`;

  const sendHtml = (response, status, body) => {
    response.writeHead(status, headers("text/html; charset=utf-8"));
    response.end(body);
  };
  const redirect = (response, location, extra = {}) => {
    response.writeHead(303, { ...headers("text/plain; charset=utf-8"), Location: location, ...extra });
    response.end("Redirecting");
  };
  const sharePath = (requestId) => `/share?${new URLSearchParams({ request: requestId })}`;

  // Only a login that ends at a known page of a known app is started: the code the verifier hands out
  // signs its holder in, so an address from a link somebody sent must not decide where it goes.
  function findApp(parameters) {
    return apps.find(
      (app) =>
        parameters.client_id === app.clientId &&
        (app.requestUri
          ? parameters.request_uri === app.requestUri && parameters.redirect_uri === undefined
          : parameters.redirect_uri === app.callbackUrl && parameters.request_uri === undefined),
    );
  }

  function pendingRequest(session, requestId) {
    const pending = session?.requests.get(requestId);
    if (!pending) {
      throw new WalletError("request_unknown", "This sign-in is no longer open. Start it again from the app you want to use.");
    }
    return pending;
  }

  function currentAccount(session) {
    if (session.account && session.account.expiresAt <= now()) session.account = undefined;
    return session.account;
  }

  async function sendToKeycloak(response, session, { requestId, issuer, email, withCredential = false, freshLogin = false }) {
    const signIn = await wallet.startSignIn(issuer, email, { withCredential });
    remember(session.signIns, signIn.state, { requestId, issuer, email, withCredential, freshLogin, codeVerifier: signIn.codeVerifier });
    redirect(response, signIn.url);
  }

  async function openSelection(pending, account) {
    const login = await wallet.openLogin(pending.app, pending.parameters);
    const selection = selectForQuery(account.credential, login.dcqlQuery);
    if (!selection) {
      throw new WalletError("credential_not_accepted", `${pending.app.name} asks for a credential this account does not have. Use another account.`);
    }
    return { login, selection };
  }

  const routes = {
    "GET /health": async ({ response }) => {
      response.writeHead(200, headers("application/json; charset=utf-8"));
      response.end(JSON.stringify({ status: "ok", service: "browser-wallet" }));
    },

    "GET /": async ({ response, session }) => {
      sendHtml(response, 200, homePage({ account: session && currentAccount(session), apps }));
    },

    // the button on the verifier's login page leads here, with that page's own parameters
    "GET /login": async ({ response, url, session }) => {
      const parameters = Object.fromEntries(
        LOGIN_PARAMETERS.filter((name) => url.searchParams.has(name)).map((name) => [name, url.searchParams.get(name)]),
      );
      const app = findApp(parameters);
      if (!app) {
        throw new WalletError("app_unknown", "This wallet does not know the app that asked you to sign in.");
      }
      const active = session ?? sessions.create(opaque());
      const requestId = opaque();
      remember(active.requests, requestId, { app, parameters });
      logger("login_requested", { app: app.name });
      redirect(response, sharePath(requestId), { "Set-Cookie": cookie(active.id) });
    },

    "GET /share": async ({ response, url, session }) => {
      const requestId = url.searchParams.get("request");
      const pending = pendingRequest(session, requestId);
      const account = currentAccount(session);
      if (!account) {
        sendHtml(response, 200, emailPage({ app: pending.app.name, requestId }));
        return;
      }
      const { selection } = await openSelection(pending, account);
      pending.shown = JSON.stringify(selection.claims);
      sendHtml(response, 200, sharePage({ app: pending.app.name, issuer: account.issuer, selection, requestId }));
    },

    "POST /sign-in": async ({ response, form, session }) => {
      const requestId = form.get("request");
      const pending = pendingRequest(session, requestId);
      const email = (form.get("email") ?? "").trim().toLowerCase();
      const issuer = issuerFor(config, email);
      const askAgain = () => sendHtml(response, 400, emailPage({ app: pending.app.name, requestId, rejected: email }));
      if (!issuer) {
        askAgain();
        return;
      }
      try {
        await sendToKeycloak(response, session, { requestId, issuer, email });
      } catch (error) {
        // a number of a series that no company has, or no longer has
        if (!["oidc_metadata_http_404", "issuer_metadata_http_404"].includes(error.reason)) throw error;
        askAgain();
      }
    },

    "GET /callback": async ({ response, url, session }) => {
      const signIn = session?.signIns.get(url.searchParams.get("state"));
      const code = url.searchParams.get("code");
      if (!signIn || !code) {
        throw new WalletError("callback_invalid", "The sign-in was cancelled or took too long. Start it again from the app you want to use.");
      }
      session.signIns.delete(url.searchParams.get("state"));
      const { issuer, email, requestId } = signIn;
      const pending = pendingRequest(session, requestId);
      const person = await wallet.finishSignIn(issuer, code, signIn.codeVerifier);
      // While somebody is signed in at Keycloak, it answers for them without asking, whatever address
      // was typed here. That session is ended, and the person who typed is asked for their password.
      // Whoever comes back from that fresh login is meant: the address can be changed on Keycloak's page.
      if (person.email !== email && !signIn.freshLogin) {
        pending.signInAs = { issuer, email };
        logger("other_account_signed_out", { issuer: issuer.id });
        redirect(response, await wallet.signOutUrl(issuer, person.tokens.id_token, requestId));
        return;
      }
      if (!signIn.withCredential) {
        await sendToKeycloak(response, session, { requestId, issuer, email: person.email, withCredential: true });
        return;
      }
      session.account = { issuer, email: person.email, ...(await wallet.receiveCredential(issuer, person.tokens)) };
      sessions.rename(session, opaque());
      logger("credential_received", { issuer: issuer.id });
      redirect(response, sharePath(requestId), { "Set-Cookie": cookie(session.id) });
    },

    "POST /share": async ({ response, form, session }) => {
      const requestId = form.get("request");
      const pending = pendingRequest(session, requestId);
      const account = currentAccount(session);
      if (!account) {
        redirect(response, sharePath(requestId));
        return;
      }
      const { login, selection } = await openSelection(pending, account);
      // the verifier now asks for something else than the page listed: ask again
      if (pending.shown !== JSON.stringify(selection.claims)) {
        redirect(response, sharePath(requestId));
        return;
      }
      const target = await wallet.present(pending.app, login, selection, account.key);
      session.requests.delete(requestId);
      logger("credential_presented", { app: pending.app.name, issuer: account.issuer.id });
      redirect(response, target);
    },

    "POST /switch": async ({ response, form, session }) => {
      const requestId = form.get("request") ?? "";
      const account = session?.account;
      if (!account) {
        redirect(response, requestId ? sharePath(requestId) : "/");
        return;
      }
      session.account = undefined;
      logger("signed_out", { issuer: account.issuer.id });
      redirect(response, await wallet.signOutUrl(account.issuer, account.idToken, requestId));
    },

    // Keycloak returns here once its own session has ended
    "GET /signed-out": async ({ response, url, session }) => {
      const requestId = url.searchParams.get("state");
      const pending = session?.requests.get(requestId);
      if (pending?.signInAs) {
        const { issuer, email } = pending.signInAs;
        pending.signInAs = undefined;
        await sendToKeycloak(response, session, { requestId, issuer, email, freshLogin: true });
        return;
      }
      redirect(response, pending ? sharePath(requestId) : "/");
    },
  };

  const server = http.createServer(async (request, response) => {
    let url;
    let session;
    let form;
    try {
      url = new URL(request.url, config.publicBaseUrl);
      const route = routes[`${request.method} ${url.pathname}`];
      if (!route) {
        sendHtml(response, 404, problemPage({ title: "Page not found", message: "There is nothing at this address.", apps }));
        return;
      }
      session = sessions.get(readCookie(request.headers.cookie, SESSION_COOKIE));
      if (request.method === "POST") {
        // SameSite=Lax already keeps the cookie off a form on another site; this says so explicitly
        if (request.headers.origin !== config.publicBaseUrl) {
          throw new WalletError("origin_invalid", "That request did not come from this wallet.");
        }
        form = await readForm(request);
      }
      await route({ response, url, session, form });
    } catch (error) {
      const known = error instanceof WalletError;
      logger("request_failed", { path: url?.pathname, reason: known ? error.reason : "internal", error: known ? undefined : error.name });
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const requestId = (form ?? url?.searchParams)?.get("request");
      sendHtml(
        response,
        known ? 400 : 500,
        problemPage({
          title: "We could not sign you in",
          message: known ? error.message : "Something went wrong in the wallet. Try again.",
          requestId: session?.requests.has(requestId) ? requestId : undefined,
          apps,
        }),
      );
    }
  });

  return { server, sessions };
}

// Kubernetes serves a ConfigMap through symlinks, so both sides are resolved before comparing
export function isMainModule(moduleUrl = import.meta.url, executablePath = process.argv[1]) {
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(executablePath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const config = createConfig(JSON.parse(readFileSync(process.env.CONFIG_FILE ?? "/config/config.json", "utf8")));
  const { server } = createWalletServer({ config });
  server.listen(config.port, "0.0.0.0", () => defaultLogger("wallet_started", { port: config.port }));
  const shutDown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutDown);
  process.on("SIGTERM", shutDown);
}
