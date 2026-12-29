import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import test from "node:test";

import { internal } from "../src/shared/addresses.js";
import { createWalletServer } from "../src/wallet/server.js";
import { addresses, captureLog, decode, encode, json, moved, openBrowser, unsignedJwt } from "./support.js";

const EMAIL = "ada-lovelace@acme.test";
const CALLBACK = `${addresses.marketplace}/auth/oidc-discover/callback`;
const LOGIN = { client_id: "marketplace", redirect_uri: CALLBACK, response_type: "code", scope: "openid learcredential", state: "app-state", nonce: "app-nonce" };
const SECRETS = ["keycloak-code", "issuer-access-token", "issuer-refresh-token", "issuer-nonce", "app-code"];

const sha256 = (value) => createHash("sha256").update(value).digest("base64url");

/** Stands in for the company's Keycloak and the app's verifier. */
function createBackend() {
  const backend = {
    calls: [],
    asked: ["firstName", "roles"],
    vct: "LegalPersonCredential",
    requestUri: `${addresses.marketplaceVerifier}/api/v1/request/login-1`,
    responseUri: `${internal.marketplaceVerifier}/api/v1/authentication_response`,
    sendTo: CALLBACK,
  };
  backend.fetch = async (address, options = {}) => {
    const url = new URL(address);
    const form = options.body instanceof URLSearchParams ? options.body : undefined;
    backend.calls.push({ url: String(url), form, options });
    const realm = /\/realms\/([^/]+)/.exec(url.pathname)?.[1];

    if (url.origin === addresses.companies) {
      if (realm !== "acme") return json({ error: "Realm does not exist" }, 404);
      const base = `${addresses.companies}/realms/acme`;
      if (url.pathname.startsWith("/.well-known/openid-credential-issuer/")) {
        return json({ credential_issuer: base, nonce_endpoint: `${base}/nonce`, credential_endpoint: `${base}/credential`, credential_configurations_supported: { "legal-person-credential": { scope: "credential-scope" } } });
      }
      const step = url.pathname.replace("/realms/acme", "");
      if (step === "/.well-known/openid-configuration") return json({ authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token`, end_session_endpoint: `${base}/logout` });
      if (step === "/token") return json({ access_token: "issuer-access-token", refresh_token: "issuer-refresh-token", authorization_details: [{ credential_identifiers: ["credential-1"] }] });
      if (step === "/nonce") return json({ c_nonce: "issuer-nonce" });
      if (step === "/logout") return new Response(null, { status: 204 });
      if (step === "/credential") {
        backend.holderKey = decode(JSON.parse(options.body).proofs.jwt[0].split(".")[0]).jwk;
        const disclosures = [["salt", "firstName", "Ada"], ["salt", "familyName", "Lovelace"], ["salt", "jti", "urn:uuid:1"]].map(encode);
        const payload = { iss: "did:web:companies.demo.test:acme", vct: backend.vct, exp: 4102444800, companyName: "Acme <Energy>", roles: [{ names: ["READER"], target: addresses.providerDid }] };
        return json({ credentials: [{ credential: `${[unsignedJwt(payload), ...disclosures].join("~")}~` }] });
      }
    }
    if (url.origin === internal.marketplaceVerifier) {
      if (url.pathname === "/services/marketplace/.well-known/openid-configuration") return json({ issuer: addresses.marketplaceVerifier, authorization_endpoint: `${addresses.marketplaceVerifier}/authorize`, token_endpoint: `${addresses.marketplaceVerifier}/services/marketplace/token` });
      if (url.pathname === "/api/v1/authorization") {
        backend.login = url.searchParams;
        return moved(`openid4vp://?client_id=verifier&request_uri=${encodeURIComponent(backend.requestUri)}`);
      }
      if (url.pathname === "/api/v1/request/login-1") {
        const credentials = [{ id: "query", format: "dc+sd-jwt", meta: { vct_values: ["LegalPersonCredential"] }, claims: backend.asked.map((name) => ({ path: [name] })) }];
        return new Response(unsignedJwt({ client_id: "verifier", nonce: "verifier-nonce", state: "login-1", response_uri: backend.responseUri, dcql_query: { credentials } }));
      }
      if (url.pathname === "/api/v1/authentication_response") {
        backend.presented = form;
        return moved(`${backend.sendTo}?state=${backend.login.get("state")}&code=app-code`);
      }
    }
    return assert.fail(`unexpected call to ${address}`);
  };
  return backend;
}

async function openWallet(t) {
  const backend = createBackend();
  const log = captureLog(t);
  const browser = await openBrowser(t, createWalletServer({ addresses, fetchImpl: backend.fetch }).server, addresses.wallet);
  return Object.assign(browser, {
    backend,
    log,
    startLogin: async (parameters = LOGIN) => new URL((await browser.send(`/login?${new URLSearchParams(parameters)}`)).location, addresses.wallet).searchParams.get("request"),
    signIn: async (request, email = EMAIL) => {
      const keycloak = new URL((await browser.send("/sign-in", { form: { request, email } })).location);
      return { keycloak, back: await browser.send(`/callback?${new URLSearchParams({ state: keycloak.searchParams.get("state"), code: "keycloak-code" })}`) };
    },
  });
}

test("a sign-in ends at the app with a login code", async (t) => {
  const browser = await openWallet(t);
  const request = await browser.startLogin();
  const before = browser.cookie;
  assert.match(browser.setCookie, /^__Host-wallet=[\w-]{43}; Max-Age=1800; Path=\/; HttpOnly; Secure; SameSite=Lax$/);

  const start = await browser.send(`/share?request=${request}`);
  assert.match(start.body, /Sign in to the marketplace/);
  assert.equal(browser.backend.login, undefined, "the verifier's 30 seconds must not start before the person signed in");

  const { keycloak, back } = await browser.signIn(request, ` ${EMAIL.toUpperCase()} `);
  assert.equal(keycloak.origin + keycloak.pathname, `${addresses.companies}/realms/acme/auth`);
  assert.equal(keycloak.searchParams.get("scope"), "openid credential-scope");
  assert.equal(keycloak.searchParams.get("login_hint"), EMAIL);
  const token = browser.backend.calls.find(({ url }) => url.endsWith("/token"));
  assert.equal(sha256(token.form.get("code_verifier")), keycloak.searchParams.get("code_challenge"));
  assert.notEqual(browser.cookie, before, "the session id from before the sign-in must not stay valid");

  const share = await browser.send(back.location);
  assert.match(share.body, /Show this to the marketplace\?/);
  assert.match(share.body, /Acme &lt;Energy&gt;/, "names are escaped");
  assert.match(share.body, /Not shown<\/dt><dd class="kept">Family name<\/dd>/, "without technical details such as the credential's number");
  assert.doesNotMatch(share.body, /<dd>Lovelace/);

  const done = await browser.send("/share", { form: { request } });
  assert.equal(done.location, `${CALLBACK}?state=app-state&code=app-code`);
  assert.equal(browser.backend.login.get("nonce"), "app-nonce", "the app's own parameters reach the verifier");
  assert.equal((await browser.send("/share", { form: { request } })).status, 400, "a login is used once");
});

test("the presentation is signed by the holder and leaves out what nobody asked for", async (t) => {
  const browser = await openWallet(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  await browser.send("/share", { form: { request } });

  const { presented, holderKey } = browser.backend;
  assert.equal(presented.get("state"), "login-1");
  const [presentation] = JSON.parse(presented.get("vp_token")).query;
  const parts = presentation.split("~");
  assert.deepEqual(parts.slice(1, -1).map((part) => decode(part)[1]), ["firstName"]);

  const [header, payload, signature] = parts.at(-1).split(".");
  assert.equal(verify("sha256", Buffer.from(`${header}.${payload}`), { key: createPublicKey({ key: holderKey, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")), true);
  const binding = decode(payload);
  assert.deepEqual([binding.aud, binding.nonce], ["verifier", "verifier-nonce"]);
  assert.equal(binding.sd_hash, sha256(`${parts.slice(0, -1).join("~")}~`));
});

test("the sign-in at the company ends with the credential, so the next person needs a password", async (t) => {
  const browser = await openWallet(t);
  await browser.signIn(await browser.startLogin());
  const logout = browser.backend.calls.find(({ url }) => url.endsWith("/logout"));
  assert.deepEqual(Object.fromEntries(logout.form), { client_id: "demo-wallet", refresh_token: "issuer-refresh-token" });
});

test("a second app needs no second password, until somebody signs out", async (t) => {
  const browser = await openWallet(t);
  await browser.signIn(await browser.startLogin());
  const second = await browser.startLogin();
  assert.match((await browser.send(`/share?request=${second}`)).body, /Show this to the marketplace\?/);
  assert.match((await browser.send("/")).body, /Your credential/);

  assert.equal((await browser.send("/forget", { form: { request: second } })).location, `/share?request=${second}`);
  assert.match((await browser.send(`/share?request=${second}`)).body, /Email address/);
  assert.match((await browser.send("/")).body, /This wallet is empty/);
});

test("only known apps can start a login, and only for their own page", async (t) => {
  const browser = await openWallet(t);
  for (const change of [{ redirect_uri: "https://evil.example/callback" }, { client_id: "other" }, { redirect_uri: `${CALLBACK}/../other` }, { redirect_uri: `${addresses.portal}/callback` }]) {
    const { status, location } = await browser.send(`/login?${new URLSearchParams({ ...LOGIN, ...change })}`);
    assert.deepEqual([status, location], [400, null], JSON.stringify(change));
  }
});

test("an address of no company is asked for again", async (t) => {
  const browser = await openWallet(t);
  const request = await browser.startLogin();
  for (const email of ["", "ada@acme.example", "ada@unknown.test", `"><script>`]) {
    const { status, body } = await browser.send("/sign-in", { form: { request, email } });
    assert.equal(status, 400, email);
    assert.match(body, /No company in this demo uses this address/);
    assert.doesNotMatch(body, /"><script>/);
  }
});

test("forms from other sites and other people's logins are refused", async (t) => {
  const browser = await openWallet(t);
  const request = await browser.startLogin();
  for (const origin of [undefined, "https://evil.example", "null"]) {
    // null leaves the header out, undefined would mean the default
    const { status } = await browser.send("/sign-in", { form: { request, email: EMAIL }, origin: origin ?? null });
    assert.equal(status, 403, String(origin));
  }
  assert.equal((await browser.send("/callback?state=somebody-elses&code=keycloak-code")).status, 400);
  browser.cookie = undefined;
  assert.equal((await browser.send(`/share?request=${request}`)).status, 400);
});

test("nothing is shown that the page did not list", async (t) => {
  const browser = await openWallet(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  browser.backend.asked = ["firstName", "familyName", "roles"];
  assert.equal((await browser.send("/share", { form: { request } })).location, `/share?request=${request}`);
  assert.equal(browser.backend.presented, undefined);
  assert.match((await browser.send(`/share?request=${request}`)).body, /<dd>Lovelace/);
});

test("a verifier cannot point the wallet to another server", async (t) => {
  for (const change of [{ requestUri: "http://169.254.169.254/latest" }, { responseUri: "https://evil.example/collect" }]) {
    const browser = await openWallet(t);
    Object.assign(browser.backend, change);
    const request = await browser.startLogin();
    await browser.signIn(request);
    assert.equal((await browser.send(`/share?request=${request}`)).status, 502, JSON.stringify(change));
  }
  const browser = await openWallet(t);
  browser.backend.sendTo = "https://evil.example/callback";
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  const { status, location } = await browser.send("/share", { form: { request } });
  assert.deepEqual([status, location], [502, null]);
});

test("a credential of another type is not offered", async (t) => {
  const browser = await openWallet(t);
  browser.backend.vct = "SomethingElse";
  const request = await browser.startLogin();
  await browser.signIn(request);
  const { status, body } = await browser.send(`/share?request=${request}`);
  assert.equal(status, 400);
  assert.match(body, /This credential does not fit/);
});

test("apps find the wallet through the verifier's own discovery document", async (t) => {
  const browser = await openWallet(t);
  const document = JSON.parse((await browser.send("/marketplace/.well-known/openid-configuration")).body);
  assert.deepEqual(document, { issuer: addresses.marketplaceVerifier, authorization_endpoint: `${addresses.wallet}/login`, token_endpoint: `${addresses.marketplaceVerifier}/services/marketplace/token` });
  assert.equal((await browser.send("/other/.well-known/openid-configuration")).status, 404);
});

test("the log holds nothing that signs anybody in", async (t) => {
  const browser = await openWallet(t);
  const request = await browser.startLogin();
  await browser.signIn(request);
  await browser.send(`/share?request=${request}`);
  await browser.send("/share", { form: { request } });
  await browser.send("/callback?state=x&code=keycloak-code");
  const log = browser.log.join("\n");
  assert.match(log, /credential_shown/);
  for (const secret of [...SECRETS, EMAIL, "Lovelace", browser.cookie.split("=")[1]]) assert.equal(log.includes(secret), false, secret);
});
