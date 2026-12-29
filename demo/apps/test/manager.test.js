import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createCaller } from "../src/shared/http.js";
import { accessTexts } from "../src/shared/rules.js";
import { handOut } from "../src/manager/cli.js";
import { createManager, createPassword } from "../src/manager/company.js";
import { createHousekeeping } from "../src/manager/housekeeping.js";
import { createKeycloak, signingKeyOf } from "../src/manager/keycloak.js";
import { createMarketplace } from "../src/manager/marketplace.js";
import { addresses, captureLog, json } from "./support.js";

const services = { trustAnchor: "http://tir.test", trustedIssuers: "http://til.test", policies: "http://pap.test", dataService: "http://data.test" };
const KEYCLOAK = "http://keycloak.test";
const TM_FORUM = "http://tm-forum.test";
const BROKER = "http://broker.test";
const CONTRACTS = "http://contracts.test";
const TEMPLATE = {
  id: "company-template",
  realm: "company-template",
  displayName: "Template",
  displayNameHtml: "<b>Template</b>",
  attributes: { issuerDid: "did:web:companies.demo.test:company-template" },
  clientScopes: [{
    id: "scope-id",
    name: "legal-person-credential",
    attributes: { "vc.signing_key_id": "of the template" },
    protocolMappers: [{ id: "mapper-id", name: "companyName-mapper", config: { "claim.name": "companyName", staticValue: "company-template" } }],
  }],
  components: { "org.keycloak.keys.KeyProvider": [{ id: "key-id", name: "file", providerId: "java-keystore" }, { name: "rsa", providerId: "rsa-generated" }] },
};

const folder = mkdtempSync(join(tmpdir(), "company-key-"));
test.after(() => rmSync(folder, { recursive: true }));

/** What cert-manager would put into the company's Secret. */
function createKey(name) {
  const [key, certificate] = [join(folder, `${name}.key`), join(folder, `${name}.crt`)];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", certificate, "-subj", `/CN=${name}`, "-days", "1"], { stdio: "ignore" });
  return { "tls.key": readFileSync(key).toString("base64"), "tls.crt": readFileSync(certificate).toString("base64") };
}

/** The rule that contract-management adds at the connector for an order. */
const contractOf = ({ id, relatedParty: [buyer] }) => ({ id: `rule-of-${id}`, "odrl:uid": `https://demo.test/rules/contract-${id}`, odrl: JSON.stringify({ assignee: buyer.name }) });

/** A whole data space in memory: Kubernetes, Keycloak, the marketplace, the registries, rules and data. */
function createWorld() {
  const world = { objects: new Map(), realms: new Map(), tmForum: {}, rules: [], entities: new Map(), trusted: { "tir.test": new Set(), "til.test": new Set() }, requests: [], broken: undefined, lateSignIns: 0, now: Date.parse("2026-12-01T12:00:00Z") };
  const keyOf = (kind, namespace, name) => `${kind}/${namespace}/${name}`;
  world.objects.set(keyOf("ConfigMap", "companies", "company-template-realm"), { data: { "company-template-realm.json": JSON.stringify(TEMPLATE) } });

  const cluster = {
    get: async (...key) => world.objects.get(keyOf(...key)),
    list: async (kind, namespace, label) => [...world.objects].filter(([key, { metadata }]) => key.startsWith(`${kind}/${namespace}/`) && label in (metadata?.labels ?? {})).map(([, object]) => object),
    apply: async (object) => {
      const { kind, metadata: { namespace, name }, stringData } = object;
      const data = stringData && Object.fromEntries(Object.entries(stringData).map(([key, value]) => [key, Buffer.from(value).toString("base64")]));
      const { creationTimestamp = new Date(world.now).toISOString() } = world.objects.get(keyOf(kind, namespace, name))?.metadata ?? {};
      world.objects.set(keyOf(kind, namespace, name), { ...object, metadata: { ...object.metadata, creationTimestamp }, ...(data && { data }) });
      if (kind === "Certificate" && !world.objects.has(keyOf("Secret", namespace, name))) world.objects.set(keyOf("Secret", namespace, name), { data: createKey(name) });
    },
    remove: async (...key) => world.objects.delete(keyOf(...key)),
  };

  const none = () => new Response(null, { status: 204 });
  const fetchImpl = async (address, { method = "GET", body } = {}) => {
    const url = new URL(address);
    const { hostname, pathname } = url;
    world.requests.push(`${method} ${hostname}${pathname}`);
    if (world.broken && `${hostname}${pathname}`.includes(world.broken)) return json({ error: "broken" }, 500);
    const value = typeof body === "string" && body.startsWith("{") | body?.startsWith?.("[") ? JSON.parse(body) : undefined;

    if (address.startsWith(`${KEYCLOAK}/realms/master/`)) return json({ access_token: "admin-token" });
    if (address.startsWith(`${KEYCLOAK}/admin/realms`)) {
      const [, id, kind, userId, ...rest] = pathname.replace("/admin/realms", "").split("/");
      if (!id) return world.realms.set(value.realm, value) && json({}, 201);
      const realm = world.realms.get(id);
      if (!kind) return method === "DELETE" ? (world.realms.delete(id), none()) : json({}, realm ? 200 : 404);
      if (kind === "clients") return json(userId ? [{ id: "role-1", name: "READER" }, { id: "role-2", name: "OTHER" }] : [{ id: "client-1" }]);
      if (!userId && method === "POST") return realm.users.push({ ...value, id: value.username }) && json({}, 201);
      if (!userId) return json(realm.users.filter(({ username }) => username === url.searchParams.get("username")).map((user) => ({ ...user, id: user.username })));
      const user = realm.users.find(({ username }) => username === decodeURIComponent(userId));
      if (rest[0] === "role-mappings") user.roles = value.map(({ name }) => name);
      else user.credentialsToGet = [...(user.credentialsToGet ?? []), value.credentialScopeName];
      return none();
    }
    if (address.startsWith(BROKER)) return json(world.tmForum.hub ?? []);
    if (address.startsWith(TM_FORUM)) {
      const [, , , kind, id] = pathname.split("/");
      const items = (world.tmForum[kind] ??= []);
      if (method === "DELETE") return (world.tmForum[kind] = items.filter((item) => item.id !== decodeURIComponent(id))), none();
      if (method === "POST") return items.push({ ...value, id: `${kind}-${items.length + 1}` }) && json(items.at(-1), 201);
      if (method === "PATCH") return json(Object.assign(items.find((item) => item.id === id), value));
      if (id) return json(items.find((item) => item.id === id));
      const [did, state] = ["externalReference.name", "state"].map((name) => url.searchParams.get(name));
      return json(items.filter((item) => (!did || item.externalReference.some(({ name }) => name === did)) && (!state || item.state === state)));
    }
    if (address === `${CONTRACTS}/listener/event`) {
      // reports the order to the seller's connector, which adds the rule
      const { productOrder } = value.event;
      assert.deepEqual([value.eventType, productOrder.state], ["ProductOrderStateChangeEvent", "completed"]);
      return world.rules.push(contractOf(productOrder)) && none();
    }
    if (world.trusted[hostname]) {
      const dids = world.trusted[hostname];
      if (method === "POST") return dids.has(value.did) ? json({}, 409) : (dids.add(value.did), json({}, 201));
      return dids.delete(decodeURIComponent(pathname.replace("/issuer/", ""))) ? none() : json({}, 404);
    }
    if (hostname === "pap.test") {
      // the policy itself comes back as text, as from the real one
      if (method === "GET") return json(world.rules.slice(Number(url.searchParams.get("page")) * 100).slice(0, 100));
      if (method === "POST") return world.rules.push({ id: `rule-${world.rules.length + 1}`, "odrl:uid": value["odrl:uid"], odrl: JSON.stringify(value) }) && json({}, 200);
      world.rules = world.rules.filter(({ id }) => id !== pathname.replace("/policy/", ""));
      return none();
    }
    if (hostname === "data.test") {
      if (pathname.endsWith("/upsert")) for (const entity of value) world.entities.set(entity.id, entity);
      else if (pathname.endsWith("/delete")) for (const id of value) world.entities.delete(id);
      else return json([...world.entities.values()].filter(({ type }) => type === url.searchParams.get("type")));
      return none();
    }
    const [, id] = /^\/([a-z0-9-]+)\/did\.json$/.exec(pathname) ?? [];
    if (id) {
      const secret = world.objects.get(keyOf("Secret", "companies", `company-${id}`));
      const key = signingKeyOf(...["tls.key", "tls.crt"].map((name) => Buffer.from(secret.data[name], "base64")));
      return json({ verificationMethod: [{ id: `${addresses.companyDid(id)}#${key.id}` }] });
    }
    if (pathname.startsWith("/.well-known/openid-credential-issuer/realms/")) {
      // a new route takes a moment to appear
      world.lateSignIns -= 1;
      return world.lateSignIns >= 0 ? json("404 page not found", 404) : json({});
    }
    return assert.fail(`unexpected call to ${address}`);
  };

  const call = createCaller({ fetchImpl, attempts: 1, pauseMs: 0 });
  world.marketplace = createMarketplace({ call, baseUrl: TM_FORUM, brokerUrl: BROKER, contractsUrl: CONTRACTS, addresses });
  world.manager = createManager({
    addresses,
    services,
    cluster,
    call,
    waitMs: 0,
    keycloak: createKeycloak({ call, baseUrl: KEYCLOAK, readPassword: async () => "admin", providerDid: addresses.providerDid }),
    marketplace: world.marketplace,
  });
  world.object = (...key) => world.objects.get(keyOf(...key));
  world.uids = () => world.rules.map((rule) => rule["odrl:uid"]);
  return world;
}

test("a new company can sign in, is trusted, and has data only it can read", async () => {
  const world = createWorld();
  world.lateSignIns = 2;
  const [company] = await world.manager.add(["Acme Energy"], ["Ada Lovelace", "Grace"]);
  assert.equal(world.lateSignIns, -1, "the accounts are handed out once they work");
  assert.deepEqual(company.people.map(({ email }) => email), ["ada-lovelace@acme-energy.test", "grace@acme-energy.test"]);

  const realm = world.realms.get("acme-energy");
  assert.deepEqual([realm.realm, realm.displayName, realm.displayNameHtml], ["acme-energy", "Acme Energy", undefined]);
  assert.equal(realm.attributes.issuerDid, addresses.companyDid("acme-energy"));
  assert.equal(JSON.stringify(realm).includes(`"id":`), false, "ids of the template would clash in the next company");
  assert.equal(realm.clientScopes[0].protocolMappers[0].config.staticValue, "Acme Energy");
  const [rsa, signing] = realm.components["org.keycloak.keys.KeyProvider"];
  assert.deepEqual([rsa.providerId, signing.providerId], ["rsa-generated", "ecdsa-generated"]);
  assert.match(realm.clientScopes[0].attributes["vc.signing_key_id"], /^[\w-]{43}$/);
  assert.deepEqual(realm.users.map(({ firstName, lastName }) => [firstName, lastName]), [["Ada", "Lovelace"], ["Grace", "Tester"]]);
  assert.deepEqual(realm.users[0].clientRoles, { [addresses.providerDid]: ["READER"] });

  const [organization] = world.tmForum.organization;
  assert.equal(organization.externalReference[0].name, addresses.companyDid("acme-energy"));
  assert.equal(organization.partyCharacteristic[0].value.address, addresses.contracts);
  const [{ relatedParty, contact: [{ contactMedium }] }] = world.tmForum.billingAccount;
  assert.equal(relatedParty[0].id, organization.id);
  assert.deepEqual(world.tmForum.catalog.map(({ name, lifecycleStatus }) => [name, lifecycleStatus]), [["Acme Energy", "Launched"]]);
  assert.equal(contactMedium[0].characteristic.emailAddress, "office@acme-energy.test");
  assert.deepEqual([...world.trusted["tir.test"]], [addresses.companyDid("acme-energy")]);
  assert.deepEqual([...new Set([...world.entities.values()].map(({ type }) => type))], ["AcmeEnergyReadings"]);
  assert.equal(world.uids().length, 1);
});

test("only the sign-in of the company itself is published", async () => {
  const world = createWorld();
  await world.manager.add(["M"]);
  const [{ host, http }] = world.object("Ingress", "companies", "company-m").spec.rules;
  assert.equal(host, "companies.demo.test");
  // "/realms/m" would let everybody reach the realm "master"
  assert.deepEqual(http.paths.map(({ path }) => path), ["/realms/m/", "/.well-known/openid-credential-issuer/realms/m"]);
});

test("adding a company again changes nothing, and people can join later", async () => {
  const world = createWorld();
  const [first] = await world.manager.add(["Acme"]);
  const [again] = await world.manager.add(["acme"]);
  assert.deepEqual(again, first);
  assert.deepEqual([world.tmForum.organization.length, world.tmForum.billingAccount.length, world.tmForum.catalog.length], [1, 1, 1]);
  assert.deepEqual([world.rules.length, world.realms.size], [1, 1]);

  const [more] = await world.manager.add(["Acme"], ["Ada Lovelace"]);
  assert.deepEqual(more.people.map(({ name }) => name), ["Alex Tester", "Ada Lovelace"]);
  assert.equal(more.people[0].password, first.people[0].password);
  const ada = world.realms.get("acme").users.find(({ firstName }) => firstName === "Ada");
  assert.deepEqual([ada.roles, ada.credentialsToGet], [["READER"], ["legal-person-credential"]]);
  assert.deepEqual(await world.manager.list(), [more]);
});

test("a command that failed halfway is repeated without losing a password", async () => {
  const world = createWorld();
  world.broken = "tir.test";
  await assert.rejects(world.manager.add(["Acme"]), /Entering a participant at the trust anchor: HTTP 500/);
  const { people: [{ password }] } = await world.manager.show("Acme");
  world.broken = undefined;
  const [company] = await world.manager.add(["Acme"]);
  assert.equal(company.people[0].password, password);
  assert.equal(world.entities.size, 6);
});

test("a mistake in one name stops the command before it does anything", async () => {
  const world = createWorld();
  await assert.rejects(world.manager.add(["Acme", "<Beta>"]), /cannot be a company name/);
  await assert.rejects(world.manager.add(["Acme"], ["Ada", "$"]), /cannot be a person's name/);
  assert.equal(world.requests.length, 0);
  await assert.rejects(world.manager.show("Nobody"), /There is no company "Nobody"/);
});

test("the ready-made offer is free, complete and made once", async () => {
  const world = createWorld();
  await world.manager.prepare();
  await world.manager.prepare();
  assert.deepEqual(world.tmForum.category.map(({ name }) => name), ["Energy", "Environment", "Buildings", "Mobility"]);
  await world.manager.addReadyMade();
  await world.manager.addReadyMade();
  const { productSpecification: [product], productOffering: [offer] } = world.tmForum;
  assert.deepEqual([world.tmForum.productSpecification.length, world.tmForum.productOffering.length], [1, 1]);
  assert.deepEqual(product.relatedParty.map(({ id, role }) => [id, role]), [["organization-1", "seller"]]);
  const setting = (name) => product.productSpecCharacteristic.find(({ id }) => id === name).productSpecCharacteristicValue[0].value;
  const { credentials, policy } = accessTexts("sample-wind-farm", addresses);
  assert.deepEqual([setting("credentialsConfig"), setting("policyConfig")], [credentials, policy]);
  assert.deepEqual(offer.productOfferingTerm, [{ name: "procurement", description: "automatic" }]);
  assert.equal(product.attachment[0].url, "https://demo.test/wind-farm.svg");
  assert.equal(offer.category[0].id, world.tmForum.category[0].id);

  // a withdrawn offer cannot be ordered, so the next one has to be new
  await world.manager.remove("Sample Wind Farm");
  await world.manager.addReadyMade();
  assert.deepEqual(world.tmForum.productOffering.map(({ lifecycleStatus }) => lifecycleStatus), ["Retired", "Launched"]);
});

test("a removed company leaves nothing behind but its closed entry", async () => {
  const world = createWorld();
  await world.manager.prepare();
  await world.manager.addReadyMade();
  await world.manager.add(["Sample", "Sample City Two"]);
  const did = addresses.companyDid("sample-city");
  // rules that contract-management made for orders: one lets the company in, one a namesake
  for (const [uid, buyer] of [["order-1", did], ["order-2", `${did}-two`]]) world.rules.push({ id: uid, "odrl:uid": uid, odrl: JSON.stringify({ assignee: buyer }) });
  world.trusted["til.test"].add(did);

  await world.manager.remove("Sample City");
  assert.deepEqual([...world.realms.keys()], ["sample-wind-farm", "sample", "sample-city-two"]);
  assert.equal(world.trusted["tir.test"].has(did) || world.trusted["til.test"].has(did), false);
  assert.equal(world.uids().includes("order-1"), false);
  assert.equal(world.uids().includes("order-2"), true);
  assert.equal(world.uids().length, 5, "orders rule, three companies' own rules and the namesake's");
  assert.equal([...world.entities.values()].some(({ type }) => type === "SampleCityReadings"), false);
  assert.equal(world.entities.size, 18);
  assert.equal([...world.objects.keys()].some((key) => key.endsWith("/company-sample-city")), false);
  assert.equal(world.tmForum.organization.find(({ tradingName }) => tradingName === "Sample City").status, "closed");

  await world.manager.remove("Sample Wind Farm");
  assert.deepEqual([world.tmForum.productSpecification[0].lifecycleStatus, world.tmForum.productOffering[0].lifecycleStatus], ["Retired", "Retired"]);
});

test("a company that comes back under the same name starts without its old contracts", async () => {
  const world = createWorld();
  await world.manager.add(["Acme"]);
  await world.manager.remove("Acme");
  // the report of its last order arrived after it was gone
  const contract = { id: "late", "odrl:uid": "late", odrl: JSON.stringify({ assignee: addresses.companyDid("acme") }) };
  world.rules.push(contract);
  await world.manager.add(["Acme"]);
  assert.equal(world.uids().includes("late"), false);

  world.rules.push(contract);
  await world.manager.add(["Acme"], ["Ada"]);
  assert.equal(world.uids().includes("late"), true, "a company that is there keeps its contracts");
});

test("an order is reported once, however often contract-management has started", async (t) => {
  const world = createWorld();
  const registration = (id, event, listener = "contract-management") => ({ id: `urn:${id}`, callback: { value: `http://${listener}` }, rawQuery: { value: `eventType%3D${event}` } });
  const left = () => world.tmForum.hub.map(({ id }) => id);
  world.tmForum.hub = [registration("c", "OrderChange"), registration("a", "OrderChange"), registration("d", "OrderChange", "charging"), registration("b", "OrderCreate")];
  await world.manager.prepare();
  assert.deepEqual(left(), ["urn:a", "urn:d", "urn:b"]);

  // the command and the housekeeping may run at the same time, and must not remove each other's choice
  world.tmForum.hub.push(registration("e", "OrderChange"));
  await Promise.all([world.marketplace.removeDoubles(), world.marketplace.removeDoubles()]);
  assert.deepEqual(left(), ["urn:a", "urn:d", "urn:b"]);

  const log = captureLog(t);
  const tidyUp = createHousekeeping(world);
  await tidyUp();
  assert.deepEqual(log, [], "nothing to do, nothing to say");
  world.broken = "broker.test";
  await tidyUp();
  await tidyUp();
  assert.match(log[0], /tidying_failed.*HTTP 500/);
  assert.equal(log.length, 1, "the same problem is mentioned once");
});

/** A marketplace where one company has just ordered from another, and a housekeeping without waiting times. */
async function createOrder() {
  const world = createWorld();
  await world.manager.add(["Seller", "Buyer"]);
  world.now += 60_000;
  const party = (id) => ({ name: addresses.companyDid(id) });
  const order = { id: "order-1", state: "completed", orderDate: new Date(world.now).toISOString(), relatedParty: [party("buyer"), party("seller")] };
  world.tmForum.productOrder = [order];
  world.isOpen = () => world.uids().some((uid) => uid.endsWith(order.id));
  return { world, order, tidyUp: createHousekeeping({ ...world, graceMs: 0, now: () => world.now }) };
}

test("a completed order that opened nothing is reported again", async (t) => {
  const { world, order, tidyUp } = await createOrder();
  const log = captureLog(t);
  order.state = "inProgress";
  await tidyUp();
  assert.equal(world.isOpen(), false, "the seller has not accepted it yet");

  order.state = "completed";
  await tidyUp();
  assert.equal(world.isOpen(), true);
  assert.match(log[0], /order_reported_again.*order-1/);
  world.now += 3_600_000;
  await tidyUp();
  assert.equal(log.length, 1, "once is enough");
});

test("an incomplete order does not get in the way of the others", async (t) => {
  const { world, order, tidyUp } = await createOrder();
  captureLog(t);
  world.tmForum.productOrder.unshift({ id: "order-0", state: "completed", orderDate: order.orderDate });
  await tidyUp();
  assert.equal(world.isOpen(), true);
});

test("an order is not reported again while its first report is on the way", async (t) => {
  const { world, order, tidyUp } = await createOrder();
  const log = captureLog(t);
  const { ordersWithoutRule } = world.manager;
  t.mock.method(world.manager, "ordersWithoutRule", async () => {
    const orders = await ordersWithoutRule();
    if (!world.isOpen()) world.rules.push(contractOf(order));
    return orders;
  });
  await tidyUp();
  assert.deepEqual(log, []);
  assert.equal(world.requests.some((request) => request.includes("contracts.test")), false);
});

test("an order is reported ever less often while nobody listens, and not for ever", async (t) => {
  const { world, tidyUp } = await createOrder();
  const log = captureLog(t);
  world.broken = "contracts.test";
  await tidyUp();
  await tidyUp();
  assert.equal(log.length, 1);
  assert.match(log[0], /order_report_failed.*order-1.*HTTP 500/);
  const start = world.now;
  const times = [];
  for (let round = 0; round < 1_000; round += 1) {
    world.now += 5_000;
    const before = log.length;
    await tidyUp();
    if (log.length > before) times.push((world.now - start) / 1_000);
  }
  assert.deepEqual(times, [15, 45, 105, 225, 465, 945]);
});

test("a company that comes back does not get its old orders fulfilled", async (t) => {
  const log = captureLog(t);
  for (const name of ["Buyer", "Seller"]) {
    const { world, tidyUp } = await createOrder();
    world.now += 60_000;
    await world.manager.remove(name);
    await tidyUp();
    assert.equal(world.isOpen(), false, `${name} is gone`);
    await world.manager.add([name]);
    await tidyUp();
    assert.equal(world.isOpen(), false, `${name} is new`);
  }
  assert.deepEqual(log, []);
});

test("the hand-out has everything a visitor needs", () => {
  const company = { name: "Acme", people: [{ email: "ada@acme.test", password: "abcd-efgh-jkmn" }, { email: "alex-tester@acme.test", password: "pqrs-tuvw-xyz2" }] };
  assert.equal(handOut(company, addresses), [
    "Acme",
    "  Start here   https://demo.test",
    "  Marketplace  https://marketplace.demo.test",
    "  Account      ada@acme.test           abcd-efgh-jkmn",
    "  Account      alex-tester@acme.test   pqrs-tuvw-xyz2",
  ].join("\n"));
  assert.match(createPassword(), /^[a-hjkmnp-z2-9]{4}(-[a-hjkmnp-z2-9]{4}){2}$/);
  assert.notEqual(createPassword(), createPassword());
});
