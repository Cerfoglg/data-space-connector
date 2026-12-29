// The visitors' guide. It is an ordinary client of the data space: it signs people in at the
// provider's verifier and asks for data at the provider's gateway, at the public addresses.
import { createHash } from "node:crypto";

import { addressesOf, internal } from "../shared/addresses.js";
import { companyIdOfDid, dataPathOf } from "../shared/companies.js";
import { files } from "../shared/look.js";
import { createSite, isMain, log, opaque, PageError, readAsset, remember, serve, Sessions } from "../shared/web.js";
import { createPages } from "./pages.js";

const CLIENT_ID = "data-service";
const SCOPE = "default";
const EXAMPLE = "sample-wind-farm"; // the ready-made seller, see src/manager/company.js

export function createPortalServer({ addresses, services, fetchImpl = globalThis.fetch, now = Date.now }) {
  const pages = createPages({ addresses });
  const callbackUrl = `${addresses.portal}/callback`;
  const sessions = new Sessions({
    cookie: "__Host-guide",
    ttlMs: 30 * 60 * 1000,
    now,
    create: () => ({ logins: new Map(), account: undefined }),
  });

  async function call(what, url, options) {
    try {
      return await fetchImpl(url, { ...options, signal: AbortSignal.timeout(15_000) });
    } catch (cause) {
      throw new PageError(`${what}_unreachable`, { status: 502, title: "A part of the data space did not answer", message: "Try again in a moment.", cause });
    }
  }

  async function callJson(what, url, options) {
    const response = await call(what, url, options);
    if (!response.ok) throw new PageError(`${what}_http_${response.status}`, { status: 502, title: "A part of the data space did not answer", message: "Try again in a moment." });
    return response.json();
  }

  // the verifier's own document, in which the demo's wallet stands in for the login page
  const discovery = () => callJson("discovery", `${addresses.wallet}/${CLIENT_ID}/.well-known/openid-configuration`);

  const accountOf = (session) => (session?.account?.expiresAt > now() ? session.account : undefined);

  /** The companies of the demo, as the marketplace knows them. */
  async function companies() {
    const organizations = await callJson("companies", `${services.tmForum}/party/v4/organization?limit=1000`);
    return organizations
      .filter(({ status }) => status !== "closed")
      .map(({ tradingName, externalReference = [] }) => ({
        id: externalReference.map(({ name }) => companyIdOfDid(name, addresses)).find(Boolean),
        name: tradingName,
      }))
      .filter(({ id }) => id)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Asks the seller's connector, like any other client would. */
  async function ask(account, companyId, limit) {
    const response = await call("data", addresses.data + dataPathOf(companyId, limit), { headers: { Authorization: `Bearer ${account.token}`, Accept: "application/json" } });
    if (response.status === 200) return { state: "open", readings: await response.json() };
    return { state: { 401: "expired", 403: "closed" }[response.status] ?? "unknown" };
  }

  /** Wraps a page that only makes sense for somebody who acts for a company. */
  const signedIn = (handler) => async (context) => {
    const account = accountOf(context.session);
    if (account) await handler({ ...context, account });
    else context.redirect(context.response, `/login?${new URLSearchParams({ next: context.url.pathname })}`);
  };

  const dataPage = (companyId) =>
    signedIn(async ({ response, account, session, page, redirect }) => {
      const company = (await companies()).find(({ id }) => id === companyId);
      if (!company) throw new PageError("company_unknown", { status: 404, title: "There is no such company here", message: "It may have been removed. See all data for the companies that are left.", retry: "/data" });
      const { state, readings } = await ask(account, companyId);
      if (state === "expired") {
        session.account = undefined;
        redirect(response, `/login?${new URLSearchParams({ next: `/data/${companyId}` })}`);
        return;
      }
      if (state === "unknown") throw new PageError("data_failed", { status: 502, title: "The connector did not answer", message: "Try again in a moment.", retry: `/data/${companyId}` });
      page(response, pages.data({ account, company, readings }));
    });

  const routes = {
    "GET /": ({ response, session, page }) => page(response, pages.home({ account: accountOf(session) })),

    "GET /buy": async ({ response, session, page }) => {
      const example = (await companies().catch(() => [])).find(({ id }) => id === EXAMPLE);
      page(response, pages.buy({ account: accountOf(session), example }));
    },

    "GET /sell": signedIn(({ response, account, page }) => page(response, pages.sell({ account }))),

    "GET /data": signedIn(async ({ response, account, page }) => {
      const sets = await Promise.all((await companies()).map(async (company) => ({ ...company, state: (await ask(account, company.id, 1).catch(() => ({ state: "unknown" }))).state })));
      page(response, pages.dataSets({ account, sets }));
    }),

    "GET /login": async ({ response, url, session, redirect }) => {
      const next = url.searchParams.get("next") ?? "/";
      const { authorization_endpoint: authorizationEndpoint } = await discovery();
      const active = session ?? sessions.create();
      const state = opaque();
      const codeVerifier = opaque();
      // only pages of this site, never an address from a link somebody sent
      remember(active.logins, state, { codeVerifier, next: /^\/(data(\/[a-z0-9-]+)?|sell|buy)$/.test(next) ? next : "/" });
      const parameters = new URLSearchParams({
        client_id: CLIENT_ID,
        response_type: "code",
        redirect_uri: callbackUrl,
        scope: SCOPE,
        state,
        nonce: opaque(),
        code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
        code_challenge_method: "S256",
      });
      redirect(response, `${authorizationEndpoint}?${parameters}`, sessions.headerFor(active));
    },

    "GET /callback": async ({ response, url, session, redirect }) => {
      const state = url.searchParams.get("state");
      const login = session?.logins.get(state);
      session?.logins.delete(state);
      const code = url.searchParams.get("code");
      if (!login || !code) throw new PageError("callback_invalid", { title: "This sign-in is no longer valid", message: "It was cancelled or took too long.", retry: "/login" });
      const { token_endpoint: tokenEndpoint } = await discovery();
      const { access_token: token } = await callJson("token", tokenEndpoint, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: CLIENT_ID, code, redirect_uri: callbackUrl, code_verifier: login.codeVerifier }),
      });
      const { exp, verifiableCredential: credential } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
      const companyId = companyIdOfDid(credential?.issuer, addresses);
      if (!companyId) throw new PageError("company_unknown", { title: "This account belongs to no company of the demo", message: "Sign in with an account you were given for this demo.", retry: "/login" });
      session.account = { token, companyId, companyName: credential.credentialSubject?.companyName ?? companyId, expiresAt: exp * 1000 };
      sessions.renew(session);
      log("signed_in", { company: companyId });
      redirect(response, login.next, sessions.headerFor(session));
    },

    "POST /sign-out": ({ response, session, redirect }) => {
      if (session) sessions.drop(session);
      redirect(response, "/", sessions.headerFor(undefined));
    },
  };

  const server = createSite({
    baseUrl: addresses.portal,
    sessions,
    routes,
    match: ({ pathname }) => {
      const [, companyId] = /^\/data\/([a-z0-9-]+)$/.exec(pathname) ?? [];
      return companyId && dataPage(companyId);
    },
    problemPage: (error, session) => pages.problem(error, accountOf(session)),
    // the picture of the ready-made offer, which the marketplace shows, and one for visitors' own
    files: { ...files, "/wind-farm.svg": readAsset("wind-farm.svg", "image/svg+xml"), "/meters.svg": readAsset("meters.svg", "image/svg+xml") },
  });
  return { server, sessions };
}

if (isMain(import.meta.url)) serve(createPortalServer({ addresses: addressesOf(process.env.DEMO_DOMAIN), services: internal }).server);
