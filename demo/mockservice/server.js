import { randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";

const SESSION_COOKIE = "energy_insights_session";
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
// /data/<n> is the sample data of visitor company n, /data/<n>/sell tells that company how to offer it
const COMPANY_NUMBER = /^[1-9][0-9]{0,3}$/;
const DATA_PATH = /^\/data\/([1-9][0-9]{0,3})(\/sell)?$/;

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
    visitorDataUrl:
      env.VISITOR_DATA_URL ??
      "http://provider-apisix-gateway:80/ngsi-ld/v1/entities/urn:ngsi-ld:Visitor{n}Report:sample",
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

export function extractVisitorReport(entity) {
  return {
    title: propertyValue(entity, "name", "Sample report"),
    topic: propertyValue(entity, "topic", "Reported value"),
    period: propertyValue(entity, "period"),
    value: propertyValue(entity, "value"),
    unit: propertyValue(entity, "unit", ""),
  };
}

/**
 * What visitor company n pastes into its product, so that a completed order opens its data. The
 * names are the ones demo/demo-companies.sh gives the company's data and identity.
 */
export function visitorAccessRules(company) {
  const constraint = (operand, value) => ({
    "@type": "odrl:Constraint",
    "odrl:leftOperand": operand,
    "odrl:operator": "odrl:hasPart",
    "odrl:rightOperand": { "@value": value, "@type": "xsd:string" },
  });
  const uid = `https://demo-companies.test/policy/visitor-${company}-report`;
  return {
    credentials: {
      credentialsType: "LegalPersonCredential",
      claims: [
        {
          name: "roles",
          path: '$.roles[?(@.target=="did:web:mp-operations.org")].names[*]',
          allowedValues: ["READER"],
        },
      ],
    },
    policy: {
      "@context": { odrl: "http://www.w3.org/ns/odrl/2/" },
      "@id": uid,
      "odrl:uid": uid,
      "@type": "odrl:Policy",
      "odrl:permission": {
        "odrl:assigner": `did:web:demo-companies.test:visitor-${company}`,
        "odrl:target": {
          "@type": "odrl:AssetCollection",
          "odrl:source": "urn:asset",
          "odrl:refinement": [
            {
              "@type": "odrl:Constraint",
              "odrl:leftOperand": "ngsi-ld:entityType",
              "odrl:operator": "odrl:eq",
              "odrl:rightOperand": `Visitor${company}Report`,
            },
          ],
        },
        "odrl:assignee": {
          "@type": "odrl:PartyCollection",
          "odrl:source": "urn:user",
          "odrl:refinement": {
            "@type": "odrl:LogicalConstraint",
            "odrl:and": [constraint("vc:role", "READER"), constraint("vc:type", "LegalPersonCredential")],
          },
        },
        "odrl:action": "odrl:read",
      },
    },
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
  ol { padding-left: 22px; color: #b8c9d0; font-size: 17px; line-height: 1.6; }
  ol li { margin: 10px 0; }
  ol strong, .callout strong { color: #f4f7fb; }
  label { display: block; margin: 18px 0 8px; font-weight: 700; }
  input, textarea { width: 100%; padding: 12px 14px; border: 1px solid #29454f; border-radius: 12px; color: #f4f7fb; background: #0d252d; font: inherit; }
  input { max-width: 180px; }
  textarea { height: 190px; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; resize: vertical; }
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
    <footer>FIWARE Data Space Connector · Local demonstration service · <a href="/data">Data of the visitor companies</a></footer>
  </main>
</body>
</html>`;
}

function landingPage(authenticated, marketplaceUrl) {
  const primaryAction = authenticated
    ? `<a class="button" href="/dashboard">View energy dashboard</a>`
    : `<a class="button" href="/login">Sign in</a>`;

  return layout(
    "Welcome",
    `<section>
      <div class="eyebrow">Protected data product</div>
      <h1>Operational energy data, shared with confidence.</h1>
      <p class="lead">This provider portal uses your verifiable credential to check who you are, then whether your organization purchased access in the Marketplace.</p>
      <div class="actions">
        ${primaryAction}
        <a class="button secondary" href="${htmlEscape(marketplaceUrl)}" target="_blank" rel="noopener">Open Marketplace</a>
      </div>
    </section>
    <section class="steps" aria-label="How access works">
      <div class="step"><strong>1 · Present</strong><span>Scan a QR with your wallet app, or continue in the browser with your email address and password.</span></div>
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

function dataHomePage(rejected) {
  return layout(
    "Visitor companies",
    `<section class="panel">
      <div class="eyebrow">Data of the visitor companies</div>
      <h2>Whose data do you want to open?</h2>
      <p>Every visitor company in this demo has a sample report of its own. The company can read it, and so can every company that bought access in the Marketplace.</p>
      <form method="get" action="/data">
        <label for="company">Number of the visitor company</label>
        <input id="company" name="company" inputmode="numeric" maxlength="4" required value="${htmlEscape(rejected)}">
        ${rejected === undefined ? "" : `<p role="alert">That is not the number of a company. The 3 of visitor-3 is one.</p>`}
        <div class="actions"><button class="button" type="submit">Open</button></div>
      </form>
    </section>`,
  );
}

function dataSignInPage(company) {
  return layout(
    "Sign in",
    `<section class="panel">
      <div class="eyebrow">Visitor company ${company}</div>
      <h2>Sign in to open this data.</h2>
      <p>Use the account of your own company. Whether it may read the data of visitor company ${company} is decided after that.</p>
      <div class="actions"><a class="button" href="/login?next=/data/${company}">Sign in</a></div>
    </section>`,
  );
}

function dataDeniedPage(company, marketplaceUrl) {
  return layout(
    "Access not purchased",
    `<section class="panel">
      <span class="status denied">Identity verified · Access denied</span>
      <h2>Your company may not read the data of visitor company ${company}.</h2>
      <p>Your sign-in worked. The policy engine found no rule that lets your company read this data.</p>
      <div class="callout">Buy the offer of visitor company ${company} in the Marketplace. Once that company has completed the order, the rule is installed and this page shows the data.</div>
      <div class="actions">
        <a class="button" href="${htmlEscape(marketplaceUrl)}" target="_blank" rel="noopener">Open Marketplace</a>
        <a class="button secondary" href="/data/${company}">Retry access check</a>
      </div>
    </section>`,
    { authenticated: true },
  );
}

function dataPage(company, entity) {
  const report = extractVisitorReport(entity);
  return layout(
    "Sample report",
    `<section>
      <span class="status">Access verified</span>
      <h2>${htmlEscape(report.title)}</h2>
      <p class="lead">A rule lets your company read this data: because it is your own, or because an order for it was completed.</p>
      <div class="metrics">
        <div class="metric wide"><div class="metric-label">${htmlEscape(report.topic)}</div><div class="metric-value">${htmlEscape(report.value)} <small>${htmlEscape(report.unit)}</small></div></div>
        <div class="metric"><div class="metric-label">Reporting period</div><div class="metric-value">${htmlEscape(report.period)}</div></div>
      </div>
      <div class="callout">Is this your company? <a href="/data/${company}/sell">Offer this data in the Marketplace</a>, so that other companies can buy access to it.</div>
    </section>`,
    { authenticated: true },
  );
}

function sellPage(company, { publicBaseUrl, marketplaceUrl }) {
  const { credentials, policy } = visitorAccessRules(company);
  const block = (id, label, value) =>
    `<label for="${id}">${label}</label><textarea id="${id}" readonly spellcheck="false">${htmlEscape(JSON.stringify(value, null, 2))}</textarea>`;
  const offerings = htmlEscape(new URL("/my-offerings", marketplaceUrl));
  return layout(
    "Offer your data",
    `<section class="panel">
      <div class="eyebrow">Visitor company ${company}</div>
      <h2>Offer your data in the Marketplace.</h2>
      <p>Sign in to the Marketplace as visitor company ${company} and open <a href="${offerings}" target="_blank" rel="noopener">My offerings</a>.</p>
      <ol>
        <li><strong>Catalogues → Add new catalogue.</strong> Give it a name and create it. Then choose <strong>Publish</strong> in its menu.</li>
        <li><strong>Products → Add new product specification.</strong> It needs a name, any picture, and both descriptions. Put ${htmlEscape(`${publicBaseUrl}/data/${company}`)} in one of them, so that buyers find the data.</li>
        <li>In the step <strong>Dataspace configuration</strong>, choose <strong>Add dataspace configuration</strong> twice, once for each text below. Pick the type, paste the text, then <strong>Add JSON</strong> and <strong>Save configuration option</strong>.
          ${block("credentials", "Type “Credentials configuration”: who may be let in", credentials)}
          ${block("policy", "Type “Authorization policy”: what they may read", policy)}
        </li>
        <li>Continue to the last step, choose <strong>Save and create product</strong>, then <strong>Validate product specification</strong>.</li>
        <li><strong>Product offers → New product offer.</strong> Pick your product and your catalogue, your catalogue again as the category, and the plan <strong>Free</strong>. The procurement mode decides who lets buyers in: with <strong>Manual</strong> you complete every order yourself, with <strong>Automatic</strong> access opens as soon as somebody orders. Choose <strong>Create offer</strong> and <strong>Confirm &amp; publish</strong>. If the offer is listed as a draft, choose <strong>Publish</strong> in its menu.</li>
        <li>With Manual, when somebody orders: open <strong>Product orders → As Provider</strong>, then the order with the eye icon, and use its green button until the order is <strong>completed</strong>.</li>
      </ol>
      <div class="actions"><a class="button secondary" href="/data/${company}">Open the data</a></div>
    </section>`,
  );
}

function expiredPage(loginPath = "/login") {
  return layout(
    "Session expired",
    `<section class="panel">
      <span class="status denied">Wallet session required</span>
      <h2>Your sign-in session has expired.</h2>
      <p>Present your Wallet credential again to create a fresh, short-lived portal session. Your Marketplace purchase is not affected.</p>
      <div class="actions"><a class="button" href="${loginPath}">Sign in again</a></div>
    </section>`,
  );
}

function unavailablePage(
  message = "The protected energy service is temporarily unavailable.",
  { title = "Energy data could not be loaded.", retryPath = "/dashboard" } = {},
) {
  return layout(
    "Service unavailable",
    `<section class="panel">
      <span class="status error">Temporary service error</span>
      <h2>${title}</h2>
      <p>${htmlEscape(message)}</p>
      <div class="actions">
        <a class="button" href="${retryPath}">Try again</a>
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

export async function loadProtectedReport(config, accessToken, address = config.protectedApiUrl) {
  const target = new URL(address);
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

  // The sample data of a visitor company, read with the token of whoever is signed in. Every answer
  // but the data itself is the gateway's decision; this page only words it.
  async function showVisitorData(response, { company, session, sessionId }) {
    const pageOptions = { title: "This data could not be loaded.", retryPath: `/data/${company}` };
    if (!session?.accessToken) {
      sendHtml(response, 401, dataSignInPage(company));
      return;
    }
    let status = 503;
    let entity;
    try {
      const address = config.visitorDataUrl.replaceAll("{n}", company);
      const apiResponse = await protectedRequestImpl(config, session.accessToken, address);
      status = apiResponse.status;
      if (status === 200) entity = await apiResponse.json();
    } catch {
      logger("visitor_data_unavailable", { company, reason: status === 200 ? "invalid_response" : "network" });
      sendHtml(response, status === 200 ? 502 : 503, unavailablePage("The data service did not answer as expected.", pageOptions));
      return;
    }
    if (status === 200) {
      logger("visitor_data_granted", { company });
      sendHtml(response, 200, dataPage(company, entity));
    } else if (status === 403) {
      logger("visitor_data_denied", { company });
      sendHtml(response, 403, dataDeniedPage(company, config.marketplaceUrl));
    } else if (status === 401) {
      sessions.delete(sessionId);
      logger("visitor_data_rejected", { company, reason: "token_expired" });
      sendHtml(response, 401, expiredPage(`/login?next=/data/${company}`), { "Set-Cookie": expiredSessionCookie() });
    } else if (status === 404) {
      logger("visitor_data_unavailable", { company, reason: "missing" });
      sendHtml(response, 404, unavailablePage(`There is no data of visitor company ${company}.`, pageOptions));
    } else {
      logger("visitor_data_unavailable", { company, reason: "upstream_status", status });
      sendHtml(response, status >= 500 ? 503 : 502, unavailablePage("The data service could not complete the request.", pageOptions));
    }
  }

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
        // only this portal's own data pages: the address must not decide where a sign-in ends
        const next = url.searchParams.get("next") ?? "";
        const returnTo = DATA_PATH.test(next) ? next : "/dashboard";
        sessions.create(newSessionId, { state, returnTo, accessToken: undefined });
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
          redirect(response, session.returnTo);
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

      if (request.method === "GET" && url.pathname === "/data") {
        const company = url.searchParams.get("company")?.trim();
        if (COMPANY_NUMBER.test(company ?? "")) {
          redirect(response, `/data/${company}`);
          return;
        }
        sendHtml(response, company === undefined ? 200 : 400, dataHomePage(company));
        return;
      }

      const [, company, sell] = DATA_PATH.exec(url.pathname) ?? [];
      if (request.method === "GET" && company) {
        if (sell) {
          sendHtml(response, 200, sellPage(company, config));
        } else {
          await showVisitorData(response, { company, session, sessionId });
        }
        return;
      }

      if (request.method === "POST" && url.pathname === "/logout") {
        sessions.delete(sessionId);
        logger("portal_logout");
        redirect(response, "/", { "Set-Cookie": expiredSessionCookie() });
        return;
      }

      if (company || ["/", "/login", "/auth/callback", "/dashboard", "/data", "/logout", "/health"].includes(url.pathname)) {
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
