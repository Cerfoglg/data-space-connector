// The wallet's side of the two protocols a phone wallet speaks: OID4VCI, to fetch a credential from
// Keycloak, and OID4VP, to present it to the verifier. Nothing here knows about pages or sessions.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const SD_JWT_FORMATS = ["dc+sd-jwt", "vc+sd-jwt"];
// claims of the SD-JWT container itself; everything else in the payload describes the person
const TECHNICAL_CLAIMS = new Set([
  "iss", "iat", "nbf", "exp", "cnf", "vct", "status", "jti", "id", "sub", "_sd", "_sd_alg", "@context", "type",
]);

/** A failure with a message that is safe to show to the person signing in. */
export class WalletError extends Error {
  constructor(reason, message, options) {
    super(message, options);
    this.reason = reason;
  }
}

const base64url = (value) => Buffer.from(value).toString("base64url");
const sha256 = (value) => createHash("sha256").update(value).digest("base64url");

function decodeJwtPayload(jwt) {
  return JSON.parse(Buffer.from(String(jwt).split(".")[1] ?? "", "base64url").toString("utf8"));
}

function signJwt(key, header, payload) {
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = sign("sha256", Buffer.from(input), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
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
    // [salt, name, value]; an array element's disclosure has no name and is never asked for by name
    return parts.length === 3 ? { encoded, name: parts[1], value: parts[2] } : { encoded };
  });
  return { jwt, payload: decodeJwtPayload(jwt), disclosures };
}

/**
 * What presenting the credential for a DCQL query reveals: the claims that are always visible, and
 * those the query asks for. Undefined when the query cannot be answered with this credential.
 */
export function selectForQuery(credential, dcqlQuery) {
  const { jwt, payload, disclosures } = parseSdJwt(credential);
  const query = (dcqlQuery?.credentials ?? []).find(
    (candidate) =>
      SD_JWT_FORMATS.includes(candidate.format) && (candidate.meta?.vct_values ?? []).includes(payload.vct),
  );
  if (!query) return undefined;

  const requested = new Set((query.claims ?? []).map((claim) => claim.path?.[0]));
  const disclosed = disclosures.filter(({ name }) => name !== undefined && requested.has(name));
  const claims = Object.fromEntries([
    ...Object.entries(payload).filter(([name]) => !TECHNICAL_CLAIMS.has(name)),
    ...disclosed.map(({ name, value }) => [name, value]),
  ]);
  if ([...requested].some((name) => !(name in claims) && !(name in payload))) return undefined;

  return {
    queryId: query.id,
    type: payload.vct,
    claims,
    presentation: `${[jwt, ...disclosed.map(({ encoded }) => encoded)].join("~")}~`,
  };
}

export function createWallet({ config, fetchImpl = globalThis.fetch, now = Date.now, randomBytesImpl = randomBytes }) {
  const opaque = () => randomBytesImpl(32).toString("base64url");

  async function call(what, url, { expected = 200, ...options } = {}) {
    let response;
    try {
      response = await fetchImpl(url, {
        redirect: "manual",
        ...options,
        signal: AbortSignal.timeout(config.fetchTimeoutMs),
      });
    } catch (cause) {
      throw new WalletError(`${what}_unreachable`, "A service this sign-in needs did not answer. Try again in a moment.", { cause });
    }
    if (response.status !== expected) {
      const { error } = await response.json().catch(() => ({}));
      // Keycloak's answer for an account whose "Verifiable credentials" tab lacks the credential
      if (error === "invalid_authorization_details") {
        throw new WalletError("credential_not_assigned", "Your password is right, but this account has no credential for this demo yet. Ask the person who created the account to add it.");
      }
      throw new WalletError(`${what}_http_${response.status}`, "A service this sign-in needs refused the request. Start again from the page you came from.");
    }
    return response;
  }

  const callJson = async (what, url, options) => (await call(what, url, options)).json();

  async function issuerMetadata(issuer) {
    const realm = new URL(issuer.realmUrl);
    // OID4VCI puts the well-known segment in front of the issuer's path
    const [oidc, credentials] = await Promise.all([
      callJson("oidc_metadata", `${issuer.realmUrl}/.well-known/openid-configuration`),
      callJson("issuer_metadata", `${realm.origin}/.well-known/openid-credential-issuer${realm.pathname}`),
    ]);
    const credential = credentials.credential_configurations_supported?.[issuer.credential];
    if (!credential) {
      throw new WalletError("credential_not_offered", `${issuer.title} does not issue the credential this wallet asks for.`);
    }
    return { oidc, credentials, scope: credential.scope };
  }

  return {
    /**
     * Where to send the browser, and what to keep until it is back. Keycloak refuses the whole sign-in
     * of an account without the credential and does not say whose account that was, so the credential is
     * only asked for once the person is known. They notice nothing of that second visit.
     */
    async startSignIn(issuer, email, { withCredential = false } = {}) {
      const { oidc, scope } = await issuerMetadata(issuer);
      const state = opaque();
      const codeVerifier = opaque();
      const url = new URL(oidc.authorization_endpoint);
      url.search = new URLSearchParams({
        client_id: issuer.clientId,
        response_type: "code",
        redirect_uri: `${config.publicBaseUrl}/callback`,
        scope: withCredential ? `openid ${scope}` : "openid",
        state,
        code_challenge: sha256(codeVerifier),
        code_challenge_method: "S256",
        login_hint: email,
      });
      return { url: url.toString(), state, codeVerifier };
    },

    /** Redeems the code Keycloak sent the browser back with, and tells who it signed in. */
    async finishSignIn(issuer, code, codeVerifier) {
      const { oidc } = await issuerMetadata(issuer);
      const tokens = await callJson("issuer_token", oidc.token_endpoint, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: issuer.clientId,
          redirect_uri: `${config.publicBaseUrl}/callback`,
          code,
          code_verifier: codeVerifier,
        }),
      });
      return { tokens, email: decodeJwtPayload(tokens.id_token).email?.toLowerCase() };
    },

    /** Trades the sign-in for a credential bound to a key that only this wallet session has. */
    async receiveCredential(issuer, tokens) {
      const { credentials } = await issuerMetadata(issuer);
      const { c_nonce: nonce } = await callJson("credential_nonce", credentials.nonce_endpoint, { method: "POST" });
      const key = createHolderKey();
      const proof = signJwt(
        key,
        { typ: "openid4vci-proof+jwt", alg: "ES256", jwk: key.jwk },
        { aud: credentials.credential_issuer, iat: Math.floor(now() / 1000), nonce },
      );
      const identifier = (tokens.authorization_details ?? []).flatMap((detail) => detail.credential_identifiers ?? [])[0];
      const issued = await callJson("credential", credentials.credential_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
        body: JSON.stringify({
          ...(identifier ? { credential_identifier: identifier } : { credential_configuration_id: issuer.credential }),
          proofs: { jwt: [proof] },
        }),
      });

      const credential = issued.credentials?.[0]?.credential;
      if (typeof credential !== "string") {
        throw new WalletError("credential_missing", "The sign-in worked, but no credential was issued for this account.");
      }
      const { payload } = parseSdJwt(credential);
      return {
        credential,
        key,
        idToken: tokens.id_token,
        expiresAt: payload.exp ? payload.exp * 1000 : Number.POSITIVE_INFINITY,
      };
    },

    /** Ends the Keycloak session too, so that the next sign-in asks for a password again. */
    async signOutUrl(issuer, idToken, state) {
      const { oidc } = await issuerMetadata(issuer);
      const url = new URL(oidc.end_session_endpoint);
      url.search = new URLSearchParams({
        client_id: issuer.clientId,
        ...(idToken ? { id_token_hint: idToken } : {}),
        post_logout_redirect_uri: `${config.publicBaseUrl}/signed-out`,
        state,
      });
      return url.toString();
    },

    /**
     * Opens a same-device login at the verifier for the app's own login parameters and reads what it
     * asks for. A login lives for 30 seconds, so this runs after the person signed in, never before.
     */
    async openLogin(relyingParty, parameters) {
      const response = await call(
        "verifier_login",
        `${config.verifierInternalUrl}/api/v1/authorization?${new URLSearchParams(parameters)}`,
        { expected: 302 },
      );
      const walletLink = new URL(response.headers.get("location") ?? "", config.verifierPublicUrl);
      const requestUri = walletLink.searchParams.get("request_uri");
      if (walletLink.protocol !== "openid4vp:" || !requestUri) {
        throw new WalletError("verifier_login_type", `${relyingParty.name} does not accept a sign-in from this wallet.`);
      }
      const request = decodeJwtPayload(await (await call("presentation_request", atVerifier(requestUri))).text());
      return {
        dcqlQuery: request.dcql_query,
        clientId: request.client_id,
        nonce: request.nonce,
        state: request.state,
        responseUri: atVerifier(request.response_uri),
      };
    },

    /** Presents the credential and returns where the app expects the browser, with its login code. */
    async present(relyingParty, login, selection, key) {
      const keyBinding = signJwt(
        key,
        { typ: "kb+jwt", alg: "ES256" },
        {
          iat: Math.floor(now() / 1000),
          aud: login.clientId,
          nonce: login.nonce,
          sd_hash: sha256(selection.presentation),
        },
      );
      const response = await call("presentation", login.responseUri, {
        method: "POST",
        expected: 302,
        body: new URLSearchParams({
          state: login.state,
          vp_token: JSON.stringify({ [selection.queryId]: [selection.presentation + keyBinding] }),
        }),
      });
      const target = new URL(response.headers.get("location") ?? "", config.verifierPublicUrl);
      if (target.origin + target.pathname !== relyingParty.callbackUrl) {
        throw new WalletError("unexpected_callback", "The sign-in was about to continue on a page this wallet does not know, so it stopped.");
      }
      return target.toString();
    },
  };

  // The verifier names itself by its public address, or by the one it was called with. Only its own
  // paths are ever called, and always in-cluster, so a request cannot point the wallet elsewhere.
  function atVerifier(address) {
    const url = new URL(address, config.verifierInternalUrl);
    const known = [config.verifierPublicUrl, config.verifierInternalUrl].map((origin) => new URL(origin).host);
    if (!known.includes(url.host)) {
      throw new WalletError("unexpected_verifier", "The sign-in request did not come from the verifier this wallet trusts.");
    }
    return config.verifierInternalUrl + url.pathname + url.search;
  }
}
