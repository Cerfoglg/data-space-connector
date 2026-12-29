// A company in Keycloak: its realm, its key and its people.
import { createHash, createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";

const CREDENTIAL = "legal-person-credential";
const KEY_PROVIDER = "org.keycloak.keys.KeyProvider";
const ROLE = "READER";

/** A key and its certificate as Keycloak stores them, with the id Keycloak will give the key. */
export function signingKeyOf(privateKeyPem, certificatePem) {
  const privateKey = createPrivateKey(privateKeyPem);
  const publicDer = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  return {
    id: createHash("sha256").update(publicDer).digest("base64url"),
    private: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    public: publicDer.toString("base64"),
    // the first certificate of the chain, which is the key's own
    certificate: new X509Certificate(certificatePem).raw.toString("base64"),
  };
}

function userOf({ name, email, password }, providerDid) {
  const [firstName, ...others] = name.split(/\s+/);
  return {
    username: email,
    email,
    emailVerified: true,
    enabled: true,
    firstName,
    // Keycloak interrupts the sign-in of people without a last name
    lastName: others.join(" ") || "Tester",
    credentials: [{ type: "password", value: password, temporary: false }],
    clientRoles: { [providerDid]: [ROLE] },
    verifiableCredentials: [{ credentialScopeName: CREDENTIAL }],
  };
}

// A template holds the ids of the objects it was once made from. Two realms cannot share them.
function withoutIds(value) {
  if (Array.isArray(value)) return value.map(withoutIds);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== "id").map(([name, inner]) => [name, withoutIds(inner)]));
}

/** The realm of a company, made from the template that the chart of the companies renders. */
export function realmOf(template, { id, name, people }, key, providerDid) {
  const realm = withoutIds(JSON.parse(JSON.stringify(template).replaceAll("company-template", id)));
  realm.displayName = name;
  delete realm.displayNameHtml;
  realm.bruteForceProtected = true;

  const scope = realm.clientScopes.find((candidate) => candidate.name === CREDENTIAL);
  scope.attributes["vc.signing_key_id"] = key.id;
  scope.protocolMappers.find((mapper) => mapper.name === "companyName-mapper").config.staticValue = name;

  // the template's key is a file that does not exist here
  const keys = realm.components[KEY_PROVIDER].filter(({ providerId }) => providerId !== "java-keystore");
  realm.components[KEY_PROVIDER] = [
    ...keys,
    {
      name: "signing-key",
      providerId: "ecdsa-generated",
      subComponents: {},
      config: {
        priority: ["100"],
        enabled: ["true"],
        active: ["true"],
        ecdsaEllipticCurveKey: ["P-256"],
        ecGenerateCertificate: ["true"],
        ecdsaPrivateKey: [key.private],
        ecdsaPublicKey: [key.public],
        certificate: [key.certificate],
      },
    },
  ];
  realm.users = people.map((person) => userOf(person, providerDid));
  return realm;
}

export function createKeycloak({ call, baseUrl, readPassword, providerDid, now = Date.now }) {
  let session = { until: 0 };

  async function admin(what, path, options) {
    if (session.until <= now()) {
      const { body } = await call("Keycloak sign-in", `${baseUrl}/realms/master/protocol/openid-connect/token`, {
        method: "POST",
        form: { grant_type: "password", client_id: "admin-cli", username: "keycloak-admin", password: await readPassword() },
      });
      // the token is good for a minute
      session = { token: body.access_token, until: now() + 40_000 };
    }
    return call(what, `${baseUrl}/admin/realms${path}`, { ...options, token: session.token });
  }

  return {
    async createRealm(realm) {
      await admin("Creating the company's sign-in", "", { method: "POST", json: realm, expected: [201] });
    },
    async hasRealm(id) {
      return (await admin("Looking up the company's sign-in", `/${id}`, { expected: [200, 404] })).status === 200;
    },
    async removeRealm(id) {
      await admin("Removing the company's sign-in", `/${id}`, { method: "DELETE", expected: [204, 404] });
    },
    /** Adds somebody to an existing company, unless they are already there. */
    async addPerson(id, person) {
      const { clientRoles, verifiableCredentials, ...user } = userOf(person, providerDid);
      const find = async () => (await admin("Looking up a person", `/${id}/users?exact=true&username=${encodeURIComponent(person.email)}`)).body[0];
      if (await find()) return;
      await admin("Adding a person", `/${id}/users`, { method: "POST", json: user, expected: [201] });
      const { id: userId } = await find();
      const [client] = (await admin("Looking up the roles", `/${id}/clients?clientId=${encodeURIComponent(providerDid)}`)).body;
      const roles = (await admin("Looking up the roles", `/${id}/clients/${client.id}/roles`)).body.filter(({ name }) => clientRoles[providerDid].includes(name));
      await admin("Giving a person their role", `/${id}/users/${userId}/role-mappings/clients/${client.id}`, { method: "POST", json: roles, expected: [204] });
      for (const credential of verifiableCredentials) {
        await admin("Giving a person their credential", `/${id}/users/${userId}/vc/credentials`, { method: "POST", json: credential, expected: [200, 201, 204] });
      }
    },
  };
}
