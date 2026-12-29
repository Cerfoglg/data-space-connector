// Adds and removes test companies. Every step can be repeated, so a command that stopped halfway is
// simply run again.
import { randomInt } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";

import { companyIdOf, dataPathOf, emailOf } from "../shared/companies.js";
import { ordersRule, ownDataRule, rulePrefixOf } from "../shared/rules.js";
import { realmOf, signingKeyOf } from "./keycloak.js";
import { readingsOf } from "./readings.js";

const DEMO = "demo"; // the namespace of the demo's own services
const COMPANIES = "companies"; // the namespace of the companies' Keycloak
const LABEL = "data-space-demo/company";
const DEFAULT_PERSON = "Alex Tester";

// what the first visitor finds: somebody who sells, and somebody to sell to
const READY_MADE = {
  seller: "Sample Wind Farm",
  buyer: "Sample City",
  offer: {
    product: "Wind farm energy readings",
    description: "Energy and temperature readings of six sites, updated every hour. Free of charge. Your order is accepted automatically.",
    picture: "/wind-farm.svg",
    category: "Energy",
  },
};

/** Easy to read out and to type: no characters that look alike. */
export function createPassword() {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const block = () => Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join("");
  return [block(), block(), block()].join("-");
}

export function createManager({ addresses, services, cluster, keycloak, marketplace, call, report = () => {}, waitMs = 1_000 }) {
  const keyName = (id) => `company-${id}`;

  // ---- the hand-out: who can sign in, kept in a Secret of the demo

  const read = (secret) => JSON.parse(Buffer.from(secret.data["company.json"], "base64").toString("utf8"));

  async function find(id) {
    const secret = await cluster.get("Secret", DEMO, keyName(id));
    return secret && read(secret);
  }

  async function save(company) {
    await cluster.apply({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: keyName(company.id), namespace: DEMO, labels: { [LABEL]: company.id } },
      stringData: { "company.json": JSON.stringify(company) },
    });
  }

  // ---- the steps

  /** Keycloak signs credentials only with a certified key, so the cluster's authority certifies one. */
  async function keyOf(id) {
    const name = keyName(id);
    const host = `${id}.${new URL(addresses.companies).hostname}`;
    await cluster.apply({
      apiVersion: "cert-manager.io/v1",
      kind: "Certificate",
      metadata: { name, namespace: COMPANIES, labels: { [LABEL]: id } },
      spec: {
        secretName: name,
        secretTemplate: { labels: { [LABEL]: id } },
        commonName: host.length <= 64 ? host : id,
        dnsNames: [host],
        // Keycloak keeps a copy that nobody renews
        duration: "87600h",
        privateKey: { algorithm: "ECDSA", size: 256, encoding: "PKCS8", rotationPolicy: "Never" },
        issuerRef: { name: "demo-keys", kind: "ClusterIssuer" },
      },
    });
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const data = (await cluster.get("Secret", COMPANIES, name))?.data ?? {};
      if (data["tls.key"] && data["tls.crt"]) return signingKeyOf(Buffer.from(data["tls.key"], "base64"), Buffer.from(data["tls.crt"], "base64"));
      await pause(waitMs);
    }
    throw new Error("cert-manager did not issue a key for the company within a minute.");
  }

  async function template() {
    const configMap = await cluster.get("ConfigMap", COMPANIES, "company-template-realm");
    if (!configMap) throw new Error("The realm template is missing. Has the release \"companies\" been installed?");
    return JSON.parse(configMap.data["company-template-realm.json"]);
  }

  /** Publishes the sign-in of this one company. Nothing else of Keycloak can be reached from outside. */
  async function publishSignIn(id) {
    const host = new URL(addresses.companies).hostname;
    const backend = { service: { name: "companies-keycloak", port: { number: 8080 } } };
    await cluster.apply({
      apiVersion: "networking.k8s.io/v1",
      kind: "Ingress",
      metadata: { name: keyName(id), namespace: COMPANIES, labels: { [LABEL]: id } },
      spec: {
        ingressClassName: "traefik",
        tls: [{ hosts: [host], secretName: "companies-tls" }],
        rules: [{
          host,
          http: {
            paths: [
              // the slash at the end matters: without it, a company "m" would publish the realm "master"
              { path: `/realms/${id}/`, pathType: "Prefix", backend },
              { path: `/.well-known/openid-credential-issuer/realms/${id}`, pathType: "Exact", backend },
            ],
          },
        }],
      },
    });
  }

  /** Asks a public address of the company until it answers as it should. New ones take a moment. */
  async function waitFor(what, path, isRight = () => true) {
    const url = addresses.companies + path;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const { status, body } = await call(`Reading ${what}`, url, { expected: [200, 404, 500] });
      if (status === 200 && isRight(body)) return;
      await pause(waitMs);
    }
    throw new Error(`${url} does not show ${what}.`);
  }

  async function join(did) {
    await call("Entering a participant at the trust anchor", `${services.trustAnchor}/issuer`, { method: "POST", json: { did, credentials: [] }, expected: [201, 409] });
  }

  async function rules() {
    // the list comes in pages, which start at 0
    const all = [];
    for (let page = 0; ; page += 1) {
      const { body } = await call("Reading the access rules", `${services.policies}/policy?page=${page}&pageSize=100`);
      all.push(...body);
      if (body.length < 100) return all;
    }
  }

  async function addRule(rule) {
    const uid = rule["odrl:uid"];
    if ((await rules()).some((existing) => existing["odrl:uid"] === uid)) return;
    await call("Adding an access rule", `${services.policies}/policy`, { method: "POST", json: rule, expected: [200, 201] });
  }

  /** The rules about the company's data, and the ones that let it read the data of others. */
  async function removeRules(id) {
    const did = addresses.companyDid(id);
    const concerned = (await rules()).filter((rule) => rule["odrl:uid"].startsWith(rulePrefixOf(id, addresses)) || rule.odrl.includes(`"${did}"`));
    for (const rule of concerned) {
      await call("Removing an access rule", `${services.policies}/policy/${rule.id}`, { method: "DELETE", expected: [200, 204, 404] });
    }
  }

  async function addOne(name, people) {
    const id = companyIdOf(name);
    const saved = await find(id);
    // a former company of this name may have left a contract, if it was removed right after an order
    if (!saved) await removeRules(id);
    const company = saved ?? { id, name, people: [] };
    const wanted = people.length > 0 ? people : saved ? [] : [DEFAULT_PERSON];
    for (const person of wanted) {
      const email = emailOf(person, id);
      if (!company.people.some((known) => known.email === email)) company.people.push({ name: person, email, password: createPassword() });
    }
    // first, so that no password is lost when a later step fails
    await save(company);

    report(`${company.name}: identity and sign-in`);
    const key = await keyOf(id);
    if (await keycloak.hasRealm(id)) {
      for (const person of company.people) await keycloak.addPerson(id, person);
    } else {
      await keycloak.createRealm(realmOf(await template(), company, key, addresses.providerDid));
    }
    await publishSignIn(id);
    await waitFor("the company's sign-in", `/.well-known/openid-credential-issuer/realms/${id}`);
    // what everybody else checks a credential of this company against
    const keyId = `${addresses.companyDid(id)}#${key.id}`;
    await waitFor("the company's key", `/${id}/did.json`, ({ verificationMethod = [] }) => verificationMethod.some((method) => method.id === keyId));

    report(`${company.name}: trust anchor and marketplace`);
    await join(addresses.companyDid(id));
    await marketplace.register(company);

    report(`${company.name}: data`);
    await call("Storing the company's data", `${services.dataService}/ngsi-ld/v1/entityOperations/upsert`, { method: "POST", json: readingsOf(id), expected: [201, 204] });
    await addRule(ownDataRule(id, addresses));
    return company;
  }

  return {
    async add(names, people = []) {
      // a mistake in the last name should not leave the first ones half done
      const ids = names.map(companyIdOf);
      for (const id of ids) for (const person of people) emailOf(person, id);
      const companies = [];
      for (const name of names) companies.push(await addOne(name, people));
      return companies;
    },

    async list() {
      return (await cluster.list("Secret", DEMO, LABEL)).map(read).sort((a, b) => a.name.localeCompare(b.name));
    },

    async show(name) {
      const company = await find(companyIdOf(name));
      if (!company) throw new Error(`There is no company "${name}".`);
      return company;
    },

    /** Ends everything the company can do. What others ordered from it stays in their history. */
    async remove(name) {
      const { id, ...company } = await this.show(name);
      const did = addresses.companyDid(id);
      report(`${company.name}: offers and sign-in`);
      await marketplace.close({ id });
      await cluster.remove("Ingress", COMPANIES, keyName(id));
      await keycloak.removeRealm(id);

      report(`${company.name}: trust and access rules`);
      for (const registry of [services.trustAnchor, services.trustedIssuers]) {
        await call("Removing a participant", `${registry}/issuer/${encodeURIComponent(did)}`, { method: "DELETE", expected: [204, 404] });
      }
      await removeRules(id);

      report(`${company.name}: data`);
      const { body: entities } = await call("Reading the company's data", services.dataService + dataPathOf(id));
      if (entities.length > 0) {
        await call("Deleting the company's data", `${services.dataService}/ngsi-ld/v1/entityOperations/delete`, { method: "POST", json: entities.map((entity) => entity.id), expected: [200, 204] });
      }
      await cluster.remove("Certificate", COMPANIES, keyName(id));
      await cluster.remove("Secret", COMPANIES, keyName(id));
      await cluster.remove("Secret", DEMO, keyName(id));
      return { id, ...company };
    },

    /**
     * Completed orders that opened nothing, because their rule is missing. Orders from before one of the
     * companies was added do not count: whoever comes back starts without the old contracts.
     */
    async ordersWithoutRule() {
      const orders = await marketplace.completedOrders();
      const uids = (await rules()).map((rule) => rule["odrl:uid"]);
      const companies = await cluster.list("Secret", DEMO, LABEL);
      const since = new Map(companies.map(({ metadata }) => [addresses.companyDid(metadata.labels[LABEL]), Date.parse(metadata.creationTimestamp)]));
      return orders.filter(({ id, orderDate, relatedParty = [] }) => !uids.some((uid) => uid.endsWith(id)) && relatedParty.every(({ name }) => since.get(name) <= Date.parse(orderDate)));
    },

    /** What has to be in place once, before the first company. */
    async prepare() {
      report("Marketplace: categories");
      await marketplace.prepare();
      await marketplace.removeDoubles();
      report("Marketplace and provider: trust anchor and access rules");
      await join(addresses.marketplaceDid);
      await join(addresses.providerDid);
      // the marketplace may report orders to the connector
      await addRule(ordersRule(addresses));
    },

    async addReadyMade() {
      const [seller, buyer] = await this.add([READY_MADE.seller, READY_MADE.buyer]);
      report(`${seller.name}: offer at the marketplace`);
      if (!(await marketplace.offerOf(seller, READY_MADE.offer.product))) await marketplace.publish(seller, READY_MADE.offer);
      return [seller, buyer];
    },

    async readyMade() {
      const seller = await find(companyIdOf(READY_MADE.seller));
      const offer = seller && (await marketplace.offerOf(seller, READY_MADE.offer.product));
      if (!offer) throw new Error(`${READY_MADE.seller} offers nothing. "demo.sh setup" puts its offer back.`);
      return { seller, offer };
    },
  };
}
