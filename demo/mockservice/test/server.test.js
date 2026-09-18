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
    protectedRequestImpl: (portalConfig, accessToken) => fetchImpl(portalConfig.protectedApiUrl, {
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

async function beginLogin(portal) {
  const response = await fetch(`${portal.baseUrl}/login`, { redirect: "manual" });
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
