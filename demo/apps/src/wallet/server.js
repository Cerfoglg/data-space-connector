// A wallet in the browser, so that nobody needs a wallet app to try the demo. Apps send people here to
// sign in. The wallet fetches their credential from their company and shows it to the app's verifier.
import { addressesOf, internal } from "../shared/addresses.js";
import { companyIdOfEmail } from "../shared/companies.js";
import { files } from "../shared/look.js";
import { createSite, isMain, log, opaque, PageError, remember, serve, Sessions } from "../shared/web.js";
import { createPages } from "./pages.js";
import { createWallet, selectForQuery } from "./protocols.js";

// what an app may send along with its login; anything else in the address is dropped
const LOGIN_PARAMETERS = ["client_id", "redirect_uri", "response_type", "scope", "state", "nonce", "code_challenge", "code_challenge_method"];

/** The apps people can sign in to, each with the verifier that checks their credentials. */
export function appsOf(addresses) {
  return [
    {
      name: "the marketplace",
      reason: "The marketplace checks who you are and which company you act for.",
      clientId: "marketplace",
      homeUrl: addresses.marketplace,
      callbackUrl: `${addresses.marketplace}/auth/oidc-discover/callback`,
      verifier: { publicUrl: addresses.marketplaceVerifier, internalUrl: internal.marketplaceVerifier },
    },
    {
      name: "the data space guide",
      reason: "The provider's connector checks which company you act for and what you may read.",
      clientId: "data-service",
      homeUrl: addresses.portal,
      callbackUrl: `${addresses.portal}/callback`,
      verifier: { publicUrl: addresses.providerVerifier, internalUrl: internal.providerVerifier },
    },
  ];
}

export function createWalletServer({ addresses, fetchImpl = globalThis.fetch, now = Date.now }) {
  const apps = appsOf(addresses);
  const pages = createPages({ apps });
  const wallet = createWallet({ callbackUrl: `${addresses.wallet}/callback`, fetchImpl, now });
  const sessions = new Sessions({
    cookie: "__Host-wallet",
    ttlMs: 30 * 60 * 1000,
    now,
    create: () => ({ requests: new Map(), signIns: new Map(), account: undefined }),
  });
  const sharePath = (requestId) => `/share?${new URLSearchParams({ request: requestId })}`;

  const accountOf = (session) => (session?.account?.expiresAt > now() ? session.account : undefined);

  function requestOf(session, requestId) {
    const pending = session?.requests.get(requestId);
    if (!pending) throw new PageError("request_unknown", { title: "This sign-in is no longer open", message: "Start it again from the page you want to use." });
    return pending;
  }

  function issuerOf(email) {
    const companyId = companyIdOfEmail(email);
    return companyId && { companyId, realmUrl: `${addresses.companies}/realms/${companyId}`, clientId: "demo-wallet", credential: "legal-person-credential" };
  }

  async function openSelection(requestId, { app, parameters }, account) {
    const login = await wallet.openLogin(app, parameters);
    const selection = selectForQuery(account.credential, login.query);
    if (!selection) throw new PageError("credential_not_accepted", { title: "This credential does not fit", message: `Sign-in to ${app.name} needs something this account does not have.`, retry: sharePath(requestId) });
    return { login, selection };
  }

  const routes = {
    "GET /": ({ response, session, page }) => page(response, pages.home({ account: accountOf(session) })),

    // An app's login starts here. The code that comes out of it signs its holder in, so only a login
    // that ends at the known page of a known app is accepted.
    "GET /login": ({ response, url, session, redirect }) => {
      const parameters = Object.fromEntries(LOGIN_PARAMETERS.filter((name) => url.searchParams.has(name)).map((name) => [name, url.searchParams.get(name)]));
      const app = apps.find(({ clientId, callbackUrl }) => parameters.client_id === clientId && parameters.redirect_uri === callbackUrl);
      if (!app) throw new PageError("app_unknown", { title: "This wallet does not know that app", message: "Start from one of these instead." });
      const active = session ?? sessions.create();
      const requestId = opaque();
      remember(active.requests, requestId, { app, parameters });
      redirect(response, sharePath(requestId), sessions.headerFor(active));
    },

    "GET /share": async ({ response, url, session, page }) => {
      const requestId = url.searchParams.get("request");
      const pending = requestOf(session, requestId);
      const account = accountOf(session);
      if (!account) {
        page(response, pages.askEmail({ app: pending.app, requestId }));
        return;
      }
      const { selection } = await openSelection(requestId, pending, account);
      pending.shown = JSON.stringify([selection.shared, selection.kept]);
      page(response, pages.confirm({ app: pending.app, account, selection, requestId }));
    },

    "POST /sign-in": async ({ response, form, session, page, redirect }) => {
      const requestId = form.get("request");
      const { app } = requestOf(session, requestId);
      const email = (form.get("email") ?? "").trim().toLowerCase();
      const issuer = issuerOf(email);
      const askAgain = () => page(response, pages.askEmail({ app, requestId, rejected: email }), { status: 400 });
      if (!issuer) {
        askAgain();
        return;
      }
      try {
        const signIn = await wallet.startSignIn(issuer, email);
        remember(session.signIns, signIn.state, { requestId, issuer, codeVerifier: signIn.codeVerifier });
        redirect(response, signIn.url);
      } catch (error) {
        // no company of that name, or no longer
        if (!/_metadata_http_404$/.test(error.reason)) throw error;
        askAgain();
      }
    },

    // Keycloak returns here after the password
    "GET /callback": async ({ response, url, session, redirect }) => {
      const state = url.searchParams.get("state");
      const signIn = session?.signIns.get(state);
      session?.signIns.delete(state);
      if (!signIn) throw new PageError("callback_unknown", { title: "This sign-in took too long", message: "Start it again from the page you want to use." });
      const { requestId, issuer, codeVerifier } = signIn;
      const code = url.searchParams.get("code");
      if (!code) throw new PageError("callback_refused", { title: "The company did not sign you in", message: "The sign-in was cancelled, or this account has no credential.", retry: sharePath(requestId), cause: new Error(url.searchParams.get("error") ?? "no code") });
      const received = await wallet.receiveCredential(issuer, code, codeVerifier);
      session.account = { ...received, companyName: received.claims.companyName ?? issuer.companyId };
      sessions.renew(session);
      log("credential_received", { company: issuer.companyId });
      redirect(response, sharePath(requestId), sessions.headerFor(session));
    },

    "POST /share": async ({ response, form, session, redirect }) => {
      const requestId = form.get("request");
      const pending = requestOf(session, requestId);
      const account = accountOf(session);
      if (!account) {
        redirect(response, sharePath(requestId));
        return;
      }
      const { login, selection } = await openSelection(requestId, pending, account);
      // the verifier now asks for something else than the page listed: ask the person again
      if (pending.shown !== JSON.stringify([selection.shared, selection.kept])) {
        redirect(response, sharePath(requestId));
        return;
      }
      const target = await wallet.present(pending.app, login, selection, account.key);
      session.requests.delete(requestId);
      log("credential_shown", { app: pending.app.clientId });
      redirect(response, target);
    },

    "POST /forget": ({ response, form, session, redirect }) => {
      if (session) session.account = undefined;
      const requestId = form.get("request");
      redirect(response, session?.requests.has(requestId) ? sharePath(requestId) : "/");
    },
  };

  // An app finds this wallet the way it would find any login: through a discovery document. It is the
  // verifier's own, except that people are sent to the wallet first.
  const discovery = (app) => async ({ response, json }) => {
    const answer = await fetchImpl(`${app.verifier.internalUrl}/services/${app.clientId}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
    if (!answer.ok) throw new PageError(`discovery_http_${answer.status}`, { status: 502, message: "The verifier is not ready yet." });
    json(response, { ...(await answer.json()), authorization_endpoint: `${addresses.wallet}/login` });
  };

  const server = createSite({
    baseUrl: addresses.wallet,
    sessions,
    routes,
    match: ({ pathname }) => {
      const app = apps.find(({ clientId }) => pathname === `/${clientId}/.well-known/openid-configuration`);
      return app && discovery(app);
    },
    problemPage: (error) => pages.problem(error),
    // the forms here end at the company's sign-in or at an app
    formTargets: [addresses.companies, ...apps.map(({ callbackUrl }) => callbackUrl)],
    files,
  });
  return { server, sessions };
}

if (isMain(import.meta.url)) serve(createWalletServer({ addresses: addressesOf(process.env.DEMO_DOMAIN) }).server);
