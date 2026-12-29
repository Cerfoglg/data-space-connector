import assert from "node:assert/strict";
import test from "node:test";

import { checkDemo } from "../src/check/check.js";
import { Visitor } from "../src/check/visitor.js";
import { addresses, json, moved } from "./support.js";

const COMPANY = { id: "demo-check", name: "Demo Check", people: [{ email: "alex-tester@demo-check.test", password: "secret" }] };
const DATA = `${addresses.portal}/data/sample-wind-farm`;
const did = addresses.companyDid(COMPANY.id);

const page = (body) => new Response(body);
const form = (action, hidden) => `<form method="post" class="ask" action="${action}"><input type="hidden" name="request" value="${hidden}"><input name="email" type="email"></form>`;
const withCookie = (response, cookie) => (response.headers.append("Set-Cookie", `${cookie}; Path=/; Secure; HttpOnly`), response);

/** The pages a visitor passes: the guide, the wallet, the company's sign-in and the marketplace. */
function createSites({ contractsWork }) {
  const sites = { order: undefined };
  const routes = {
    [`GET ${DATA}`]: ({ cookie }) => {
      if (!cookie.includes("guide=1")) return moved(`${addresses.wallet}/share?app=guide`);
      return page(sites.order && contractsWork ? "200, OK" : "403, forbidden");
    },
    [`GET ${addresses.marketplace}/login`]: () => moved(`${addresses.wallet}/share?app=market`),
    [`GET ${addresses.wallet}/share`]: ({ cookie, url }) => page(form(cookie.includes("credential=1") ? "/share" : "/sign-in", `a&amp;b ${url.searchParams.get("app")}`)),
    [`POST ${addresses.wallet}/sign-in`]: ({ fields }) => {
      assert.deepEqual(fields, { request: "a&b guide", email: COMPANY.people[0].email });
      return moved(`${addresses.companies}/realms/demo-check/auth`);
    },
    [`GET ${addresses.companies}/realms/demo-check/auth`]: () => withCookie(page(form(`${addresses.companies}/realms/demo-check/login-actions/authenticate?code=1&amp;tab=2`, "")), "keycloak=1"),
    [`POST ${addresses.companies}/realms/demo-check/login-actions/authenticate`]: ({ fields, cookie, url }) => {
      assert.deepEqual([fields.username, fields.password, url.searchParams.get("tab"), cookie], [COMPANY.people[0].email, "secret", "2", "keycloak=1"]);
      return moved(`${addresses.wallet}/callback`);
    },
    [`GET ${addresses.wallet}/callback`]: () => withCookie(moved("/share?app=guide"), "credential=1"),
    [`POST ${addresses.wallet}/share`]: ({ fields }) => moved(fields.request.endsWith("guide") ? `${addresses.portal}/callback` : `${addresses.marketplace}/callback`),
    [`GET ${addresses.portal}/callback`]: () => withCookie(moved("/data/sample-wind-farm"), "guide=1"),
    [`GET ${addresses.marketplace}/callback`]: () => withCookie(page("dashboard"), "market=1"),
    [`GET ${addresses.marketplace}/logintoken`]: ({ cookie }) => json(cookie.includes("market=1") ? { organizations: [{ id: did, partyId: "party-1" }] } : {}),
    [`GET ${addresses.marketplace}/account/billingAccount`]: ({ headers }) => json(headers["X-Organization"] === did ? [{ id: "billing-1" }] : []),
    [`POST ${addresses.marketplace}/ordering/productOrder`]: ({ body }) => {
      sites.order = JSON.parse(body);
      return json({}, 201);
    },
  };
  sites.fetch = async (address, { method, headers, body }) => {
    const url = new URL(address);
    const route = routes[`${method} ${url.origin}${url.pathname}`] ?? assert.fail(`unexpected ${method} ${address}`);
    return route({ url, headers, body, cookie: headers.Cookie ?? "", fields: body instanceof URLSearchParams ? Object.fromEntries(body) : undefined });
  };
  return sites;
}

function prepare(options = { contractsWork: true }) {
  const sites = createSites(options);
  const lines = [];
  const companies = [...(options.leftOver ? [COMPANY] : [])];
  const removed = [];
  const manager = {
    readyMade: async () => ({ seller: { id: "sample-wind-farm", name: "Sample Wind Farm" }, offer: { id: "offer-1", name: "Readings" } }),
    list: async () => companies,
    add: async () => (companies.push(COMPANY), [COMPANY]),
    remove: async (name) => removed.push(name) && companies.pop(),
  };
  const run = () => checkDemo({ manager, addresses, visitor: new Visitor(sites.fetch), report: (line) => lines.push(line), waitMs: 0 });
  return { sites, lines, companies, removed, run };
}

test("the check goes the whole way as a new company, and removes it", async () => {
  const { sites, lines, companies, run } = prepare();
  await run();
  assert.equal(lines.length, 6);
  assert.ok(lines.every((line) => line.startsWith("ok ")), lines.join("\n"));
  assert.equal(sites.order.productOrderItem[0].productOffering.id, "offer-1");
  assert.deepEqual([sites.order.relatedParty[0].id, sites.order.billingAccount.id], ["party-1", "billing-1"]);
  assert.deepEqual(companies, []);
});

test("a failed check names the step and still removes the company", async () => {
  const { lines, companies, run } = prepare({ contractsWork: false });
  await assert.rejects(run(), /still closed after the order\. The check stands at demo\.test\/data\/sample-wind-farm \(HTTP 200\)/);
  assert.match(lines.at(-1), /^failed +The contract opens the data$/);
  assert.deepEqual(companies, []);
});

test("a company left over from an interrupted check is not reused", async () => {
  const { removed, run } = prepare({ contractsWork: true, leftOver: true });
  await run();
  assert.equal(removed.length, 2);
});
