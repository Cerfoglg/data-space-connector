import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createPortalServer } from "../src/portal/server.js";
import { addresses, captureLog, json, openBrowser, unsignedJwt } from "./support.js";

const services = { tmForum: "http://tm-forum.test" };
const organization = (id, tradingName, more = {}) => ({ tradingName, externalReference: [{ externalReferenceType: "idm_id", name: addresses.companyDid(id) }], ...more });

/** Stands in for the marketplace's list, the verifier and the seller's connector. */
function createBackend() {
  const backend = {
    organizations: [organization("sample-wind-farm", "Sample Wind Farm"), organization("acme", "Acme <Energy>"), organization("gone", "Gone", { status: "closed" }), { tradingName: "Somebody else" }],
    issuer: addresses.companyDid("acme"),
    open: ["AcmeReadings"],
    dataStatus: undefined,
    expiresIn: 1800,
    asked: [],
  };
  backend.token = () => unsignedJwt({ exp: Math.floor(Date.now() / 1000) + backend.expiresIn, verifiableCredential: { issuer: backend.issuer, credentialSubject: { companyName: "Acme <Energy>" } } });
  backend.fetch = async (address, options = {}) => {
    const url = new URL(address);
    if (url.origin === addresses.wallet) return json({ authorization_endpoint: `${addresses.wallet}/login`, token_endpoint: `${addresses.providerVerifier}/services/data-service/token` });
    if (url.origin === services.tmForum) return json(backend.organizations);
    if (url.origin === addresses.providerVerifier) {
      backend.tokenRequest = options.body;
      return json({ access_token: backend.token() });
    }
    if (url.origin === addresses.data) {
      const type = url.searchParams.get("type");
      backend.asked.push({ type, authorization: options.headers.Authorization });
      if (backend.dataStatus) return json({}, backend.dataStatus);
      return backend.open.includes(type)
        ? json([{ id: "1", site: { value: "North <1>" }, energy: { value: 1234.56, observedAt: "2026-01-02T03:00:00Z" }, temperature: { value: 7 } }])
        : json({}, 403);
    }
    return assert.fail(`unexpected call to ${address}`);
  };
  return backend;
}

async function openPortal(t) {
  const backend = createBackend();
  const log = captureLog(t);
  const browser = await openBrowser(t, createPortalServer({ addresses, services, fetchImpl: backend.fetch }).server, addresses.portal);
  return Object.assign(browser, {
    backend,
    log,
    signIn: async (next = "/") => {
      const login = new URL((await browser.send(`/login?${new URLSearchParams({ next })}`)).location);
      return { login, back: await browser.send(`/callback?${new URLSearchParams({ state: login.searchParams.get("state"), code: "login-code" })}`) };
    },
  });
}

test("signing in goes through the wallet and back to the page people came from", async (t) => {
  const browser = await openPortal(t);
  assert.equal((await browser.send("/data/acme")).location, "/login?next=%2Fdata%2Facme");
  const { login, back } = await browser.signIn("/data/acme");
  assert.equal(login.origin + login.pathname, `${addresses.wallet}/login`);
  assert.equal(login.searchParams.get("redirect_uri"), `${addresses.portal}/callback`);
  assert.equal(createHash("sha256").update(browser.backend.tokenRequest.get("code_verifier")).digest("base64url"), login.searchParams.get("code_challenge"));
  assert.equal(back.location, "/data/acme");
  assert.match((await browser.send("/")).body, /<span>Acme &lt;Energy&gt;<\/span>/);
});

test("a link cannot send people anywhere else after the sign-in", async (t) => {
  const browser = await openPortal(t);
  for (const next of ["https://evil.example/", "//evil.example", "/data/../login", "/sign-out", "/data/acme?x=//evil"]) assert.equal((await browser.signIn(next)).back.location, "/", next);
});

test("data without a contract stays closed, and an order opens it", async (t) => {
  const browser = await openPortal(t);
  await browser.signIn();
  const closed = await browser.send("/data/sample-wind-farm");
  assert.match(closed.body, /Sample Wind Farm does not let you in yet/);
  assert.match(closed.body, /403, forbidden/);

  browser.backend.open.push("SampleWindFarmReadings");
  const open = await browser.send("/data/sample-wind-farm");
  assert.match(open.body, /The data of Sample Wind Farm/);
  assert.match(open.body, /North &lt;1&gt;/);
  assert.match(open.body, /1,234\.6 kWh/);
  assert.match(open.body, /2 Jan 2026, 03:00/);
});

test("the list asks for the data of every company that takes part", async (t) => {
  const browser = await openPortal(t);
  await browser.signIn();
  const { body } = await browser.send("/data");
  assert.match(body, /Acme &lt;Energy&gt;<\/a><\/th>\s*<td>Meter readings<\/td>\s*<td class="yes">Your own data/);
  assert.match(body, /Sample Wind Farm<\/a><\/th>\s*<td>Meter readings<\/td>\s*<td class="no">Needs a contract/);
  assert.doesNotMatch(body, /Gone|Somebody else/);
  assert.deepEqual(browser.backend.asked.map(({ type }) => type), ["AcmeReadings", "SampleWindFarmReadings"]);
});

test("sellers get the texts for their own company", async (t) => {
  const browser = await openPortal(t);
  assert.equal((await browser.send("/sell")).location, "/login?next=%2Fsell");
  await browser.signIn();
  const { body } = await browser.send("/sell");
  assert.match(body, /AcmeReadings/);
  assert.match(body, /&quot;credentialsType&quot;: &quot;LegalPersonCredential&quot;/);
  assert.doesNotMatch(body, /SampleWindFarm/);
  assert.match(body, /href="\/meters\.svg" download/);
  assert.match((await browser.send("/meters.svg")).body, /^<svg/);
});

test("an unknown company and a broken connector are told apart", async (t) => {
  const browser = await openPortal(t);
  await browser.signIn();
  assert.equal((await browser.send("/data/nobody")).status, 404);
  assert.equal((await browser.send("/data/gone")).status, 404);
  browser.backend.dataStatus = 500;
  assert.equal((await browser.send("/data/acme")).status, 502);
  assert.match((await browser.send("/data")).body, /No answer/);
});

test("an expired sign-in starts over instead of failing", async (t) => {
  const browser = await openPortal(t);
  await browser.signIn();
  browser.backend.dataStatus = 401;
  assert.equal((await browser.send("/data/acme")).location, "/login?next=%2Fdata%2Facme");
  assert.equal((await browser.send("/sell")).location, "/login?next=%2Fsell");

  browser.backend.expiresIn = -1;
  await browser.signIn();
  assert.equal((await browser.send("/sell")).location, "/login?next=%2Fsell");
});

test("an account from elsewhere is refused", async (t) => {
  const browser = await openPortal(t);
  browser.backend.issuer = "did:web:evil.example:acme";
  const { back } = await browser.signIn();
  assert.equal(back.status, 400);
  assert.match(back.body, /belongs to no company of the demo/);
  assert.equal((await browser.send("/callback?state=forged&code=login-code")).status, 400);
});

test("signing out forgets the account", async (t) => {
  const browser = await openPortal(t);
  await browser.signIn();
  const cookie = browser.cookie;
  assert.equal((await browser.send("/sign-out", { form: {}, origin: "https://evil.example" })).status, 403);
  await browser.send("/sign-out", { form: {} });
  browser.cookie = cookie;
  assert.match((await browser.send("/")).body, /<a href="\/login">Sign in<\/a>/);
});

test("the access token shows up neither on a page nor in the log", async (t) => {
  const browser = await openPortal(t);
  await browser.signIn();
  let shown = "";
  for (const path of ["/", "/buy", "/sell", "/data", "/data/acme", "/data/sample-wind-farm"]) shown += (await browser.send(path)).body;
  const [token] = [...new Set(browser.backend.asked.map(({ authorization }) => authorization.replace("Bearer ", "")))];
  for (const secret of [token, token.split(".")[1], "login-code"]) {
    assert.equal(shown.includes(secret), false);
    assert.equal(browser.log.join("\n").includes(secret), false);
  }
});
