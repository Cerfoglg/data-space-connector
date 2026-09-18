import { randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";

const SESSION_COOKIE = "energy_insights_session";
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function createConfig(env = process.env) {
  const publicBaseUrl = env.PUBLIC_BASE_URL ?? "https://energy-insights.127.0.0.1.nip.io";

  return Object.freeze({
    port: positiveInteger(env.PORT, 3000),
    publicBaseUrl: new URL(publicBaseUrl).origin,
    verifierPublicUrl: new URL(env.VERIFIER_PUBLIC_URL ?? "https://verifier.mp-operations.org").origin,
    verifierTokenUrl:
      env.VERIFIER_TOKEN_URL ?? "http://verifier:3000/services/data-service/token",
    verifierClientId: env.VERIFIER_CLIENT_ID ?? "data-service",
    verifierScope: env.VERIFIER_SCOPE ?? "legal",
    protectedApiUrl:
      env.PROTECTED_API_URL ??
      "http://provider-apisix-gateway:80/ngsi-ld/v1/entities/urn:ngsi-ld:EnergyReport:fms-1",
    protectedApiHost: env.PROTECTED_API_HOST ?? "mp-data-service.127.0.0.1.nip.io",
    marketplaceUrl: env.MARKETPLACE_URL ?? "https://marketplace.127.0.0.1.nip.io/",
    sessionTtlMs: positiveInteger(env.SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS),
    fetchTimeoutMs: positiveInteger(env.FETCH_TIMEOUT_MS, DEFAULT_FETCH_TIMEOUT_MS),
  });
}

export class SessionStore {
  constructor({ now = Date.now, ttlMs = DEFAULT_SESSION_TTL_MS, maxSessions = 1_000 } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxSessions = maxSessions;
    this.sessions = new Map();
  }

  create(id, value) {
    this.prune();
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      this.sessions.delete(oldest);
    }

    const session = {
      ...value,
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs,
    };
    this.sessions.set(id, session);
    return session;
  }

  get(id) {
    if (!id) return undefined;
    const session = this.sessions.get(id);
    if (!session) return undefined;
    if (session.expiresAt <= this.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    return session;
  }

  delete(id) {
    if (id) this.sessions.delete(id);
  }

  prune() {
    const now = this.now();
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
  }
}

function opaqueValue(randomBytesImpl = randomBytes) {
  return randomBytesImpl(32).toString("base64url");
}

function parseCookies(header = "") {
  const cookies = new Map();
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key) cookies.set(key, value);
  }
  return cookies;
}

function sessionCookie(id, ttlMs) {
  return `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(ttlMs / 1000)}`;
}

function expiredSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function sameOpaqueValue(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function buildLoginUrl(config, state, nonce) {
  const callbackUrl = `${config.publicBaseUrl}/auth/callback`;
  const url = new URL("/api/v2/loginQR", config.verifierPublicUrl);
  url.searchParams.set("client_id", config.verifierClientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", callbackUrl);
  url.searchParams.set("scope", config.verifierScope);
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("request_mode", "byReference");
  return url.toString();
}

function htmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function propertyValue(entity, name, fallback = "—") {
  const property = entity?.[name];
  if (property && typeof property === "object" && "value" in property) {
    return property.value ?? fallback;
  }
  return property ?? fallback;
}

export function extractEnergyReport(entity) {
  return {
    facility: propertyValue(entity, "name", "Energy facility"),
    period: propertyValue(entity, "period"),
    consumption: propertyValue(entity, "consumption"),
    unit: propertyValue(entity, "unit", "kWh"),
    renewableShare: propertyValue(entity, "renewableShare"),
  };
}

const styles = `
  :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; color: #f4f7fb; background: radial-gradient(circle at 15% 0%, #173c39 0, #0b1e25 38%, #071218 75%); }
  a { color: inherit; }
  .shell { width: min(1040px, calc(100% - 32px)); margin: 0 auto; padding: 28px 0 56px; }
  nav { display: flex; align-items: center; justify-content: space-between; margin-bottom: 56px; }
  .brand { display: flex; align-items: center; gap: 12px; font-weight: 750; text-decoration: none; letter-spacing: -.02em; }
  .mark { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 12px; color: #051616; background: #57ddb4; font-size: 20px; }
  .eyebrow { color: #72e4bf; font-size: 12px; font-weight: 800; letter-spacing: .14em; text-transform: uppercase; }
  h1 { max-width: 760px; margin: 14px 0 18px; font-size: clamp(40px, 7vw, 72px); line-height: .98; letter-spacing: -.055em; }
  h2 { margin: 8px 0 12px; font-size: clamp(28px, 4vw, 42px); letter-spacing: -.035em; }
  p { color: #b8c9d0; font-size: 18px; line-height: 1.65; }
  .lead { max-width: 700px; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 30px; }
  .button { display: inline-flex; align-items: center; justify-content: center; min-height: 48px; padding: 0 20px; border: 1px solid transparent; border-radius: 12px; color: #061615; background: #57ddb4; font: inherit; font-weight: 800; text-decoration: none; cursor: pointer; }
  .button:hover { background: #7be9c6; }
  .button.secondary { color: #eef7f8; background: #142a32; border-color: #29454f; }
  .button.secondary:hover { background: #1b3741; }
  .button.link { min-height: auto; padding: 0; color: #b8c9d0; background: none; border: 0; font-weight: 650; }
  .button.link:hover { color: #fff; background: none; }
  .panel { padding: clamp(24px, 5vw, 48px); border: 1px solid #23414a; border-radius: 24px; background: rgba(11, 29, 36, .82); box-shadow: 0 28px 90px rgba(0, 0, 0, .28); backdrop-filter: blur(14px); }
  .steps { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-top: 64px; }
  .step { padding: 20px; border: 1px solid #203b45; border-radius: 16px; background: rgba(10, 28, 34, .62); }
  .step strong { display: block; margin-bottom: 8px; }
  .step span { color: #93aab3; line-height: 1.5; }
  .status { display: inline-flex; align-items: center; gap: 8px; padding: 7px 11px; border-radius: 999px; color: #8ff0cf; background: #123b32; font-size: 13px; font-weight: 800; }
  .status.denied { color: #ffd39a; background: #422f1c; }
  .status.error { color: #ffb6b6; background: #421f25; }
  .metrics { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-top: 30px; }
  .metric { min-height: 146px; padding: 22px; border: 1px solid #23414a; border-radius: 18px; background: #0d252d; }
  .metric.wide { grid-column: span 2; }
  .metric-label { color: #8fa7af; font-size: 13px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
  .metric-value { margin-top: 20px; font-size: clamp(26px, 4vw, 42px); font-weight: 800; letter-spacing: -.035em; }
  .metric-value small { color: #8fa7af; font-size: .48em; font-weight: 650; }
  .callout { margin-top: 28px; padding: 18px 20px; border-left: 3px solid #57ddb4; border-radius: 4px 12px 12px 4px; color: #a9bec5; background: #0d252d; line-height: 1.55; }
  footer { margin-top: 48px; color: #68818a; font-size: 13px; }
  form { margin: 0; }
  @media (max-width: 700px) { nav { margin-bottom: 36px; } .steps, .metrics { grid-template-columns: 1fr; } .metric.wide { grid-column: auto; } }
`;

function layout(title, content, { authenticated = false } = {}) {
  const accountAction = authenticated
    ? `<form method="post" action="/logout"><button class="button link" type="submit">Sign out</button></form>`
    : `<span class="eyebrow">Wallet-gated demo</span>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${htmlEscape(title)} · Energy Insights</title>
  <style>${styles}</style>
</head>
<body>
  <main class="shell">
    <nav>
      <a class="brand" href="/"><span class="mark">⌁</span><span>Energy Insights</span></a>
      ${accountAction}
    </nav>
    ${content}
    <footer>FIWARE Data Space Connector · Local demonstration service</footer>
  </main>
</body>
</html>`;
}

function landingPage(authenticated, marketplaceUrl) {
  const primaryAction = authenticated
    ? `<a class="button" href="/dashboard">View energy dashboard</a>`
    : `<a class="button" href="/login">Continue with EUDI Wallet</a>`;

  return layout(
    "Welcome",
    `<section>
      <div class="eyebrow">Protected data product</div>
      <h1>Operational energy data, shared with confidence.</h1>
      <p class="lead">This provider portal uses your EUDI Wallet to verify who you are, then checks whether your organization purchased access in the Marketplace.</p>
      <div class="actions">
        ${primaryAction}
        <a class="button secondary" href="${htmlEscape(marketplaceUrl)}" target="_blank" rel="noopener">Open Marketplace</a>
      </div>
    </section>
    <section class="steps" aria-label="How access works">
      <div class="step"><strong>1 · Present</strong><span>Scan a QR and share the Legal Person credential already in your Wallet.</span></div>
      <div class="step"><strong>2 · Verify</strong><span>The connector validates your credential without exposing it to this page.</span></div>
      <div class="step"><strong>3 · Authorize</strong><span>Purchased policy rights determine whether protected energy data is returned.</span></div>
    </section>`,
    { authenticated },
  );
}

function deniedPage(marketplaceUrl) {
  return layout(
    "Access not purchased",
    `<section class="panel">
      <span class="status denied">Identity verified · Access denied</span>
      <h2>You don’t have access to Energy Insights yet.</h2>
      <p>Your Wallet sign-in worked. The provider’s policy engine could not find an active purchase granting your organization permission to read this data.</p>
      <div class="callout">Purchase <strong>M&amp;P Energy Insights Portal Access</strong> in the Marketplace, have the provider complete the order, then retry with this same session.</div>
      <div class="actions">
        <a class="button" href="${htmlEscape(marketplaceUrl)}" target="_blank" rel="noopener">Purchase access</a>
        <a class="button secondary" href="/dashboard">Retry access check</a>
      </div>
    </section>`,
    { authenticated: true },
  );
}

function dashboardPage(entity) {
  const report = extractEnergyReport(entity);
  return layout(
    "Dashboard",
    `<section>
      <span class="status">Purchased access verified</span>
      <h2>${htmlEscape(report.facility)}</h2>
      <p class="lead">Your Wallet identity and Marketplace entitlement were accepted by the provider’s policy enforcement chain.</p>
      <div class="metrics">
        <div class="metric wide"><div class="metric-label">Energy consumption</div><div class="metric-value">${htmlEscape(report.consumption)} <small>${htmlEscape(report.unit)}</small></div></div>
        <div class="metric"><div class="metric-label">Renewable share</div><div class="metric-value">${htmlEscape(report.renewableShare)}<small>%</small></div></div>
        <div class="metric"><div class="metric-label">Reporting period</div><div class="metric-value">${htmlEscape(report.period)}</div></div>
        <div class="metric wide"><div class="metric-label">Protected resource</div><div class="metric-value"><small>EnergyReport · fms-1</small></div></div>
      </div>
    </section>`,
    { authenticated: true },
  );
}

function expiredPage() {
  return layout(
    "Session expired",
    `<section class="panel">
      <span class="status denied">Wallet session required</span>
      <h2>Your sign-in session has expired.</h2>
      <p>Present your Wallet credential again to create a fresh, short-lived portal session. Your Marketplace purchase is not affected.</p>
      <div class="actions"><a class="button" href="/login">Sign in with EUDI Wallet</a></div>
    </section>`,
  );
}

function unavailablePage(message = "The protected energy service is temporarily unavailable.") {
  return layout(
    "Service unavailable",
    `<section class="panel">
      <span class="status error">Temporary service error</span>
      <h2>Energy data could not be loaded.</h2>
      <p>${htmlEscape(message)}</p>
      <div class="actions">
        <a class="button" href="/dashboard">Try again</a>
        <a class="button secondary" href="/">Return home</a>
      </div>
    </section>`,
    { authenticated: true },
  );
}

function signInErrorPage() {
  return layout(
    "Sign-in failed",
    `<section class="panel">
      <span class="status error">Wallet sign-in incomplete</span>
      <h2>We could not complete Wallet sign-in.</h2>
      <p>The QR may have expired, the request may have been cancelled, or the one-use authorization code could not be exchanged. Start a new Wallet request to try again.</p>
      <div class="actions"><a class="button" href="/login">Start a new Wallet sign-in</a></div>
    </section>`,
  );
}

function notFoundPage() {
  return layout(
    "Not found",
    `<section class="panel"><h2>Page not found.</h2><p>The requested portal page does not exist.</p><div class="actions"><a class="button" href="/">Return home</a></div></section>`,
  );
}

function methodNotAllowedPage() {
  return layout(
    "Method not allowed",
    `<section class="panel"><h2>Method not allowed.</h2><p>Use the portal controls to continue.</p><div class="actions"><a class="button" href="/">Return home</a></div></section>`,
  );
}

function securityHeaders(contentType) {
  return {
    "Cache-Control": "no-store",
    "Content-Type": contentType,
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
}

function sendHtml(response, statusCode, body, headers = {}) {
  response.writeHead(statusCode, {
    ...securityHeaders("text/html; charset=utf-8"),
    ...headers,
  });
  response.end(body);
}

function redirect(response, location, headers = {}) {
  response.writeHead(303, {
    ...securityHeaders("text/plain; charset=utf-8"),
    Location: location,
    ...headers,
  });
  response.end("Redirecting");
}

async function exchangeAuthorizationCode(config, code, fetchImpl) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: `${config.publicBaseUrl}/auth/callback`,
  });
  const response = await fetchImpl(config.verifierTokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
    signal: AbortSignal.timeout(config.fetchTimeoutMs),
  });

  if (!response.ok) throw new Error(`token endpoint returned HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body.access_token !== "string" || body.access_token.length === 0) {
    throw new Error("token endpoint response did not include an access token");
  }
  return {
    accessToken: body.access_token,
    expiresIn: positiveInteger(body.expires_in, Math.floor(config.sessionTtlMs / 1000)),
  };
}

export async function loadProtectedReport(config, accessToken) {
  const target = new URL(config.protectedApiUrl);
  const requestClient = target.protocol === "http:" ? http : target.protocol === "https:" ? https : undefined;
  if (!requestClient) throw new Error(`unsupported protected API protocol: ${target.protocol}`);

  return new Promise((resolve, reject) => {
    const upstreamRequest = requestClient.request(target, {
      method: "GET",
      headers: {
        Accept: "application/ld+json, application/json",
        Authorization: `Bearer ${accessToken}`,
        Host: config.protectedApiHost,
      },
    }, (upstreamResponse) => {
      const chunks = [];
      upstreamResponse.on("data", (chunk) => chunks.push(chunk));
      upstreamResponse.on("error", reject);
      upstreamResponse.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: upstreamResponse.statusCode ?? 502,
          json: async () => JSON.parse(body),
        });
      });
    });

    upstreamRequest.setTimeout(config.fetchTimeoutMs, () => {
      upstreamRequest.destroy(new Error("protected API request timed out"));
    });
    upstreamRequest.on("error", reject);
    upstreamRequest.end();
  });
}

function defaultLogger(event, details = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));
}

export function createPortalServer({
  config = createConfig(),
  fetchImpl = globalThis.fetch,
  protectedRequestImpl = loadProtectedReport,
  randomBytesImpl = randomBytes,
  now = Date.now,
  logger = defaultLogger,
} = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");
  if (typeof protectedRequestImpl !== "function") {
    throw new TypeError("protected request implementation is required");
  }

  const sessions = new SessionStore({ now, ttlMs: config.sessionTtlMs });

  const server = http.createServer(async (request, response) => {
    let url;
    try {
      url = new URL(request.url, config.publicBaseUrl);
    } catch {
      sendHtml(response, 400, notFoundPage());
      return;
    }

    const sessionId = parseCookies(request.headers.cookie).get(SESSION_COOKIE);
    const session = sessions.get(sessionId);

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        response.writeHead(200, {
          ...securityHeaders("application/json; charset=utf-8"),
        });
        response.end(JSON.stringify({ status: "ok", service: "energy-insights-portal" }));
        return;
      }

      if (request.method === "GET" && url.pathname === "/") {
        sendHtml(response, 200, landingPage(Boolean(session?.accessToken), config.marketplaceUrl));
        return;
      }

      if (request.method === "GET" && url.pathname === "/login") {
        if (sessionId) sessions.delete(sessionId);
        const newSessionId = opaqueValue(randomBytesImpl);
        const state = opaqueValue(randomBytesImpl);
        const nonce = opaqueValue(randomBytesImpl);
        sessions.create(newSessionId, { state, accessToken: undefined });
        logger("wallet_login_started");
        response.writeHead(302, {
          ...securityHeaders("text/plain; charset=utf-8"),
          "Set-Cookie": sessionCookie(newSessionId, config.sessionTtlMs),
          Location: buildLoginUrl(config, state, nonce),
        });
        response.end("Redirecting to Wallet sign-in");
        return;
      }

      if (request.method === "GET" && url.pathname === "/auth/callback") {
        const state = url.searchParams.get("state");
        const code = url.searchParams.get("code");
        if (!session || !session.state || !sameOpaqueValue(session.state, state) || !code) {
          sessions.delete(sessionId);
          logger("wallet_login_rejected", { reason: "invalid_callback" });
          sendHtml(response, 400, signInErrorPage(), { "Set-Cookie": expiredSessionCookie() });
          return;
        }

        session.state = undefined;
        try {
          const token = await exchangeAuthorizationCode(config, code, fetchImpl);
          session.accessToken = token.accessToken;
          session.expiresAt = Math.min(session.expiresAt, now() + token.expiresIn * 1000);
          logger("wallet_login_completed");
          redirect(response, "/dashboard");
        } catch {
          sessions.delete(sessionId);
          logger("wallet_login_failed", { reason: "token_exchange" });
          sendHtml(response, 502, signInErrorPage(), { "Set-Cookie": expiredSessionCookie() });
        }
        return;
      }

      if (request.method === "GET" && url.pathname === "/dashboard") {
        if (!session?.accessToken) {
          sessions.delete(sessionId);
          logger("protected_data_rejected", { reason: "session_missing" });
          sendHtml(response, 401, expiredPage(), { "Set-Cookie": expiredSessionCookie() });
          return;
        }

        let apiResponse;
        try {
          apiResponse = await protectedRequestImpl(config, session.accessToken);
        } catch {
          logger("protected_data_unavailable", { reason: "network" });
          sendHtml(response, 503, unavailablePage());
          return;
        }

        if (apiResponse.status === 200) {
          try {
            const entity = await apiResponse.json();
            logger("protected_data_granted");
            sendHtml(response, 200, dashboardPage(entity));
          } catch {
            logger("protected_data_unavailable", { reason: "invalid_response" });
            sendHtml(response, 502, unavailablePage("The provider returned an invalid energy report."));
          }
          return;
        }

        if (apiResponse.status === 403) {
          logger("protected_data_denied", { reason: "purchase_required" });
          sendHtml(response, 403, deniedPage(config.marketplaceUrl));
          return;
        }

        if (apiResponse.status === 401) {
          sessions.delete(sessionId);
          logger("protected_data_rejected", { reason: "token_expired" });
          sendHtml(response, 401, expiredPage(), { "Set-Cookie": expiredSessionCookie() });
          return;
        }

        logger("protected_data_unavailable", { reason: "upstream_status", status: apiResponse.status });
        sendHtml(
          response,
          apiResponse.status >= 500 ? 503 : 502,
          unavailablePage("The provider could not complete the protected data request."),
        );
        return;
      }

      if (request.method === "POST" && url.pathname === "/logout") {
        sessions.delete(sessionId);
        logger("portal_logout");
        redirect(response, "/", { "Set-Cookie": expiredSessionCookie() });
        return;
      }

      if (["/", "/login", "/auth/callback", "/dashboard", "/logout", "/health"].includes(url.pathname)) {
        sendHtml(response, 405, methodNotAllowedPage(), { Allow: url.pathname === "/logout" ? "POST" : "GET" });
        return;
      }

      sendHtml(response, 404, notFoundPage());
    } catch {
      logger("portal_request_failed", { path: url.pathname });
      sendHtml(response, 500, unavailablePage("The portal could not complete this request."));
    }
  });

  return { server, sessions };
}

export function isMainModule(moduleUrl = import.meta.url, executablePath = process.argv[1]) {
  if (!executablePath) return false;

  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(executablePath);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const config = createConfig();
  const { server } = createPortalServer({ config });
  server.listen(config.port, "0.0.0.0", () => {
    defaultLogger("portal_started", { port: config.port });
  });

  const shutDown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutDown);
  process.on("SIGTERM", shutDown);
}
