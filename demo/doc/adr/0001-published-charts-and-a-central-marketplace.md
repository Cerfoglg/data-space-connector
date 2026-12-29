# 0001 - Build the demo from the published charts, around one central marketplace

**Status:** Accepted
**Date:** 2026-12-29
**Applies to:** the data space demo in the folder `demo`
**Context doc:** [`../../README.md`](../../README.md)

## Context

The demo shows the FIWARE Data Space Connector to people who consider running it themselves. It has to

- run on one rented server (AWS, Hetzner), reachable by anybody with a browser,
- let visitors play both roles: buy data, and put their own on sale,
- give a visitor an account within a minute,
- follow new releases of the connector without a fork that has to be kept in line.

The earlier demo, on the branch `vm-demo`, extends the cluster of FIWARE's integration tests. That
cluster has fixed companies, test certificates and names that only resolve on the machine itself, and
changing this took 56 changed files outside `demo`. Each release of the connector means merging them.

## Decision

1. **Only published charts.** The trust anchor, the companies, the marketplace and the provider are
   releases of FIWARE's charts, each with one file in [`values`](../../values). `versions.env` pins the
   versions. No file outside `demo` is changed, which also means that merging FIWARE's `main`
   branch cannot conflict.
2. **One central marketplace.** It is a participant of its own, as FIWARE's
   [operator guide](../../../doc/deployment-integration/roles/operator/README.md#central-marketplace)
   describes it. Its contract-management reports completed orders to the seller's connector.
3. **One connector for all sellers.** A connector takes between one and two GB of memory and several
   minutes to start. With one for each visitor, the server would limit the number of visitors. In the
   shared one, each company has its own type of data and its own rules.
4. **One Keycloak for all companies**, with a realm, a key and a DID (`did:web:companies.<domain>:<company>`)
   for each. Adding a company therefore takes seconds and starts nothing. To everybody else in the
   data space, the companies look as independent as they would be with a Keycloak each.
5. **Accounts are made with a command**, `demo.sh company add`, not by visitors themselves. A public
   registration page would need protection against abuse, on a server that nobody watches.
6. **A wallet in the browser.** A wallet app would cost every visitor an installation first. The demo's wallet uses
   the same protocols: OpenID for Verifiable Credential Issuance to fetch a credential, and OpenID
   for Verifiable Presentations to show it. The marketplace's sign-in leads to it because the wallet serves the
   verifier's discovery document with its own address for signing in. That is one setting
   (`BAE_LP_OIDC_DISCOVERY_URI`), and the verifier itself is not changed.
7. **k3s on the server itself**, with the operators FIWARE's own tests use. The demo's own programs are
   plain JavaScript files in a ConfigMap, run by the official Node.js image. There is no image to build,
   to publish or to keep up to date.
8. **A rehearsal uses the same settings as the real thing.** Without a public address there is no Let's
   Encrypt. An admission policy then makes every pod trust an authority of the demo's own, so that certificates are
   still checked and the values files need no second variant.

## Consequences

- A new release means a new number in `versions.env`, a rehearsal and `demo.sh check`, which tries the whole
  way of a buyer. It does not click through the marketplace's pages.
- Some settings and steps exist only because of the installed versions. They are listed in
  [`../workarounds.md`](../workarounds.md), with a way to find out when they can go.
- Sellers who share a connector are not isolated from each other. The rule of a product is written by its seller,
  and a skilled one can write a rule about somebody else's data. This is acceptable for made-up data only.
- The server needs an x86-64 processor, because the image of the context broker
  (`scorpiobroker/all-in-one-runner`) and one of the marketplace's are published for nothing else.
- There is one copy of everything and no backup. `demo.sh reset` brings back the original state.

## Alternatives considered

- **Extending the test cluster further.** It would keep the merge work, and tie the demo to a set-up
  that is made for tests on one machine.
- **A marketplace at each provider**, the connector's other mode. Visitors would have to know the
  provider before they can look for data, and selling would mean running a marketplace.
- **A connector for each visitor.** It is closer to reality, but see decision 3. It suits a workshop with
  a few companies better than an open demo.
- **A wallet app on the phone.** The credentials are made for it (SD-JWT, bound to the holder's key), but
  no app has been tried with this demo.
