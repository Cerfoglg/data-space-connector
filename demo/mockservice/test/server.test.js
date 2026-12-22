import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  createConfig,
  createPortalServer,
  extractEnergyReport,
  isMainModule,
  loadProtectedReport,
  visitorAccessRules,
} from "../server.js";

const config = createConfig({
  PORT: "3000",
  PUBLIC_BASE_URL: "https://energy-insights.127.0.0.1.nip.io",
  VERIFIER_PUBLIC_URL: "https://verifier.mp-operations.org",
  VERIFIER_TOKEN_URL: "http://verifier:3000/services/data-service/token",
  VERIFIER_CLIENT_ID: "data-service",
  VERIFIER_SCOPE: "legal",
  PROTECTED_API_URL:
    "http://provider-apisix-gateway:80/ngsi-ld/v1/entities/urn:ngsi-ld:EnergyReport:fms-1",
  PROTECTED_API_HOST: "mp-data-service.127.0.0.1.nip.io",
  MARKETPLACE_URL: "https://marketplace.127.0.0.1.nip.io/",
  SESSION_TTL_MS: "1800000",
  FETCH_TIMEOUT_MS: "1000",
});

async function startPortal(fetchImpl) {
  const logs = [];
  const app = createPortalServer({
    config,
    fetchImpl,
    protectedRequestImpl: (portalConfig, accessToken, address = portalConfig.protectedApiUrl) => fetchImpl(address, {
      method: "GET",
      headers: {
        Accept: "application/ld+json, application/json",
        Authorization: `Bearer ${accessToken}`,
        Host: portalConfig.protectedApiHost,
      },
      signal: AbortSignal.timeout(portalConfig.fetchTimeoutMs),
    }),
    logger: (event, details) => logs.push({ event, ...details }),
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const address = app.server.address();
  return {
    ...app,
    logs,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => app.server.close(resolve)),
  };
}

function cookieFrom(response) {
  return response.headers.get("set-cookie").split(";", 1)[0];
}

async function beginLogin(portal, path = "/login") {
  const response = await fetch(portal.baseUrl + path, { redirect: "manual" });
  assert.equal(response.status, 302);
  return {
    cookie: cookieFrom(response),
    setCookie: response.headers.get("set-cookie"),
    loginUrl: new URL(response.headers.get("location")),
  };
}

test("main-module detection accepts a ConfigMap-style symlink", async (t) => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "energy-insights-entrypoint-"));
  t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));

  const revisionDirectory = join(temporaryDirectory, "..2026_07_21_08_19_52");
  const modulePath = join(revisionDirectory, "server.js");
  const projectedPath = join(temporaryDirectory, "server.js");
  await mkdir(revisionDirectory);
  await writeFile(modulePath, "");
  await symlink("..2026_07_21_08_19_52", join(temporaryDirectory, "..data"), "dir");
  await symlink("..data/server.js", projectedPath, "file");

  assert.notEqual(pathToFileURL(projectedPath).href, pathToFileURL(modulePath).href);
  assert.equal(isMainModule(pathToFileURL(modulePath).href, projectedPath), true);
});

test("health endpoint is public and contains no session data", async (t) => {
  const portal = await startPortal(async () => assert.fail("fetch should not be called"));
  t.after(portal.close);

  const response = await fetch(`${portal.baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok", service: "energy-insights-portal" });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("protected data request preserves the APISIX virtual host on the wire", async (t) => {
  let receivedHeaders;
  const upstream = http.createServer((request, response) => {
    receivedHeaders = request.headers;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ id: "urn:ngsi-ld:EnergyReport:fms-1" }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const address = upstream.address();
  const response = await loadProtectedReport({
    ...config,
    protectedApiUrl: `http://127.0.0.1:${address.port}/ngsi-ld/v1/entities/test`,
  }, "private-token");

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: "urn:ngsi-ld:EnergyReport:fms-1" });
  assert.equal(receivedHeaders.host, "mp-data-service.127.0.0.1.nip.io");
  assert.equal(receivedHeaders.authorization, "Bearer private-token");
});

test("login creates an opaque session and a by-reference LegalPerson Wallet request", async (t) => {
  const portal = await startPortal(async () => assert.fail("fetch should not be called"));
  t.after(portal.close);

  const { cookie, setCookie, loginUrl } = await beginLogin(portal);
  assert.match(cookie, /^energy_insights_session=[A-Za-z0-9_-]{43}$/);
  assert.match(setCookie, /Path=\/; HttpOnly; Secure; SameSite=Lax/);
  assert.equal(loginUrl.origin, "https://verifier.mp-operations.org");
  assert.equal(loginUrl.pathname, "/api/v2/loginQR");
  assert.equal(loginUrl.searchParams.get("client_id"), "data-service");
  assert.equal(loginUrl.searchParams.get("scope"), "legal");
  assert.equal(loginUrl.searchParams.get("request_mode"), "byReference");
  assert.equal(
    loginUrl.searchParams.get("redirect_uri"),
    "https://energy-insights.127.0.0.1.nip.io/auth/callback",
  );
  assert.ok(loginUrl.searchParams.get("state"));
  assert.ok(loginUrl.searchParams.get("nonce"));
});

test("callback exchanges its one-use code without exposing the token to the browser", async (t) => {
  const calls = [];
  const portal = await startPortal(async (url, options) => {
    calls.push({ url, options });
    return Response.json({ access_token: "private-token", token_type: "Bearer", expires_in: 900 });
  });
  t.after(portal.close);

  const { cookie, loginUrl } = await beginLogin(portal);
  const state = loginUrl.searchParams.get("state");
  const response = await fetch(`${portal.baseUrl}/auth/callback?state=${state}&code=one-use-code`, {
    headers: { Cookie: cookie },
    redirect: "manual",
  });

  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/dashboard");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://verifier:3000/services/data-service/token");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.body.get("grant_type"), "authorization_code");
  assert.equal(calls[0].options.body.get("code"), "one-use-code");
  assert.equal(calls[0].options.body.get("redirect_uri"), `${config.publicBaseUrl}/auth/callback`);
  assert.doesNotMatch(await response.text(), /private-token|one-use-code/);
  assert.deepEqual(portal.logs.map(({ event }) => event), ["wallet_login_started", "wallet_login_completed"]);
  assert.doesNotMatch(JSON.stringify(portal.logs), /private-token|one-use-code/);
});

test("an invalid callback clears the browser session", async (t) => {
  const portal = await startPortal(async () => assert.fail("fetch should not be called"));
  t.after(portal.close);

  const { cookie } = await beginLogin(portal);
  const response = await fetch(`${portal.baseUrl}/auth/callback?state=wrong&code=secret`, {
    headers: { Cookie: cookie },
  });

  assert.equal(response.status, 400);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  assert.match(await response.text(), /could not complete Wallet sign-in/);
});

test("authenticated session renders purchase-required page for an OPA denial", async (t) => {
  let call = 0;
  const portal = await startPortal(async () => {
    call += 1;
    if (call === 1) return Response.json({ access_token: "private-token", expires_in: 900 });
    return new Response("forbidden", { status: 403 });
  });
  t.after(portal.close);

  const { cookie, loginUrl } = await beginLogin(portal);
  await fetch(
    `${portal.baseUrl}/auth/callback?state=${loginUrl.searchParams.get("state")}&code=one-use-code`,
    { headers: { Cookie: cookie }, redirect: "manual" },
  );
  const response = await fetch(`${portal.baseUrl}/dashboard`, { headers: { Cookie: cookie } });

  assert.equal(response.status, 403);
  const body = await response.text();
  assert.match(body, /Identity verified · Access denied/);
  assert.match(body, /M&amp;P Energy Insights Portal Access/);
});

test("authenticated and entitled session renders the protected EnergyReport", async (t) => {
  const calls = [];
  const portal = await startPortal(async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return Response.json({ access_token: "private-token", expires_in: 900 });
    return Response.json({
      id: "urn:ngsi-ld:EnergyReport:fms-1",
      type: "EnergyReport",
      name: { type: "Property", value: "Orchestra Cities Headquarters" },
      consumption: { type: "Property", value: "94" },
      unit: { type: "Property", value: "kWh" },
      period: { type: "Property", value: "2026-07-15" },
      renewableShare: { type: "Property", value: "62" },
    });
  });
  t.after(portal.close);

  const { cookie, loginUrl } = await beginLogin(portal);
  await fetch(
    `${portal.baseUrl}/auth/callback?state=${loginUrl.searchParams.get("state")}&code=one-use-code`,
    { headers: { Cookie: cookie }, redirect: "manual" },
  );
  const response = await fetch(`${portal.baseUrl}/dashboard`, { headers: { Cookie: cookie } });

  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /Purchased access verified/);
  assert.match(body, /Orchestra Cities Headquarters/);
  assert.match(body, /94 <small>kWh<\/small>/);
  assert.match(body, /62<small>%<\/small>/);
  assert.equal(calls[1].options.headers.Host, "mp-data-service.127.0.0.1.nip.io");
  assert.equal(calls[1].options.headers.Authorization, "Bearer private-token");
});

test("a missing session renders the sign-in page", async (t) => {
  const portal = await startPortal(async () => assert.fail("fetch should not be called"));
  t.after(portal.close);

  const response = await fetch(`${portal.baseUrl}/dashboard`);
  assert.equal(response.status, 401);
  assert.match(await response.text(), /session has expired/);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
});

test("an upstream 401 clears the session and asks for Wallet sign-in again", async (t) => {
  let call = 0;
  const portal = await startPortal(async () => {
    call += 1;
    if (call === 1) return Response.json({ access_token: "private-token", expires_in: 900 });
    return new Response("unauthorized", { status: 401 });
  });
  t.after(portal.close);

  const { cookie, loginUrl } = await beginLogin(portal);
  await fetch(
    `${portal.baseUrl}/auth/callback?state=${loginUrl.searchParams.get("state")}&code=one-use-code`,
    { headers: { Cookie: cookie }, redirect: "manual" },
  );
  const response = await fetch(`${portal.baseUrl}/dashboard`, { headers: { Cookie: cookie } });

  assert.equal(response.status, 401);
  assert.match(await response.text(), /session has expired/);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
});

test("upstream failures return a retryable unavailable page", async (t) => {
  let call = 0;
  const portal = await startPortal(async () => {
    call += 1;
    if (call === 1) return Response.json({ access_token: "private-token", expires_in: 900 });
    return new Response("bad gateway", { status: 502 });
  });
  t.after(portal.close);

  const { cookie, loginUrl } = await beginLogin(portal);
  await fetch(
    `${portal.baseUrl}/auth/callback?state=${loginUrl.searchParams.get("state")}&code=one-use-code`,
    { headers: { Cookie: cookie }, redirect: "manual" },
  );
  const response = await fetch(`${portal.baseUrl}/dashboard`, { headers: { Cookie: cookie } });

  assert.equal(response.status, 503);
  assert.match(await response.text(), /Energy data could not be loaded/);
});

test("network failures return a retryable unavailable page", async (t) => {
  let call = 0;
  const portal = await startPortal(async () => {
    call += 1;
    if (call === 1) return Response.json({ access_token: "private-token", expires_in: 900 });
    throw new Error("connection refused");
  });
  t.after(portal.close);

  const { cookie, loginUrl } = await beginLogin(portal);
  await fetch(
    `${portal.baseUrl}/auth/callback?state=${loginUrl.searchParams.get("state")}&code=one-use-code`,
    { headers: { Cookie: cookie }, redirect: "manual" },
  );
  const response = await fetch(`${portal.baseUrl}/dashboard`, { headers: { Cookie: cookie } });

  assert.equal(response.status, 503);
  assert.match(await response.text(), /Energy data could not be loaded/);
});

/** Signs in from a data page; the data service then gives the answer passed in. */
async function openVisitorData(t, answer, path = "/data/3") {
  const calls = [];
  const portal = await startPortal(async (url, options) => {
    calls.push({ url, options });
    return calls.length === 1 ? Response.json({ access_token: "private-token", expires_in: 900 }) : answer();
  });
  t.after(portal.close);
  const { cookie, loginUrl } = await beginLogin(portal, `/login?next=${encodeURIComponent(path)}`);
  const callback = await fetch(
    `${portal.baseUrl}/auth/callback?state=${loginUrl.searchParams.get("state")}&code=one-use-code`,
    { headers: { Cookie: cookie }, redirect: "manual" },
  );
  const returnedTo = callback.headers.get("location");
  const response = await fetch(portal.baseUrl + path, { headers: { Cookie: cookie } });
  return { portal, calls, returnedTo, response, body: await response.text() };
}

test("a visitor company's data page asks for a sign-in and comes back to itself", async (t) => {
  const portal = await startPortal(async () => assert.fail("fetch should not be called"));
  t.after(portal.close);
  const response = await fetch(`${portal.baseUrl}/data/3`);
  assert.equal(response.status, 401);
  assert.match(await response.text(), /href="\/login\?next=\/data\/3"/);

  const { returnedTo } = await openVisitorData(t, () => new Response("forbidden", { status: 403 }));
  assert.equal(returnedTo, "/data/3");
});

test("a sign-in never ends outside the portal's own data pages", async (t) => {
  for (const next of ["https://evil.example/", "//evil.example/data/3", "/data/3/../../logout", "/data/0", "/logout", "/data/3\n"]) {
    const portal = await startPortal(async () => Response.json({ access_token: "private-token", expires_in: 900 }));
    t.after(portal.close);
    const { cookie, loginUrl } = await beginLogin(portal, `/login?next=${encodeURIComponent(next)}`);
    const callback = await fetch(
      `${portal.baseUrl}/auth/callback?state=${loginUrl.searchParams.get("state")}&code=one-use-code`,
      { headers: { Cookie: cookie }, redirect: "manual" },
    );
    assert.equal(callback.headers.get("location"), "/dashboard", next);
  }
});

test("a visitor company's data is shown when the gateway allows it", async (t) => {
  const { calls, response, body, portal } = await openVisitorData(t, () => Response.json({
    name: { type: "Property", value: "Sample report <3>" },
    topic: { type: "Property", value: "Water consumption" },
    period: { type: "Property", value: "2026-11" },
    value: { type: "Property", value: "121" },
    unit: { type: "Property", value: "m³" },
  }));
  assert.equal(response.status, 200);
  assert.match(body, /Sample report &lt;3&gt;/);
  assert.match(body, /121 <small>m³<\/small>/);
  assert.match(body, /href="\/data\/3\/sell"/);
  assert.equal(calls[1].url, "http://provider-apisix-gateway:80/ngsi-ld/v1/entities/urn:ngsi-ld:Visitor3Report:sample");
  assert.equal(calls[1].options.headers.Authorization, "Bearer private-token");
  assert.doesNotMatch(body + JSON.stringify(portal.logs), /private-token/);
});

test("the gateway's refusals of a visitor company's data are worded, not hidden", async (t) => {
  for (const [upstream, status, text] of [
    [403, 403, /no rule that lets your company read this data/],
    [404, 404, /There is no data of visitor company 3/],
    [500, 503, /could not complete the request/],
    [302, 502, /could not complete the request/],
  ]) {
    const { response, body } = await openVisitorData(t, () => new Response(null, { status: upstream }));
    assert.equal(response.status, status);
    assert.match(body, text);
  }
  const expired = await openVisitorData(t, () => new Response(null, { status: 401 }));
  assert.equal(expired.response.status, 401);
  assert.match(expired.response.headers.get("set-cookie"), /Max-Age=0/);
  assert.match(expired.body, /href="\/login\?next=\/data\/3"/);
  const broken = await openVisitorData(t, () => { throw new Error("network"); });
  assert.equal(broken.response.status, 503);
});

test("the number of a visitor company leads to its data", async (t) => {
  const portal = await startPortal(async () => assert.fail("fetch should not be called"));
  t.after(portal.close);
  const open = (path, options) => fetch(portal.baseUrl + path, { redirect: "manual", ...options });
  assert.equal((await open("/data")).status, 200);
  assert.equal((await open("/data?company=12")).headers.get("location"), "/data/12");
  const rejected = await open(`/data?company=${encodeURIComponent('"><b>')}`);
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /value="&quot;&gt;&lt;b&gt;"/);
  for (const path of ["/data/0", "/data/01", "/data/12345", "/data/x", "/data/3/", "/data/3/buy"]) assert.equal((await open(path)).status, 404, path);
  assert.equal((await open("/data/3", { method: "POST" })).status, 405);
});

test("the selling guide holds the two texts the product form asks for", async (t) => {
  const portal = await startPortal(async () => assert.fail("fetch should not be called"));
  t.after(portal.close);
  const body = await (await fetch(`${portal.baseUrl}/data/3/sell`)).text();
  assert.match(body, /href="https:\/\/marketplace\.127\.0\.0\.1\.nip\.io\/my-offerings"/);
  const texts = [...body.matchAll(/<textarea [^>]*>([^<]*)<\/textarea>/g)].map(([, text]) =>
    JSON.parse(text.replaceAll("&quot;", '"').replaceAll("&#039;", "'").replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&")));
  const { credentials, policy } = visitorAccessRules("3");
  assert.deepEqual(texts, [credentials, policy]);
  assert.equal(policy["odrl:permission"]["odrl:target"]["odrl:refinement"][0]["odrl:rightOperand"], "Visitor3Report");
  assert.equal(policy["odrl:permission"]["odrl:action"], "odrl:read");
});

test("EnergyReport projection supports NGSI-LD properties", () => {
  assert.deepEqual(
    extractEnergyReport({
      name: { value: "Facility" },
      period: { value: "2026-07-15" },
      consumption: { value: 94 },
      unit: { value: "kWh" },
      renewableShare: { value: 62 },
    }),
    {
      facility: "Facility",
      period: "2026-07-15",
      consumption: 94,
      unit: "kWh",
      renewableShare: 62,
    },
  );
});
