# 0021 - Give people who try the demo a company of their own, as a realm of the buyer's Keycloak

**Status:** Accepted
**Date:** 2026-12-22
**Context doc:** [`../../demo/VM.md`](../../demo/VM.md#visitor-companies)

## Context

Access is bought by a company, not by a person. With one buying company in the demo, the first person
who buys the portal opens it for everybody after them, and only a reset shows "Access denied" again.
On the selling side, every account belongs to M&P Operations and administrates its Marketplace.

People should be able to try both sides without getting in each other's way, on the one machine of
[ADR 0020](0020-public-edge-for-the-demo-on-a-virtual-machine.md), and companies should come and go
while the demo runs.

## Decision

A **visitor company** is a realm `visitor-<n>` in the Keycloak of Fancy Marketplace, with one account
that can both buy and sell. `demo/demo-companies.sh` creates it through the admin API, in the running
demo.

- **Its login, credential and clients are copied** from Fancy Marketplace's realm, so they follow
  changes there. Service accounts and their secrets are not copied, and neither is the `admin` role.
- **Its identity is `did:web:demo-companies.test:visitor-<n>`.** One small service
  (`demo/company-dids`) publishes it from the realm's public keys, for every realm there is.
- **Its signing key is issued by the cluster's cert-manager** and handed to Keycloak as a key
  component. Keycloak refuses to sign an SD-JWT credential with a key that has no certificate or a
  self-signed one. The key is not renewed, because it is the identity.
- **It is trusted like the others**: an entry at the trust anchor and one in the provider's trusted
  issuers list.
- **It owns one sample report**, a rule that lets it read that report, and a page of the Energy
  Insights portal that shows the report or the refusal. A second page holds the texts to paste into
  the Marketplace so that an order opens the report.
- **The services know the companies by the pattern of their name**, not by a list: the browser wallet
  by the address `tester@visitor-<n>.test`, the portal by `/data/<n>`, the edge proxy by the realm.
  Nothing restarts when a company is added.
- **A number is used once.** Passwords are kept outside the cluster in `demo/.state/companies`, so a
  new cluster or a reset gives everybody the sign-in they had.

## Consequences

- Everybody starts at "Access denied", sees only their own orders and offers, and can trade with the
  others. A company takes a few seconds and no additional pod.
- `vm-demo.sh up` provides five companies, and every command that resets the Marketplace brings the
  saved ones back.
- **A visitor who sells is hosted, not independent.** Their data sits behind the gateway, the policy
  engine and the trust list of M&P Operations. A real provider runs its own.
- **Rules are not isolated.** Contract Management installs the rule of a product as the seller wrote
  it. A seller can offer a product whose rule opens the data of somebody else, and an order for it does
  open it. There is only sample data behind the gateway, and it has to stay that way.
- The address bar says `keycloak-consumer` for every visitor company, also for one that sells.
- `.test` is reserved, so the addresses can never belong to anybody, and the Marketplace's billing
  form accepts it. It does not accept `.example`.

## Alternatives

- **A complete participant per visitor.** It is what a real company has, and it would isolate the
  rules. It takes a Keycloak, a verifier, a gateway, a policy engine and a broker each, which one
  machine does not hold for more than one or two.
- **More accounts at the two companies.** That is `demo/demo-accounts.sh`. Its people share purchases
  and orders.
- **Keys that Keycloak generates.** The first version did. Keycloak then refuses to issue the
  credential.
- **`did:key` identities.** They need no service, but the DID of a company would be an unreadable
  string, and the Marketplace shows the DID as the company's name.
- **Declaring the companies in the realm values.** They would need a new cluster for each change.
- **A central marketplace** ([guide](../CENTRAL_MARKETPLACE.md)). It moves the shop, not the logins,
  and pays off once there are several real providers.
