# AGENTS.md

This file is the working map for agents modifying this repository. It applies to the entire repository. Read it before
starting a task, then open only the task-specific documentation and source files linked below.

Last updated for the standalone Energy Insights policy on 2026-09-18. Update this file whenever those
workflows or their source-of-truth locations change.

## Repository purpose

This repository packages the FIWARE Data Space Connector as a Helm umbrella chart and supplies local Kubernetes
integration scenarios. The connector combines:

- OID4VC authentication: VCVerifier, Credentials Config Service, Trusted Issuers List, Keycloak issuers, DIDs, and
  Wallet credentials.
- ODRL authorization: APISIX as the policy-enforcement point, an OPA sidecar as the decision point, and ODRL-PAP as
  the policy administration point.
- Commerce and contracting: TM Forum APIs, Contract Management, and the FIWARE BAE Marketplace.
- Data/control planes: Scorpio NGSI-LD plus optional DSP/DCP/EDC integrations.

The main chart is under `charts/data-space-connector/`. The local demo deploys a trust anchor, provider, consumer, and
supporting infrastructure into a Maven-managed k3s container.

## Preserve the working tree

- The repository may intentionally have uncommitted and untracked user changes. Inspect `git status --short` before
  editing and never discard, reset, or overwrite unrelated work.
- Use source files under `charts/`, `k3s/`, `it/src/`, `demo/`, and `doc/`. Do not edit generated Maven output under
  `target/` or `it/target/`.
- Runtime state and logs live under `demo/.state/` and `demo/logs/`. They are diagnostic artifacts, not source.
- `it/bin/` may contain a copied/generated test tree in a local worktree. Treat `it/src/` and the root `pom.xml`/`it/pom.xml`
  as the authoritative sources unless a task explicitly establishes otherwise.

## Canonical entry points

- Project overview and component architecture: `README.md`
- General local deployment: `doc/deployment-integration/local-deployment/LOCAL.MD`
- Laptop runner reference: `demo/README.md`
- Canonical MacBook + Android Marketplace walkthrough: `demo/MARKETPLACE_RUNBOOK.md`
- Marketplace component details: `doc/MARKETPLACE_INTEGRATION.md`
- Provider deployment configuration: `doc/deployment-integration/roles/provider/README.md`
- Local provider and consumer values: `k3s/provider.yaml`, `k3s/consumer.yaml`
- Local integration scenarios: `it/src/test/resources/it/local_deployment.feature` and
  `it/src/test/resources/it/local_marketplace.feature`
- Shared Marketplace test implementation: `it/src/test/java/org/fiware/dataspace/it/components/StandardStepDefinitions.java`
- Energy Insights catalog policy template: `it/src/test/resources/policies/energy-insights-portal.json`

## Source and build map

- `charts/data-space-connector/Chart.yaml` pins the umbrella dependencies; `charts/data-space-connector/values.yaml`
  documents their defaults. Local participant-specific behavior generally belongs in `k3s/*.yaml`, not in a generated
  dependency chart.
- `charts/data-space-connector/templates/_realm.tpl` contains shared Keycloak realm/client/credential rendering logic.
  Credential-format or Wallet-client changes often require checking both this template and the local consumer/provider
  role mappings.
- The root Maven reactor has the `it` module. Maven downloads chart/tool dependencies, renders manifests, starts the
  k3s container, and runs Cucumber through the `test` and `local-test` profiles.
- `it/src/test/java/.../components/` contains environment helpers and step definitions. The feature files are readable
  specifications, but most fixture shape and cleanup behavior is implemented in those Java classes.
- `doc/scripts/` contains lower-level credential, token, policy, and integration helpers. Prefer the higher-level demo
  runners for the canonical laptop flow; use these scripts when a task specifically concerns their underlying APIs.
- Helm dependency archives, rendered manifests, downloaded inputs, compiled Java, and kubeconfigs under Maven target
  directories are disposable outputs. Make changes in their source chart/values/POM/test resource instead.

## Local demo lifecycle

Required baseline: Docker Engine 27+ with at least 16 GiB assigned (24 GiB preferred), JDK 17, Maven 3.6.3+,
kubectl 1.31+, internet access, and at least 10 GiB free disk (20 GiB preferred). Marketplace helpers additionally need
curl, jq, and openssl. The scripts prefer JDK 17 even when a newer system JDK is installed.

Use the repository runner rather than mixing it with older direct Maven deployment recipes:

```shell
./demo/local-demo.sh doctor
./demo/local-demo.sh run
./demo/local-demo.sh status
./demo/local-demo.sh logs
./demo/local-demo.sh logs --all
./demo/local-demo.sh down
```

`run` executes the focused `local_deployment.feature`, leaves the cluster running, and retains timestamped logs.
The runner owns the globally named `k3s-maven-plugin` container using checkout-specific state; do not replace its safe
cleanup with broad Docker deletion commands.

The active kubeconfig is normally, in priority order:

```text
it/target/k3s.yaml
target/k3s.yaml
```

For direct diagnostics, always pass the repository kubeconfig explicitly, for example:

```shell
kubectl --kubeconfig it/target/k3s.yaml get pods --all-namespaces
```

## Local networking and certificates

- The interactive Marketplace and Wallet callback flow uses Squid at `127.0.0.1:8888`.
- Use portless URLs through that proxy, especially:
  - `https://marketplace.127.0.0.1.nip.io/`
  - `https://energy-insights.127.0.0.1.nip.io/`
- Direct `:8443` URLs are useful for diagnostics, but Marketplace/portal login callbacks are configured without that
  port and will not complete from a direct `:8443` session.
- On macOS, prefer a dedicated browser profile and proxy extension rather than the system-wide proxy.
- An Android phone must use the Mac's LAN IP on port `8888`, never `127.0.0.1`. The phone and Mac must share a network
  without client isolation, and the Mac firewall must allow inbound TCP 8888.
- The local CA is recreated with the cluster. The stock EUDI Wallet does not trust it. With the cluster running, build
  and install the prepared debug Wallet using `./demo/prepare-wallet-apk.sh build`. After recreating the cluster,
  rebuild/reinstall the APK and reissue credentials.
- Do not print Wallet credentials, authorization codes, bearer tokens, private keys, or full JWTs in logs or terminal
  diagnostics.

## Marketplace readiness and Energy Insights demonstration

The current concrete purchase-gated example is the Energy Insights portal:

```shell
./demo/marketplace-demo.sh check
./demo/marketplace-demo.sh portal-prepare --reset
./demo/marketplace-demo.sh portal-before
# Perform buyer checkout and provider fulfilment in the UI.
./demo/marketplace-demo.sh portal-after
```

Compatibility aliases `api-prepare`, `api-before`, and `api-after` map to the portal commands.

`portal-before` proves portal/fixture health, policy absence, and an unauthenticated 401. It does not itself perform the
Wallet-authenticated 403 request; demonstrate that by logging in to the portal, or use the complete Cucumber purchase
scenario for an automated 403 -> 200 proof.

`portal-prepare --reset` intentionally replaces connector-side TM Forum, PAP, TIL, agreement, and example-entity
fixtures. It does not clear Mongo-backed Marketplace users, carts, or browser sessions. A reset recreates offering IDs;
hard-refresh the Marketplace and use a fresh cart afterward. Never run a reset between checkout and `portal-after`,
because it removes the order and entitlement.

The seed currently leaves exactly three launched offerings: two K8S plans and `M&P Energy Insights Portal Access`.
Both Java and shell assertions hard-code that cardinality; update them together when adding an offering.

The manual Wallet identities are local-development fixtures:

- Seller: provider Keycloak, `employee@provider.org` / `test`, credential `user-sd`.
- Buyer: consumer Keycloak, `employee@consumer.org` / `test`, credential `marketplace-user-sd`.

The buyer credential is a holder-bound `LegalPersonCredential` with roles targeted at
`did:web:mp-operations.org`, including `customer`, `REPRESENTATIVE`, and `READER`. The same credential authenticates
Marketplace checkout and Energy Insights access. Issuer and login QRs are short-lived; generate a fresh QR after a
failure or timeout.

## How purchase-gated access works

Keep authentication, authorization, and commerce distinct:

```text
Wallet -> VCVerifier -> bearer token
                         |
browser/server -> APISIX -> OPA -> protected service
                         ^
Marketplace order -> Contract Management -> ODRL-PAP
```

- VCVerifier authenticates a presented credential and issues a bearer token.
- APISIX validates the token with its `openid-connect` plugin and asks OPA for an authorization decision.
- OPA evaluates policies supplied by ODRL-PAP.
- A completed Marketplace order causes Contract Management to consume the Product Specification's
  `credentialsConfig` and `policyConfig`, scope the entitlement to the purchasing party, and install it in PAP.
- Expected data-plane statuses are: 401 for missing/expired authentication, 403 for authenticated but unauthorized,
  200 after entitlement, and 5xx/network errors for service failures.

A Marketplace `endpointUrl` is metadata only. Creating a basic offering in the current BAE UI does not deploy a
service, create an APISIX route, register a verifier profile, or install an authorization template. This is why a
manually created product can complete commerce successfully without granting downstream access.

The intended product experience should be two-tiered:

1. A one-time operator onboarding step connects a service to APISIX/verifier/OPA and defines its entitlement template.
2. A producer then creates/publishes Marketplace offerings against that registered service.

This repository does not yet provide a generic producer-facing service-onboarding control plane. The deterministic
Cucumber seed currently performs that missing enrichment for the demo.

## Entitlement-bearing Marketplace products

The reusable product builder is `createProductSpecWithPolicy(...)` in `StandardStepDefinitions.java`. It creates a
launched Product Specification with four characteristics:

- `endpointUrl`
- `endpointDescription`
- `credentialsConfig`
- `policyConfig`

Energy Insights loads its `policyConfig` unchanged from
`it/src/test/resources/policies/energy-insights-portal.json`; edit that file to present or change its ODRL template.
Its `credentialsConfig` is still assembled by the Java builder. Keep role/type changes aligned with that configuration,
credential fixtures, and the existing access assertions. The K8S examples still build their policies in Java.
The separate `policies/energyReport.json` is a general local-deployment policy with `vc:any`, not the purchase template.
Policy JSON edits take effect on the next seed run, not in already installed catalog/PAP state.

`credentialsConfig` declares the accepted credential type and a role claim. In the demo, its role path selects roles
targeted at the provider DID:

```text
$.roles[?(@.target=="did:web:mp-operations.org")].names[*]
```

`policyConfig` is an ODRL policy with a unique, matching `@id` and `odrl:uid`. Supported examples in this repository
include:

- `ngsi-ld:entityType` + `odrl:eq` for NGSI-LD resources.
- `http:path` + `http:isInPath` for ordinary REST paths.
- `http:bodyValue` for constraints on JSON request bodies; APISIX must use `with_body: true`.
- `odrl:read` for read access and `odrl:use` for the broader service-operation examples used here.
- Assignee constraints such as `vc:type` and `vc:role`.

Do not invent a policy operand without confirming that ODRL-PAP maps it into Rego.

Every sellable seeded specification must include a `relatedParty` for the provider Marketplace organization with the
case-sensitive role returned by `/config.roles.seller` (currently `seller`). Missing or wrongly cased seller linkage
causes the Add button to disable while the cart appears empty.

Every free seeded offering must explicitly serialize:

```json
{
  "productOfferingPrice": [],
  "productOfferingTerm": [
    {"name": "procurement", "description": "manual"}
  ]
}
```

Omitting `productOfferingPrice` lets an item enter the cart but causes Charging Backend checkout failure. The shared
`createProductOffering(...)` helper deliberately forces these fields because the Java mapper otherwise omits empty
collections.

When adding any seeded product, update all of the following together:

- Constants, stored specification ID, creation step, and any exact-characteristics assertions in
  `StandardStepDefinitions.java`.
- The persistent first seed scenario in `local_marketplace.feature`.
- Hard-coded offering names/counts in `demo/marketplace-demo.sh` and the Java storefront assertions.
- Runbook text where it claims there are exactly three offerings.

When the product represents another protected-service demonstration, additionally add its fixture cleanup,
policy/health/data-route checks, and an end-to-end 403 -> completed order -> 200 Cucumber scenario.

`run_seed_feature` selects the first scenario in `local_marketplace.feature` by itself. Its `@Before` setup cleans prior
fixtures, and there is no `@After` cleanup, so the newly created catalog state deliberately remains for the UI. Identify
offerings by exact name, not list position.

## Energy Insights portal implementation

`demo/mockservice/` is a dependency-free Node 22 application packaged as a standalone Helm chart. Maven renders it
into the normal k3s manifest tree through the `template-energy-insights-portal` executions in `pom.xml` and `it/pom.xml`.
Its source is mounted through a ConfigMap into `node:22-alpine`; there is no npm install or custom image build.

Important routes:

- `GET /` - public landing page.
- `GET /login` - starts the VCVerifier QR flow.
- `GET /auth/callback` - validates state and exchanges the one-use authorization code.
- `GET /dashboard` - calls the protected data plane and renders granted/denied/expired/unavailable states.
- `POST /logout`
- `GET /health`

Security properties to preserve:

- Single replica and in-memory opaque sessions are intentional for the laptop demo. A pod restart invalidates sessions.
- Cookies are Secure, HttpOnly, and SameSite=Lax.
- Bearer tokens and credential material never reach browser JavaScript. The callback authorization code necessarily
  transits the browser, but it is immediately exchanged server-side and is not logged or embedded in JavaScript.
- The callback URL must use the portless public portal origin.
- The portal exchanges codes internally at `http://verifier:3000/services/data-service/token`.
- Protected requests go through `provider-apisix-gateway:80` with the bearer token and the virtual host
  `mp-data-service.127.0.0.1.nip.io`.

Do not replace the protected call with Node's built-in `fetch` while setting a manual `Host` header. Node 22/undici
ignored that header in this environment, APISIX saw `Host: provider-apisix-gateway`, and returned `404 Route Not Found`.
The current implementation intentionally uses `node:http`/`node:https` so the APISIX virtual host is preserved.

For another visible portal, reuse this backend-for-frontend pattern: keep the UI shell public, perform Wallet login
server-side, retain the token in a server-side session, and fetch only the protected data through APISIX. Do not expose
the protected backend through a second public ingress that bypasses the gateway.

## Adding another arbitrary protected service

For the least disruptive local demo, reuse `client_id=data-service`, scope `legal`,
`LegalPersonCredential`/`READER`, and the existing `mp-data-service` APISIX host. The one-time onboarding work is:

1. Deploy the backend behind a ClusterIP service in `provider`; avoid a bypass ingress.
2. Add a higher-priority, unique APISIX path route to that upstream using the same `openid-connect` and `opa`
   configuration as the existing data-service route.
3. Use an `http:path` ODRL target for an ordinary REST API, or the NGSI-LD/body operands where appropriate.
4. Create an entitlement-bearing Product Specification and a launched offering using the shared helpers.
5. Add an end-to-end test proving unauthenticated 401, authenticated pre-purchase 403, policy propagation after order
   completion, and authenticated post-purchase 200.

A separate hostname requires adding it consistently to the APISIX ingress hosts, certificate SAN/TLS hosts, and route
host. A separate verifier service requires a Credentials Config Service registration, scope/DCQL configuration,
well-known route, matching APISIX discovery/client ID, and matching portal token endpoint. A new role on the existing
`LegalPersonCredential` generally requires the Keycloak client role/user assignment and a freshly issued Wallet
credential. A new credential type additionally requires issuer metadata/client-scope configuration plus matching
verifier/DCQL, trust, and TIL configuration.

When an in-cluster caller reaches APISIX by Kubernetes service name, it must still send the configured virtual `Host`.

## Known demo behavior and diagnostics

- Policy propagation from Contract Management to PAP/OPA is asynchronous; poll with a bounded timeout.
- Duplicate Marketplace completion notifications can cause duplicate equivalent PAP entries and a later duplicate-UID
  500 response. Check the first PAP result and the actual OPA decision/data-plane result before diagnosing this as an
  authorization failure.
- `portal-after` confirms that the policy URI reached PAP and checks service fixtures; the Cucumber scenario is the
  stronger proof because it performs the actual pre-purchase 403 and post-purchase 200 calls.
- A portal 403 means authentication worked but entitlement is absent or does not match. A 401 means the session/token
  must be renewed. A temporary-unavailable page means routing, upstream, or 5xx failure, not a denied purchase.
- If the portal returns a 404/temporary error, verify both the APISIX route host and path before investigating OPA.
- If a Wallet says the requested document is unavailable, issue the exact requested credential and use a new QR.
- `CertPathValidatorException` means the Wallet does not trust the current demo CA; rebuild/reinstall the prepared APK.
- After any seed reset, discard old carts and hard-refresh because offering IDs changed.

Useful checks:

```shell
./demo/marketplace-demo.sh check
./demo/local-demo.sh status
./demo/local-demo.sh logs provider deployment/energy-insights-portal
./demo/local-demo.sh logs provider deployment/provider-apisix
./demo/local-demo.sh logs provider deployment/contract-management
```

## Validation expectations

Run checks proportional to the files changed. Common commands are:

```shell
git diff --check
bash -n demo/local-demo.sh demo/marketplace-demo.sh demo/prepare-wallet-apk.sh
node --check demo/mockservice/server.js
node --test demo/mockservice/test/server.test.js
helm lint demo/mockservice
helm template energy-insights demo/mockservice --namespace provider --skip-tests
```

For Java/Cucumber or deployment changes, use JDK 17 and the relevant Maven profile/scenario rather than silently
substituting a newer JDK. Avoid rerunning destructive `--reset` commands against an interactive purchase in progress.
The focused Marketplace feature can be run against an existing cluster with:

```shell
mvn -pl it resources:testResources -Ptest
mvn -pl it integration-test -Plocal-test \
  -Dcucumber.features="file:$(pwd)/it/src/test/resources/it/local_marketplace.feature"
```

## Editing conventions for this repository

- Keep the demo shell scripts compatible with Bash 3.2 shipped by macOS.
- Keep secrets and bearer material out of logs, test failure messages, browser HTML, and command output.
- Prefer deterministic exact-name assertions over relying on Marketplace list ordering.
- Preserve the distinction between public demo-only diagnostic ingresses and the protected production-style route.
- When changing Helm values, check rendered manifests as well as YAML syntax.
- When changing a Marketplace product shape, test both cart behavior and checkout; catalog creation alone is not enough.
- Update the canonical runbook whenever manual Wallet, proxy, credential, callback, or order steps change.
