import assert from "node:assert/strict";
import test from "node:test";

import { addressesOf } from "../src/shared/addresses.js";
import { companyIdOf, companyIdOfDid, companyIdOfEmail, dataPathOf, dataTypeOf, emailOf } from "../src/shared/companies.js";
import { createCaller } from "../src/shared/http.js";
import { accessTexts, ordersRule, ownDataRule } from "../src/shared/rules.js";
import { html } from "../src/shared/web.js";
import { addresses, json } from "./support.js";

test("a company is called the same everywhere", () => {
  const id = companyIdOf("Acme Energy & Söhne");
  assert.equal(id, "acme-energy-sohne");
  assert.equal(emailOf("Ada Lovelace", id), "ada-lovelace@acme-energy-sohne.test");
  assert.equal(companyIdOfEmail("ada-lovelace@acme-energy-sohne.test"), id);
  assert.equal(companyIdOfDid(addresses.companyDid(id), addresses), id);
  assert.equal(dataTypeOf(id), "AcmeEnergySohneReadings");
  assert.equal(dataPathOf(id, 1), "/ngsi-ld/v1/entities?type=AcmeEnergySohneReadings&limit=1");
});

test("names that would break something are refused", () => {
  for (const name of ["", "   ", "Master", "company template", "42", "<b>Acme</b>", "x".repeat(41)]) assert.throws(() => companyIdOf(name), /cannot be a company name/, name);
  for (const person of ["", "Ada <x>", "$$$"]) assert.throws(() => emailOf(person, "acme"), /cannot be a person's name/, person);
  assert.throws(() => addressesOf("demo.test/path"), /not a domain/);
});

test("an address or a DID from elsewhere belongs to no company", () => {
  for (const email of ["ada@acme.example", "ada@master.test", "ada@acme.test.evil.org", "ada@acme/../master.test", undefined]) assert.equal(companyIdOfEmail(email), undefined, email);
  for (const did of ["did:web:companies.evil.org:acme", "did:web:marketplace.demo.test", undefined]) assert.equal(companyIdOfDid(did, addresses), undefined, did);
});

test("the texts for a product open one company's data to people who may read", () => {
  const { credentials, policy } = accessTexts("acme-energy", addresses);
  assert.equal(credentials.credentialsType, "LegalPersonCredential");
  assert.deepEqual(credentials.claims[0].allowedValues, ["READER"]);
  assert.match(credentials.claims[0].path, /did:web:provider\.demo\.test/);
  assert.equal(policy["@id"], policy["odrl:uid"]);
  const permission = policy["odrl:permission"];
  assert.equal(permission["odrl:target"]["odrl:refinement"][0]["odrl:rightOperand"], "AcmeEnergyReadings");
  assert.equal(permission["odrl:action"], "odrl:read");
  // contract-management adds the buyer to this constraint, and refuses a list in its place
  assert.equal(Array.isArray(permission["odrl:assignee"]["odrl:refinement"]), false);
});

test("the standing rules name exactly one party each", () => {
  const partyOf = (rule) => rule["odrl:permission"]["odrl:assignee"]["odrl:refinement"]["odrl:and"].find((item) => item["odrl:leftOperand"] === "vc:currentParty")["odrl:rightOperand"];
  assert.equal(partyOf(ownDataRule("acme", addresses)), "did:web:companies.demo.test:acme");
  assert.equal(partyOf(ordersRule(addresses)), "did:web:marketplace.demo.test");
});

test("html escapes every value that is not markup itself", () => {
  const name = `<script>alert("x")</script>`;
  assert.equal(String(html`<p title="${name}">${[html`<b>${name}</b>`, undefined, false, 0]}</p>`),
    `<p title="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"><b>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</b>0</p>`);
});

test("a call waits for a service that is still starting, and says what went wrong otherwise", async () => {
  const answers = [() => { throw new TypeError("fetch failed"); }, () => json({}, 503), () => json({ ok: true })];
  const call = createCaller({ fetchImpl: async () => answers.shift()(), pauseMs: 0 });
  assert.deepEqual((await call("Asking", "http://service/")).body, { ok: true });

  const refuse = createCaller({ fetchImpl: async () => json({ error: "no such thing" }, 404), pauseMs: 0 });
  await assert.rejects(refuse("Asking", "http://service/"), /^Error: Asking: HTTP 404 .*no such thing/);
  const down = createCaller({ fetchImpl: async () => { throw new TypeError("fetch failed"); }, attempts: 2, pauseMs: 0 });
  await assert.rejects(down("Asking", "http://service/path"), /Asking: no answer from service/);
});
