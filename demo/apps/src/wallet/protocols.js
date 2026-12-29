// The holder's side of the two protocols a wallet app speaks: OID4VCI, to fetch a credential from
// Keycloak, and OID4VP, to present it to a verifier. Nothing here knows about pages or sessions.
import { createHash, generateKeyPairSync, sign } from "node:crypto";

import { opaque, PageError } from "../shared/web.js";

const TIMEOUT_MS = 10_000;
const SD_JWT_FORMATS = ["dc+sd-jwt", "vc+sd-jwt"];
// claims of the container itself; everything else in the payload describes the person
const TECHNICAL_CLAIMS = new Set(["iss", "iat", "nbf", "exp", "cnf", "vct", "status", "jti", "id", "sub", "_sd", "_sd_alg", "@context", "type"]);

const base64url = (value) => Buffer.from(value).toString("base64url");
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");
const seconds = (now) => Math.floor(now() / 1000);

function payloadOf(jwt) {
  return JSON.parse(Buffer.from(String(jwt).split(".")[1] ?? "", "base64url").toString("utf8"));
}

function signJwt(key, header, payload) {
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/** The reason a service gives, for the log. Its error codes and descriptions hold no secrets. */
async function refusalOf(response) {
  const { error, error_description: description } = await response.json().catch(() => ({}));
  return error && new Error([error, description].filter(Boolean).join(": ").slice(0, 300));
}

function createHolderKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { kty, crv, x, y } = publicKey.export({ format: "jwk" });
  return { privateKey, jwk: { kty, crv, x, y } };
}

export function parseSdJwt(credential) {
  const [jwt, ...rest] = credential.split("~");
  const disclosures = rest.filter(Boolean).map((encoded) => {
    const parts = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    // [salt, name, value]; the disclosure of an array element has no name and is never asked for
    return parts.length === 3 ? { encoded, name: parts[1], value: parts[2] } : { encoded };
  });
  return { jwt, payload: payloadOf(jwt), disclosures };
}

/**
 * What presenting the credential for a DCQL query shows, and what stays private: an SD-JWT lets its
 * holder leave claims out. Undefined when the query cannot be answered with this credential.
 */
export function selectForQuery(credential, dcqlQuery) {
  const { jwt, payload, disclosures } = parseSdJwt(credential);
  const query = (dcqlQuery?.credentials ?? []).find(
    ({ format, meta }) => SD_JWT_FORMATS.includes(format) && (meta?.vct_values ?? []).includes(payload.vct),
  );
  if (!query) return undefined;

  const requested = new Set((query.claims ?? []).map(({ path }) => path?.[0]));
  const named = disclosures.filter(({ name }) => name !== undefined);
  const disclosed = named.filter(({ name }) => requested.has(name));
  const shared = Object.fromEntries([
    ...Object.entries(payload).filter(([name]) => !TECHNICAL_CLAIMS.has(name)),
    ...disclosed.map(({ name, value }) => [name, value]),
  ]);
  if ([...requested].some((name) => !(name in shared) && !(name in payload))) return undefined;

  return {
    queryId: query.id,
    type: payload.vct,
    shared,
    kept: named.map(({ name }) => name).filter((name) => !requested.has(name) && !TECHNICAL_CLAIMS.has(name)),
    presentation: `${[jwt, ...disclosed.map(({ encoded }) => encoded)].join("~")}~`,
  };
}

export function createWallet({ callbackUrl, fetchImpl = globalThis.fetch, now = Date.now }) {
  async function call(what, url, { expected = 200, ...options } = {}) {
    let response;
    try {
      response = await fetchImpl(url, { redirect: "manual", ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (cause) {
      throw new PageError(`${what}_unreachable`, { status: 502, title: "The sign-in is not available", message: "A service it needs did not answer. Try again in a moment.", cause });
    }
    if (response.status !== expected) {
      throw new PageError(`${what}_http_${response.status}`, { status: 502, title: "The sign-in stopped", message: "A service it needs refused the request. Start again from the page you came from.", cause: await refusalOf(response) });
    }
    return response;
  }
  const callJson = async (what, url, options) => (await call(what, url, options)).json();
  const post = (body, headers) => ({ method: "POST", body, ...(headers && { headers }) });

  async function metadataOf(issuer) {
    const realm = new URL(issuer.realmUrl);
    // OID4VCI puts the well-known segment in front of the issuer's path
    const [oidc, vci] = await Promise.all([
      callJson("oidc_metadata", `${issuer.realmUrl}/.well-known/openid-configuration`),
      callJson("issuer_metadata", `${realm.origin}/.well-known/openid-credential-issuer${realm.pathname}`),
    ]);
    return { oidc, vci, scope: vci.credential_configurations_supported[issuer.credential].scope };
  }

  return {
    /** Where to send the browser to sign in, and what to keep until it is back. */
    async startSignIn(issuer, email) {
      const { oidc, scope } = await metadataOf(issuer);
      const state = opaque();
      const codeVerifier = opaque();
      const url = new URL(oidc.authorization_endpoint);
      url.search = new URLSearchParams({
        client_id: issuer.clientId,
        response_type: "code",
        redirect_uri: callbackUrl,
        scope: `openid ${scope}`,
        state,
        code_challenge: sha256(codeVerifier),
        code_challenge_method: "S256",
        login_hint: email,
      });
      return { url: url.toString(), state, codeVerifier };
    },

    /** Trades the code of a sign-in for a credential, bound to a key only this wallet session has. */
    async receiveCredential(issuer, code, codeVerifier) {
      const { oidc, vci } = await metadataOf(issuer);
      const tokens = await callJson("token", oidc.token_endpoint, post(new URLSearchParams({
        grant_type: "authorization_code", client_id: issuer.clientId, redirect_uri: callbackUrl, code, code_verifier: codeVerifier,
      })));
      const { c_nonce: nonce } = await callJson("nonce", vci.nonce_endpoint, post());
      const key = createHolderKey();
      const proof = signJwt(key, { typ: "openid4vci-proof+jwt", alg: "ES256", jwk: key.jwk }, { aud: vci.credential_issuer, iat: seconds(now), nonce });
      const [identifier] = (tokens.authorization_details ?? []).flatMap((detail) => detail.credential_identifiers ?? []);
      const issued = await callJson("credential", vci.credential_endpoint, post(
        JSON.stringify({ ...(identifier ? { credential_identifier: identifier } : { credential_configuration_id: issuer.credential }), proofs: { jwt: [proof] } }),
        { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
      ));
      // The sign-in at Keycloak has served its purpose. Ending it here means that the next person at
      // this browser is asked for a password, instead of being taken for this one.
      await call("sign_out", oidc.end_session_endpoint, {
        expected: 204,
        ...post(new URLSearchParams({ client_id: issuer.clientId, refresh_token: tokens.refresh_token ?? "" })),
      }).catch(() => {});

      const credential = issued.credentials?.[0]?.credential;
      if (typeof credential !== "string") throw new PageError("credential_missing", { title: "There is no credential for this account", message: "The password was right, but the company issued nothing. Tell the person who gave you the account." });
      const { payload, disclosures } = parseSdJwt(credential);
      const claims = { ...payload, ...Object.fromEntries(disclosures.map(({ name, value }) => [name, value])) };
      return { credential, key, claims, expiresAt: payload.exp ? payload.exp * 1000 : Number.POSITIVE_INFINITY };
    },

    /**
     * Opens a login at the app's verifier with the app's own parameters, and reads what it asks for.
     * A login lives for 30 seconds, so this runs after the person signed in, never before.
     */
    async openLogin(app, parameters) {
      const response = await call("login", `${app.verifier.internalUrl}/api/v1/authorization?${new URLSearchParams(parameters)}`, { expected: 302 });
      const walletLink = new URL(response.headers.get("location") ?? "", app.verifier.publicUrl);
      const requestUri = walletLink.searchParams.get("request_uri");
      const request = walletLink.protocol === "openid4vp:" && requestUri
        ? payloadOf(await (await call("presentation_request", within(app, requestUri))).text())
        : undefined;
      if (!request?.response_uri) throw new PageError("login_type", { status: 502, title: "The sign-in stopped", message: "The verifier answered with something this wallet does not understand." });
      return { query: request.dcql_query, clientId: request.client_id, nonce: request.nonce, state: request.state, responseUri: within(app, request.response_uri) };
    },

    /** Presents the credential and returns where the app expects the browser, with its login code. */
    async present(app, login, selection, key) {
      const binding = signJwt(key, { typ: "kb+jwt", alg: "ES256" }, { iat: seconds(now), aud: login.clientId, nonce: login.nonce, sd_hash: sha256(selection.presentation) });
      const response = await call("presentation", login.responseUri, {
        expected: 302,
        ...post(new URLSearchParams({ state: login.state, vp_token: JSON.stringify({ [selection.queryId]: [selection.presentation + binding] }) })),
      });
      const target = new URL(response.headers.get("location") ?? "", app.verifier.publicUrl);
      if (target.origin + target.pathname !== app.callbackUrl) {
        throw new PageError("unexpected_callback", { status: 502, title: "The sign-in stopped", message: "It was about to continue on a page this wallet does not know." });
      }
      return target.toString();
    },
  };
}

// A verifier names itself by its public address or by the one it was called with. Only its own paths
// are called, and always inside the cluster, so a request cannot point the wallet anywhere else.
function within({ verifier }, address) {
  const url = new URL(address, verifier.internalUrl);
  if (![verifier.publicUrl, verifier.internalUrl].some((known) => new URL(known).host === url.host)) {
    throw new PageError("unexpected_verifier", { status: 502, title: "The sign-in stopped", message: "The request came from a verifier this wallet does not know." });
  }
  return verifier.internalUrl + url.pathname + url.search;
}
