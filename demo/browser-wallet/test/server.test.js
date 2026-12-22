import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

import { createConfig, createWalletServer, issuerFor } from "../server.js";

const WALLET = "https://browser-wallet.example";
const VERIFIER = "https://verifier.example";
const INTERNAL_VERIFIER = "http://verifier:3000";
const PORTAL_CALLBACK = "https://portal.example/auth/callback";
const MARKETPLACE_REQUEST = "https://marketplace.example/auth/vc/request.jwt";
const MARKETPLACE_CALLBACK = "https://marketplace.example/auth/vc/callback";
const BUYER = "employee@consumer.example";
const SELLER = "employee@provider.example";
const PORTAL_LOGIN = { client_id: "data-service", redirect_uri: PORTAL_CALLBACK, response_type: "code", scope: "legal", state: "app-state", nonce: "n" };

const config = createConfig({
  publicBaseUrl: WALLET,
  verifierPublicUrl: VERIFIER,
  verifierInternalUrl: INTERNAL_VERIFIER,
  fetchTimeoutMs: 1000,
  issuers: [
    { id: "buyer", title: "Fancy Marketplace", emailDomains: ["consumer.example"], realmUrl: "https://consumer.example/realms/r", clientId: "browser-wallet", credential: "marketplace-user-sd" },
    { id: "seller", title: "M&P Operations", emailDomains: ["provider.example"], realmUrl: "https://provider.example/realms/r", clientId: "browser-wallet", credential: "user-sd" },
  ],
  numberedIssuers: [
    { id: "visitor-{n}", title: "Visitor company {n}", emailDomain: "visitor-{n}.test", realmUrl: "https://consumer.example/realms/visitor-{n}", clientId: "browser-wallet", credential: "marketplace-user-sd" },
  ],
  relyingParties: [
    { name: "Marketplace", homeUrl: "https://marketplace.example/", clientId: "did:web:mp", requestUri: MARKETPLACE_REQUEST, callbackUrl: MARKETPLACE_CALLBACK },
    { name: "Portal", homeUrl: "https://portal.example/", clientId: "data-service", callbackUrl: PORTAL_CALLBACK },
  ],
});

const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const decode = (value) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
const unsignedJwt = (payload) => `${encode({ alg: "none" })}.${encode(payload)}.sig`;
const json = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const moved = (location) => new Response(null, { status: 302, headers: { Location: location } });

/** Stands in for Keycloak and the verifier, with the answers both gave in the running demo. */
function createBackend() {
  const backend = {
    calls: [],
    vct: "LegalPersonCredential",
    claims: ["firstName", "roles"],
    // whoever Keycloak says signed in
    person: BUYER,
    requestUri: `${VERIFIER}/api/v1/request/login-1`,
    appRedirect: (parameters) => `${parameters.get("redirect_uri") ?? MARKETPLACE_CALLBACK}?state=${parameters.get("state")}&code=app-code`,
  };

  backend.fetch = async (address, options = {}) => {
    const url = new URL(address);
    const form = options.body instanceof URLSearchParams ? options.body : undefined;
    backend.calls.push({ url: url.toString(), form, options });
    const path = url.pathname;

    // the realm of a visitor company nobody created
    if (path.includes("/realms/visitor-404")) return new Response(JSON.stringify({ error: "Realm does not exist" }), { status: 404 });
    if (path.endsWith("/.well-known/openid-configuration")) {
      const realm = url.toString().replace("/.well-known/openid-configuration", "");
      return json({ authorization_endpoint: `${realm}/auth`, token_endpoint: `${realm}/token`, end_session_endpoint: `${realm}/logout` });
    }
    if (path.startsWith("/.well-known/openid-credential-issuer/realms/")) {
      const issuer = `${url.origin}${path.replace("/.well-known/openid-credential-issuer", "")}`;
      return json({
        credential_issuer: issuer,
        nonce_endpoint: `${issuer}/nonce`,
        credential_endpoint: `${issuer}/credential`,
        credential_configurations_supported: { "marketplace-user-sd": { scope: "buyer-scope" }, "user-sd": { scope: "seller-scope" } },
      });
    }
    if (path.endsWith("/token") && backend.withoutCredential && form.get("code") === "keycloak-credential-code") {
      return new Response(JSON.stringify({ error: "invalid_authorization_details" }), { status: 400 });
    }
    if (path.endsWith("/token")) {
      return json({ access_token: "issuer-access-token", id_token: unsignedJwt({ email: backend.person }) });
    }
    if (path.endsWith("/nonce")) return json({ c_nonce: "issuer-nonce" });
    if (path.endsWith("/credential")) {
      backend.holderKey = decode(JSON.parse(options.body).proofs.jwt[0].split(".")[0]).jwk;
      const disclosures = [["s1", "firstName", "Test"], ["s2", "lastName", "Reader"]].map(encode);
      const payload = { vct: backend.vct, exp: 4102444800, cnf: { jwk: backend.holderKey }, email: backend.person, roles: [{ names: ["READER"], target: "did:web:mp" }] };
      return json({ credentials: [{ credential: `${[unsignedJwt(payload), ...disclosures].join("~")}~` }] });
    }
    if (url.origin === INTERNAL_VERIFIER && path === "/api/v1/authorization") {
      backend.login = url.searchParams;
      return moved(`openid4vp://?client_id=x509_san_dns:verifier.example&request_uri=${backend.requestUri}&request_uri_method=get`);
    }
    if (url.origin === INTERNAL_VERIFIER && path === "/api/v1/request/login-1") {
      const credentials = [{ id: "legal", format: "dc+sd-jwt", meta: { vct_values: ["LegalPersonCredential"] }, claims: backend.claims.map((name) => ({ path: [name] })) }];
      return new Response(unsignedJwt({
        client_id: "x509_san_dns:verifier.example", nonce: "verifier-nonce", state: "login-1",
        response_uri: "http://verifier:3000/api/v1/authentication_response", dcql_query: { credentials },
      }));
    }
    if (url.origin === INTERNAL_VERIFIER && path === "/api/v1/authentication_response") {
      backend.presented = form;
      return moved(backend.appRedirect(backend.login));
    }
    return assert.fail(`unexpected call to ${address}`);
  };
  return backend;
}

/** A browser with one cookie, which keeps to the wallet and reports where it would be sent next. */
async function openBrowser(t) {
  const backend = createBackend();
  const logs = [];
  const app = createWalletServer({ config, fetchImpl: backend.fetch, logger: (event, details) => logs.push({ event, ...details }) });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const browser = { backend, logs, cookie: undefined, setCookie: undefined };
  browser.send = async (path, { form, origin = WALLET } = {}) => {
    const response = await fetch(base + path.replace(WALLET, ""), {
      redirect: "manual",
      method: form ? "POST" : "GET",
      headers: { ...(browser.cookie ? { Cookie: browser.cookie } : {}), ...(form && origin ? { Origin: origin } : {}) },
      ...(form ? { body: new URLSearchParams(form) } : {}),
    });
    browser.setCookie = response.headers.get("set-cookie") ?? browser.setCookie;
    browser.cookie = browser.setCookie?.split(";", 1)[0];
    return { status: response.status, location: response.headers.get("location"), headers: response.headers, body: await response.text() };
  };
  browser.startLogin = async (parameters = PORTAL_LOGIN) => {
    const { location } = await browser.send(`/login?${new URLSearchParams(parameters)}`);
    return new URL(location, WALLET).searchParams.get("request");
  };
  // Keycloak sends the browser back twice: once the person is known, and then with the credential
  browser.returnFrom = async (keycloak) => {
    const code = keycloak.searchParams.get("scope") === "openid" ? "keycloak-code" : "keycloak-credential-code";
    const back = await browser.send(`/callback?${new URLSearchParams({ state: keycloak.searchParams.get("state"), code })}`);
    if (!/\/realms\/[^/]+\/auth\?/.test(back.location)) return back;
    browser.credentialVisit = new URL(back.location);
    return browser.returnFrom(browser.credentialVisit);
  };
  browser.signIn = async (request, email = BUYER) => {
    const keycloak = new URL((await browser.send("/sign-in", { form: { request, email } })).location);
    return { keycloak, back: await browser.returnFrom(keycloak) };
  };
  return browser;
}

test("an email and password sign-in ends at the app with a login code", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  const firstCookie = browser.cookie;
  assert.match(browser.setCookie, /^__Host-browser_wallet=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax;/);

  const start = await browser.send(`/share?request=${request}`);
  assert.match(start.body, /Sign in to Portal/);
  assert.match(start.body, /What is your email address\?/);
  assert.doesNotMatch(start.body, /Fancy Marketplace|M&amp;P Operations/, "nobody has to pick a company");
  assert.equal(browser.backend.login, undefined, "the verifier's 30 seconds must not start before the person signed in");

  const { keycloak, back } = await browser.signIn(request);
  assert.equal(keycloak.origin + keycloak.pathname, "https://consumer.example/realms/r/auth");
  assert.equal(keycloak.searchParams.get("scope"), "openid");
  assert.equal(browser.credentialVisit.searchParams.get("scope"), "openid buyer-scope");
  assert.equal(keycloak.searchParams.get("login_hint"), BUYER);
  const tokenCall = browser.backend.calls.find(({ url }) => url.endsWith("/token"));
  assert.equal(sha256(tokenCall.form.get("code_verifier")), keycloak.searchParams.get("code_challenge"));
  assert.notEqual(browser.cookie, firstCookie, "the session id from before the sign-in must not stay valid");

  const share = await browser.send(back.location);
  assert.match(share.body, /Share your credential with Portal\?/);
  assert.match(share.body, /READER at did:web:mp/);
  assert.match(share.body, /employee@consumer\.example/);
  assert.doesNotMatch(share.body, /Reader/, "the last name was not asked for");

  const done = await browser.send("/share", { form: { request } });
  assert.equal(done.status, 303);
  assert.equal(done.location, `${PORTAL_CALLBACK}?state=app-state&code=app-code`);
  assert.equal((await browser.send("/share", { form: { request } })).status, 400, "a login is used once");
});

test("the presentation proves the holder key and holds only the claims asked for", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  await browser.send("/share", { form: { request } });

  const { presented, holderKey } = browser.backend;
  assert.equal(presented.get("state"), "login-1");
  const [presentation] = JSON.parse(presented.get("vp_token")).legal;
  const parts = presentation.split("~");
  const keyBinding = parts.at(-1);
  assert.deepEqual(parts.slice(1, -1).map((disclosure) => decode(disclosure)[1]), ["firstName"]);

  const [header, payload, signature] = keyBinding.split(".");
  assert.deepEqual(decode(header), { typ: "kb+jwt", alg: "ES256" });
  assert.equal(decode(payload).aud, "x509_san_dns:verifier.example");
  assert.equal(decode(payload).nonce, "verifier-nonce");
  assert.equal(decode(payload).sd_hash, sha256(presentation.slice(0, -keyBinding.length)));
  const key = { key: createPublicKey({ key: holderKey, format: "jwk" }), dsaEncoding: "ieee-p1363" };
  assert.ok(verify("sha256", Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url")));
});

test("the Marketplace's signed login request is passed on, and the seller signs in at the provider", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin({ client_id: "did:web:mp", request_uri: MARKETPLACE_REQUEST, response_type: "code", state: "s", request_mode: "byReference" });
  browser.backend.person = SELLER;
  const { keycloak } = await browser.signIn(request, SELLER);
  assert.equal(keycloak.origin, "https://provider.example");
  assert.equal(browser.credentialVisit.searchParams.get("scope"), "openid seller-scope");
  await browser.send(`/share?request=${request}`);
  const done = await browser.send("/share", { form: { request } });
  assert.equal(done.location, `${MARKETPLACE_CALLBACK}?state=s&code=app-code`);
  assert.equal(browser.backend.login.get("request_uri"), MARKETPLACE_REQUEST);
  assert.equal(browser.backend.login.has("request_mode"), false);
});

test("a login that would send its code to an unknown address is refused", async (t) => {
  const browser = await openBrowser(t);
  for (const changed of [
    { redirect_uri: "https://evil.example/auth/callback" },
    { redirect_uri: `${PORTAL_CALLBACK}/../elsewhere` },
    { request_uri: "https://evil.example/request.jwt" },
    { client_id: "did:web:mp" },
  ]) {
    const response = await browser.send(`/login?${new URLSearchParams({ ...PORTAL_LOGIN, ...changed })}`);
    assert.equal(response.status, 400, JSON.stringify(changed));
    assert.equal(response.location, null);
  }
  assert.equal(browser.backend.calls.length, 0);
});

test("a code the verifier sends elsewhere never reaches the browser", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  browser.backend.appRedirect = () => "https://evil.example/?code=app-code";
  const response = await browser.send("/share", { form: { request } });
  assert.equal(response.status, 400);
  assert.equal(response.location, null);
  assert.doesNotMatch(response.body, /app-code/);
});

test("a presentation request on another host is not fetched", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  browser.backend.requestUri = "https://evil.example/api/v1/request/login-1";
  assert.equal((await browser.send(`/share?request=${request}`)).status, 400);
  assert.ok(browser.backend.calls.every(({ url }) => !url.includes("evil.example/api")));
});

test("sharing needs a click on the wallet's own page", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  for (const origin of ["https://evil.example", "null", undefined]) {
    assert.equal((await browser.send("/share", { form: { request }, origin: origin ?? "" })).status, 400);
  }
  assert.equal(browser.backend.presented, undefined);
});

test("claims that were not on the page are not shared", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  browser.backend.claims = ["firstName", "lastName", "roles"];
  const response = await browser.send("/share", { form: { request } });
  assert.equal(response.location, `/share?request=${request}`);
  assert.equal(browser.backend.presented, undefined);
  assert.match((await browser.send(response.location)).body, /Last name/);
});

test("another account ends the Keycloak session and keeps the login open", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  const signOut = new URL((await browser.send("/switch", { form: { request } })).location);
  assert.equal(signOut.origin + signOut.pathname, "https://consumer.example/realms/r/logout");
  assert.equal(decode(signOut.searchParams.get("id_token_hint").split(".")[1]).email, BUYER);
  assert.equal(signOut.searchParams.get("post_logout_redirect_uri"), `${WALLET}/signed-out`);
  const back = await browser.send(`/signed-out?state=${signOut.searchParams.get("state")}`);
  assert.match((await browser.send(back.location)).body, /What is your email address\?/);
});

test("the email address alone decides whose login page opens", () => {
  const company = (email) => issuerFor(config, email)?.id;
  assert.equal(company("somebody.new@consumer.example"), "buyer");
  assert.equal(company(SELLER), "seller");
  for (const email of ["", "employee", "@consumer.example", "a@b@consumer.example", "a@sub.consumer.example", "a@consumer.example.evil", "a b@consumer.example"]) {
    assert.equal(company(email), undefined, email);
  }
  const [buyer, seller] = config.issuers;
  assert.throws(() => createConfig({ ...config, issuers: [buyer, { ...seller, emailDomains: buyer.emailDomains }] }), /consumer\.example/);
});

test("the number in a visitor company's address picks its realm", async (t) => {
  assert.deepEqual(issuerFor(config, "tester@visitor-12.test"), {
    id: "visitor-12", title: "Visitor company 12", emailDomain: "visitor-12.test",
    realmUrl: "https://consumer.example/realms/visitor-12", clientId: "browser-wallet", credential: "marketplace-user-sd",
  });
  for (const domain of ["visitor-.test", "visitor-0.test", "visitor-01.test", "visitor-12345.test", "visitor-1/../r.test", "visitor-1.test.evil", "a.visitor-1.test", "visitor-{n}.test", "visitor-1%2f.test"]) {
    assert.equal(issuerFor(config, `tester@${domain}`), undefined, domain);
  }
  const [series] = config.numberedIssuers;
  assert.throws(() => createConfig({ ...config, numberedIssuers: [{ ...series, realmUrl: "https://consumer.example/realms/r" }] }), /visitor-\{n\}/);

  const browser = await openBrowser(t);
  browser.backend.person = "tester@visitor-12.test";
  const { keycloak, back } = await browser.signIn(await browser.startLogin(), "tester@visitor-12.test");
  assert.equal(keycloak.origin + keycloak.pathname, "https://consumer.example/realms/visitor-12/auth");
  assert.match((await browser.send(back.location)).body, /Signed in with Visitor company 12/);
});

test("the address of a visitor company that does not exist can be corrected", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  const refused = await browser.send("/sign-in", { form: { request, email: "tester@visitor-404.test" } });
  assert.equal(refused.status, 400);
  assert.match(refused.body, /No company in this demo uses that address/);
  assert.equal((await browser.signIn(request)).back.location, `/share?request=${request}`);
});

test("an address of no known company can be corrected", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  const refused = await browser.send("/sign-in", { form: { request, email: `"><b>@nowhere.example` } });
  assert.equal(refused.status, 400);
  assert.match(refused.body, /No company in this demo uses that address/);
  assert.match(refused.body, /value="&quot;&gt;&lt;b&gt;@nowhere\.example"/);
  assert.equal(browser.backend.calls.length, 0);
  const { keycloak, back } = await browser.signIn(request, ` ${BUYER.toUpperCase()} `);
  assert.equal(keycloak.searchParams.get("login_hint"), BUYER);
  assert.equal(back.location, `/share?request=${request}`);
});

test("somebody still signed in at Keycloak is not used for another address", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  const colleague = "colleague@consumer.example";

  const { back } = await browser.signIn(request, colleague);
  const signOut = new URL(back.location);
  assert.equal(signOut.pathname, "/realms/r/logout");
  assert.equal(browser.backend.holderKey, undefined, "no credential was fetched for the wrong person");

  const again = new URL((await browser.send(`/signed-out?state=${signOut.searchParams.get("state")}`)).location);
  assert.equal(again.pathname, "/realms/r/auth");
  assert.equal(again.searchParams.get("login_hint"), colleague);
  browser.backend.person = colleague;
  const { location } = await browser.returnFrom(again);
  assert.equal(location, `/share?request=${request}`);
  assert.match((await browser.send(location)).body, /colleague@consumer\.example/);
});

test("somebody who changes the address on Keycloak's page is taken at their word", async (t) => {
  const browser = await openBrowser(t);
  browser.backend.person = "colleague@consumer.example";
  const request = await browser.startLogin();
  const signOut = new URL((await browser.signIn(request)).back.location);
  const again = new URL((await browser.send(`/signed-out?state=${signOut.searchParams.get("state")}`)).location);
  const { location } = await browser.returnFrom(again);
  assert.equal(location, `/share?request=${request}`, "the second, fresh login is not questioned");
  assert.match((await browser.send(location)).body, /colleague@consumer\.example/);
});

test("an account without the credential asked for is told so", async (t) => {
  const browser = await openBrowser(t);
  browser.backend.vct = "UserCredential";
  const request = await browser.startLogin();
  const { back } = await browser.signIn(request);
  const response = await browser.send(back.location);
  assert.equal(response.status, 400);
  assert.match(response.body, /asks for a credential this account does not have/);
});

test("a new account that was not given the credential is told what is missing", async (t) => {
  const browser = await openBrowser(t);
  browser.backend.withoutCredential = true;
  const { back } = await browser.signIn(await browser.startLogin());
  assert.equal(back.status, 400);
  assert.match(back.body, /this account has no credential for this demo yet/);
  assert.equal(browser.logs.at(-1).reason, "credential_not_assigned");

  // Keycloak still has that person signed in; the next one to type an address is not held up by it
  const next = await browser.signIn(await browser.startLogin(), "colleague@consumer.example");
  assert.match(next.back.location, /\/realms\/r\/logout\?/);
});

test("nothing secret is logged", async (t) => {
  const browser = await openBrowser(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  await browser.send("/share", { form: { request } });
  const logged = JSON.stringify(browser.logs);
  assert.doesNotMatch(logged, /issuer-access-token|eyJ|keycloak-code|app-code|employee@|app-state/);
  assert.deepEqual(browser.logs.map(({ event }) => event), ["login_requested", "credential_received", "credential_presented"]);
});

test("pages allow their forms to end only at the configured services", async (t) => {
  const browser = await openBrowser(t);
  const { status, headers } = await browser.send("/");
  assert.equal(status, 200);
  const policy = headers.get("content-security-policy");
  assert.match(policy, /form-action 'self' https:\/\/consumer\.example https:\/\/provider\.example https:\/\/marketplace\.example https:\/\/portal\.example;/);
  // with "no-referrer" a browser sends "Origin: null", and every form on the page would be refused
  assert.equal(headers.get("referrer-policy"), "same-origin");
  assert.equal((await browser.send("/nowhere")).status, 404);
});
