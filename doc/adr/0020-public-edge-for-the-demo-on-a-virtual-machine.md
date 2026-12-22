# 0020 - Publish the demo from a virtual machine through an edge proxy that serves six hosts

**Status:** Accepted
**Date:** 2026-12-21
**Context doc:** [`../../demo/VM.md`](../../demo/VM.md)

## Context

The demo runs on the laptop of the person who shows it. Its hosts are `*.127.0.0.1.nip.io`, which is
the loopback address for everybody, and `verifier.mp-operations.org`, a domain nobody here owns. A
browser reaches them only through the cluster's Squid proxy, and their certificates come from a CA
that is created with the cluster.

Other people should try the demo from their own machines, with nothing but a browser. Their accounts
are created for them; nobody registers.

The cluster was not built to face the internet. Its ingress controller routes by host name to the
policy, trust and catalogue APIs, the brokers, the vaults and the management APIs, none of which
asks who is calling. Squid forwards any name to that ingress controller.

## Decision

On a virtual machine, the cluster stays what it is on the laptop, and an edge proxy in front of it
is the only thing that listens on a public interface.

- **Six hosts get public names**: the Marketplace, the Energy Insights portal, the browser wallet,
  the verifier and the two Keycloaks become `<name>.<domain>`. They are the hosts a browser opens
  during a sign-in and a purchase. DIDs, credentials, policies, trust lists and every other host keep
  their laptop names.
- **One setting moves them.** `DSC_DEMO_BASE_DOMAIN` in `demo/vm.env` is read by the demo scripts and
  by the Java seed. `demo/vm/render.sh` writes values files with the public names next to the
  repository's own, and the runner hands those to Maven. Without the setting nothing changes.
- **The edge proxy is an allowlist.** Caddy runs on the machine, outside the cluster, serves exactly
  those six names, and forwards them to the ingress controller on the loopback interface. Of the
  Keycloaks it forwards only the pages people sign in and out on, and their static files: the realm
  values carry the secrets of service accounts, so the token and credential endpoints stay inside.
  A request for any other name ends at the proxy.
- **Certificates are split.** The edge proxy obtains publicly trusted certificates over ACME and
  keeps them outside the cluster. Inside, services keep the demo CA they already trust, and the
  cluster's DNS answers the public names with the ingress controller.
- **The cluster's ports listen on `127.0.0.1`.** Operators reach everything, including the Keycloak
  admin consoles, through Squid over an SSH tunnel, with the same proxied browser as on the laptop.
- **The accounts get a password of their own.** The realms are created with `DSC_DEMO_USER_PASSWORD`
  instead of the fixture password that is written down in this repository.
- **Accounts are handed out.** Neither realm lets people register. `demo/demo-accounts.sh` creates an
  account in the running demo by copying the roles, groups and verifiable credentials of the
  company's stock `employee`, through the Keycloak admin API behind Squid.

## Consequences

- A tester needs a browser and an account. No proxy, no certificate warning, no wallet app.
- The domain is part of the realms, the verifier's identity and the registered callbacks. Changing it
  takes a new cluster.
- The edge's certificates survive a new cluster, so recreating it does not run into the certificate
  authority's limits.
- The Kubernetes API port cannot be bound to one interface by the Maven plugin that starts the
  cluster. A firewall in front of the machine is required, not optional.
- A wallet app on a phone does not work against this deployment: the DIDs and status lists are not
  published, and the verifier signs its requests with a certificate of the demo CA.
- Every buyer belongs to the one buying company and shares its purchases. Accounts that were added
  to the running demo are gone with the cluster. [ADR 0021](0021-visitor-companies-as-realms-of-one-keycloak.md)
  adds a company per visitor.
- The files that carry the public names are generated. A new host that a browser opens has to be
  added in three places: `demo/demo-settings.sh`, `demo/vm/render.sh` and the edge's configuration in
  `demo/vm-demo.sh`.
- Four upstream-owned files read their addresses or password from `DemoSettings` now, and `pom.xml`
  has four more `deploy.*` properties. Their defaults are the laptop's values.

## Alternatives

- **Giving testers the Squid proxy.** It needs no change to the cluster, but every tester would
  configure a proxy and accept the demo CA, and the proxy reaches every API of the cluster. It stays
  the operators' way in, behind SSH.
- **Publishing the ingress controller.** Every host would be public, and a firewall cannot tell them
  apart because they share one address and port.
- **Renaming every host and DID.** A single search-and-replace over the repository is simple to
  explain, but it changes identities that the seed, the policies and the trust lists are written
  against, for hosts that nobody outside needs to reach.
- **Publicly trusted certificates inside the cluster.** cert-manager can request them, but the same
  secrets are the demo's signing keys and trust anchors, and a new cluster would request all of them
  again.
- **One realm entry per tester.** Users in the realm values come back with every new cluster, but a
  realm is only written when a cluster is created, so each new person would cost a redeployment.
- **A real installation of the charts.** That is what
  [the deployment guides](../deployment-integration/roles/README.md) describe. It is the right answer
  for a lasting environment and far more than a trial of the demo needs.
