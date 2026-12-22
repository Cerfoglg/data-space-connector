# FIWARE Data Space Connector

## Overview
Umbrella Helm chart repository that bundles all components of the FIWARE Data
Space Connector (DSC) -- identity, DSP (EDC/Rainbow), contract management,
marketplace -- into a single deployable artifact. No application code lives
here; this repo is packaging and integration glue.

## Tech Stack
- Packaging: Helm 3 (umbrella chart with subchart dependencies).
- Components deployed: EDC-based IdentityHub (Java 21), fdsc-edc (Java 21),
  Rainbow DSP (Rust), Keycloak 26.7.x (CloudPirates chart 0.21.19; upstream
  image `docker.io/keycloak/keycloak:26.7.0`), Scorpio Broker (Quarkus/Java),
  TMForum API (Java), Contract Management, Business API Ecosystem, MongoDB,
  HashiCorp Vault, cert-manager, OpenTelemetry Collector.
- Build / Release: GitHub Actions (`.github/workflows/`), helm package +
  publish to `gh-pages`. Top-level `pom.xml` drives local k3s-based
  integration tests (`it/`).
- Test: helm lint, helm template, helm-unittest (`charts/data-space-connector/tests/`),
  k3s integration tests under `it/`.

## Project Structure
```
charts/
  data-space-connector/       # umbrella chart (THE thing)
    Chart.yaml                # dependencies: decentralizedIam, keycloak,
                              # scorpio, tm-forum-api, contract-management,
                              # marketplace, fdsc-edc, vault, did, cert-manager,
                              # opentelemetry-collector
    values.yaml               # ~4190 lines -- every knob lives here
    templates/                # in-chart manifests (see below)
    tests/                    # helm-unittest suites
      tracing_test.yaml       # OTEL tracing tests (33 tests, 361 asserts)
  trust-anchor/               # secondary chart: TIR/TIL, Zalando postgres, and
                              # the consent authority (consent-manager +
                              # consent-facade subcharts, NetworkPolicies).
                              # No values.schema.json; tests in tests/

charts/data-space-connector/templates/
  identityhub-deployment.yaml # EDC IdentityHub (Java, tractusx/identityhub)
  rainbow-deployment.yaml     # Rainbow DSP (Rust, quay.io/wi_stefan/rainbow)
  dsconfig-deployment.yaml    # static /.well-known/data-space-configuration
  dsconfig-cm.yaml / -service.yaml
  identityhub-cm.yaml / -datasource-cm.yaml / -logging.yaml / -ingress.yaml
  identityhub-service.yaml
  participant-registration-job.yaml
  participant-registration.yaml
  mongodb.yaml                # internal MongoDB (when not using operator)
  cert-manager-issuer.yaml, elsi-secret.yaml, issuance-secrets.yaml
  bae-prep-cm.yaml, ca-script.yaml, credentials-script.yaml
  extra-manifests.yaml, realm.yaml
  _helpers.tpl, _realm.tpl

doc/
  README.md                   # docs index
  deployment-integration/     # role-based and scenario-based guides
    observability/README.md   # OTEL tracing guide (architecture, per-component)
  flows/                      # mermaid sequence diagrams
  release-notes/              # per-version changelogs
    9-x.md                    # 9.0.0 breaking changes + 9.1.0 OTEL tracing
  adr/                        # architecture decision records

it/                           # k3s-based integration tests (Maven-driven)
k3s/                          # k3s bootstrap manifests for local dev
  provider.yaml               # 1300 lines, no observability section yet
helpers/                      # reference assets (e.g. Gaia-X trust anchors)
schema/                       # JSON schemas used by components
.github/workflows/            # check.yaml, test.yaml, pre-release.yml,
                              # release.yml, stale-issues.yaml
pom.xml                       # drives local-deploy + integration tests
```

## Build & Test
- Dependency fetch: `helm dependency update charts/data-space-connector`
- Lint: `helm lint charts/data-space-connector`
- Render: `helm template test charts/data-space-connector -f <values>.yaml`
- Unit tests: `helm unittest charts/data-space-connector` (runs in CI). The
  trust-anchor chart lives in its own repo (FIWARE/trust-anchor) and is tested there.
- Values schema: `.github/scripts/values-schema.sh` regenerates
  `values.schema.json` from `values.yaml`; `--check` fails when it is stale
  (requires helm-unittest plugin, pinned to v0.6.3 in CI)
- Integration (local k3s, slow): `mvn -f pom.xml verify`
- CI entry points: `.github/workflows/check.yaml` (lint) and
  `.github/workflows/test.yaml` (helm-unittest + integration).

## Key Conventions
- Every `values.yaml` key carries a `# --` comment (helm-docs format) so
  the values table in `README.md` regenerates cleanly. Keep new values
  documented the same way.
- `values.schema.json` is generated from `values.yaml` and validates this
  chart's own keys: a key that is not in `values.yaml` is refused. Every key
  a template reads must therefore be declared, with a default the template
  treats as unset. Regenerate the schema after any change to `values.yaml`.
  Add a `# @schema` block right above a key when its default does not tell
  the generator enough:
  - an empty default (`key:`) or one that also takes another type:
    `type: [string, "null"]`, `type: [string, integer]`, ...;
  - a map that takes arbitrary keys (annotations, labels, resources,
    security contexts, env maps, ...), and every subchart's key:
    `type: object`, `additionalProperties: true` and `properties: {}`.
  A value removed from under a subchart's key, which the schema cannot
  refuse, gets a `fail` in `templates/removed-values.yaml`.
- Feature toggles follow `<component>.enabled` and `{{- if ... }}` gates
  wrap the entire template file.
- Container env blocks always end with three extension points in this
  order: `env:` (map), `envValueFrom:` (map), `envFrom:` (secrets/
  configmaps lists). New env vars should respect that pattern and not
  clobber user-provided maps -- append, never overwrite.
- Subchart-specific knobs live under the subchart's alias
  (`fdsc-edc:`, `scorpio:`, `keycloak:`, `contract-management:`,
  `marketplace:`, `decentralizedIam:`, `did:`, `vault:`,
  `cert-manager:`, `opentelemetry-collector:`). The umbrella chart only
  overrides values; it does not template the subcharts' manifests.
- Pod security context is strict (runAsNonRoot, readOnlyRootFilesystem,
  drop ALL capabilities). Any new container must match that.
- Chart version (`charts/data-space-connector/Chart.yaml` `version:`)
  follows semver; bump minor for additive features.
- Comment density: values keys get one `# --` line (two-three when a
  contract needs it); templates explain *why* in `{{- /* ... */}}` blocks
  above non-obvious logic; helm-unittest suites open with a short header
  comment and one `it:` per behaviour. Java IT classes carry one-line
  Javadoc on public constants and step methods. Match that, no more.

## Pod Scheduling Fields
- The chart templates 11 workloads of its own (6 Deployments, 5 Jobs). Pods
  that come from subcharts are configured by overriding the subchart's own
  values, never by templating them here -- see the subchart rule above.
- Deployments carry the full block: `nodeSelector`, `affinity`,
  `tolerations`, `topologySpreadConstraints`, `priorityClassName`. Jobs carry
  `priorityClassName` only; spreading a single-pod Job is meaningless.
- Always gate with `{{- with }}`, never a bare `if` plus interpolation. An
  unset value (`""`, `[]`, `{}`) renders nothing, so upgrading an existing
  release is a no-op. `tests/scheduling_test.yaml` pins that behaviour.
- Field indentation is 6 spaces with `nindent 8` in every one of the 11
  files, Jobs included: their podSpec is `spec.template.spec`, same depth as
  a Deployment's. Watch out for `backoffLimit`, which sits at 2 spaces on the
  Job spec -- appending after it puts the field on the wrong object.
- Each workload hangs off the key it already uses for the rest of its config:
  `identityhub`, `identityhub.bootstrap` (shared by the bootstrap and
  rotation Jobs), `rainbow`, `dataSpaceConfig`, `statusListServer`,
  `statusListServer.redis`, `registration`, `tracing` (both otel helper
  Jobs), `vault.unattended`.
- The last one sits inside a subchart's values namespace. That is deliberate:
  `vault-unsealer-deployment.yaml` reads `$p := .Values.vault.unattended`. The
  subchart does not declare the key and ships no `additionalProperties: false`
  schema, so the extra key is inert for it.
- `status-list-server-redis.yaml` holds a Deployment and a Service in one
  file. The fields belong to the Deployment, before the `---`.
- CRs are not templated workloads: scheduling for `mongodb.yaml` goes through
  `managedMongo.spec.statefulSet`, and for `trust-anchor/postgres.yaml`
  through `managedPostgres.config` (the Zalando CR has its own
  `podPriorityClassName`).
- `identityhub-rotation-job.yaml` is deliberately not a Helm hook and its name
  is pinned by `bootstrap.rotation.instance`. Changing
  `identityhub.bootstrap.priorityClassName` while a completed rotation Job of
  the same name exists fails the upgrade with "field is immutable" until the
  instance is bumped. The other five Jobs are hooks with
  `before-hook-creation`, so they are recreated.

## Documentation
- Docs are link-checked by `.github/scripts/check-links.sh` (lychee in Docker, `lychee.toml`, offline): every
  relative link and `#anchor` in Markdown must resolve. `doc/README.md` keeps a
  doctoc ToC between the `START doctoc`/`END doctoc` markers -- update it
  when adding a heading.
- Every architectural decision should be documented in the ADR format in the folder doc/adr
- Every new/modified feature should be documented in the README.md or its corresponding markdown document in doc/

## OpenTelemetry Tracing (from ticket-28)
The chart already has a full OTEL tracing integration (chart version 9.1.0):
- Global `tracing:` block in `values.yaml` (line ~2731) controls
  `OTEL_*` env vars on all workloads.
- `opentelemetry-collector` subchart (v0.152.0) deploys an in-cluster
  Collector; its config lives in `values.yaml` under
  `opentelemetry-collector.config:` (line ~2806).
- `_helpers.tpl` has six helpers: `dsc.otel.defaultEndpoint`,
  `dsc.otel.endpoint`, `dsc.otel.resourceAttributes`, `dsc.otel.env`,
  plus per-subchart variants (`dsc.otel.scorpio.envList`,
  `dsc.otel.fdscEdc.envList`, `dsc.otel.keycloak.secretName`, etc.).
- The Collector currently uses the **subchart's built-in ConfigMap**
  (`opentelemetry-collector.configMap.create: true` is the default) with
  a `debug` exporter only. Commented-out examples for Tempo, Jaeger, and
  Honeycomb exporters are in `values.yaml` (line ~2850).
- The subchart supports `configMap.create: false` +
  `configMap.existingName: "<name>"` to use a custom ConfigMap; the
  `existingName` field is tpl-rendered so template expressions work.
  The ConfigMap **must** use the key `relay` for the collector config YAML.
- Tracing tests live in `charts/data-space-connector/tests/tracing_test.yaml`.

## Keycloak / OID4VCI wallet issuance (10.x)
10.x migrated Keycloak to the CloudPirates chart + KC 26.6.x/26.7.x with the
post-26.4 OID4VCI model. Hard-won gotchas (full detail in `doc/release-notes/10-x.md`):
- **Image:** since 10.4.0 the chart runs the upstream default
  `docker.io/keycloak/keycloak:26.7.0` (CloudPirates chart 0.21.19) and sets **no**
  `keycloak.image` override. The old `quay.io/seamware/keycloak:26.6.3` fork is
  obsolete — 26.7.0 carries both the Liquibase changeset
  `26.7.0-verifiable-credential` (fixes `column ... version does not exist` on a
  reused pre-26.4 DB) and the OID4VCI QR-endpoint fix.
- **Keystore path:** since KC 26.6.4 the `java-keystore` realm key provider only
  reads keystores from `/opt/keycloak/data/<realm-name>/`. Both the Keycloak
  container's `extraVolumeMounts` entry and `keycloak.signingKey.storePath` (and
  `elsi.storePath`) must sit inside that folder; the init container may keep
  writing to its own `/did-material` mount of the same emptyDir.
- **Credential encryption:** the issuer advertises request + response encryption.
  Wallets that encrypt must set the JWE `kid` and must not send a top-level `alg`
  in `credential_response_encryption`; the EUDI wallet needs
  `eudi-lib-ios-openid4vci-swift` ≥ 0.40.0. Lissi does not encrypt (unaffected).
  Response encryption is not disableable via config (RSA token key always offers RSA-OAEP).
- **DCQL:** `jwt_vc_json` uses `meta.type_values` (array of string arrays);
  sd-jwt uses `meta.vct_values` (flat array); `credential_sets` must be non-null.
- **Realm import:** KC does not re-import an existing realm — recreate it to apply
  `keycloak.realm.*` changes. Bitnami→CloudPirates upgrades need the keycloak
  StatefulSet deleted (immutable-field change).
- **Wallet preset + per-user VCs:** `keycloak.realm.wallets` (Lissi/EUDI clients);
  `wallets.issueCredentialsToUsers: true` auto-assigns realm VCs to declared users.

## Consent Management (ticket-109)
Migrated from the Prometheus-X consent-manager (Node, MongoDB, shared consent
key, authority APISIX facade routes) to `dsc-consent-manager` (Java,
PostgreSQL, validates VCVerifier JWTs itself; chart
`oci://quay.io/fiware/helm-charts/dsc-consent-manager`, API base `/v1`,
ports 8080 API / 9090 management).
- Pieces: trust-anchor chart (manager, authority consent-facade,
  NetworkPolicies, setup Job, DB); DSC chart only wires the provider side
  (`consent-facade`, `consent-owner-resolver`) and has no `consentManagement`
  key of its own.
- The consent-manager's database comes from the Zalando operator
  (`managedPostgres.config.databases`), which creates it on every sync, on a
  fresh cluster and an existing volume alike. The setup Job only owns the two
  Secrets (`consent-manager-env`, `consent-manager-signing-keys`); its
  ServiceAccount and RBAC are optional
  (`consentManagement.setup.serviceAccount` / `.rbac`).
- k3s scenario: `k3s/consent-trust-anchor.yaml` (2nd DSC release
  `consent-authority` in ns `trust-anchor`: keycloak issuer, VCVerifier
  service `consent-manager`), `k3s/consent-trust-anchor-components.yaml`
  (trust-anchor chart values), `k3s/consent-provider.yaml` (APISIX
  consent-filter plugin, image `quay.io/seamware/consent-plugin`).
  Run: `mvn clean deploy -Pconsent`; IT:
  `mvn clean integration-test -Ptest,consent,consent-test`.
- IT: `it/src/test/java/.../components/Consent{Environment,StepDefinitions}.java`,
  `it/src/test/resources/it/consent_management.feature` (tag `@consent`).
- Docs: `doc/CONSENT_MANAGEMENT.md`, ADR `doc/adr/0008` (which supersedes
  `0001`-`0005`) + index `doc/adr/README.md`.
- The consent-filter plugin source is NOT in this repo; only its tag and
  route config live here.

## Data Space Eventing (ticket-97 epic)
- Docs: `doc/eventing/architecture.md` is the non-normative "how it works"
  (§3 events, §4 trust, §5 delivery, §6 detection, §7-§9 attribution, reaction,
  reconciliation); the decisions are ADRs 0010-0018, not a register in it. The
  design-phase `ticket.md`/`questions.md` were removed in ticket-106.
- Wire contract of record: FIWARE/contract-management `api/dataspace-events.yaml`
  (`POST`/`OPTIONS /events`, `POST /subscriptions`,
  `DELETE /subscriptions/{subscriptionId}`), code in `org.fiware.iam.dataspace.*`.
  It wins over `specification.md`, which wins over `architecture.md`.
- Interop spec: `doc/eventing/specification.md`.
- Participant side in this chart (ticket-102): CM config lives at `contract-management.dataspace.events`
  (Micronaut tree, kebab-case, verbatim). The CM subchart renders it into its own refreshable ConfigMap
  (no `subPath`); the umbrella never templates it. Feature needs CM ≥ 3.5.4: 3.5.3 sends
  `scopeType=DATASPACE_MEMBERSHIP`, which the TIL rejects with 400, and runs no reconciliation.
- TIL `POST /issuer?scope=&scopeType=` -- `scopeType` enum is `dataspace-membership`.
- APISIX routes are a subchart list (`decentralizedIam.odrlAuthorization.apisix.routes`): the
  umbrella cannot inject a gated route, so the events route is a documented snippet.
- CI runs `helm unittest` without `helm dependency build`: suites can only target `templates/`.
- Trust anchor side (ticket-106): the publisher is the `contract-management` of the
  `consent-authority` release (DSC chart, ns `trust-anchor`, identity `did:web:dataspace-authority.org`,
  key secret `dataspace-authority.org-tls`, OperatorCredential in secret `vc-operator-credential`).
- CM 3.5.4 publisher gotchas: chart `notification.enabled: false` does not disable notifications (set
  env `NOTIFICATION_ENABLED=false`, copying the OTEL `additionalEnvVars` list); the TIR watcher reads
  the Micronaut service `services.trusted-issuers-registry` (no URL key under `tir-watcher`); CM trusts
  `X-Userinfo`, so `/subscriptions` needs a gateway route like `/events`. Management port 9090 serves
  `POST /events` (manual publish, returns `subscriptions` count), `GET /participants-removed`
  (report) and `POST /refresh`; there is no reconcile trigger (it runs once after
  `participant-removed.reconcile.initial-delay`, then every `interval`).
- IT: `StandardStepDefinitions`' `@Before("not @consent and not @eidas")` wipes the provider TIL;
  every new tag must be excluded there. In-cluster, `*.127.0.0.1.nip.io` resolves to Traefik (coredns).

## fdsc-edc 2.x multi-dataspace (ticket-202)
- fdsc-edc 2.x runs `controlplane-dcp` as EDC virtual participant contexts,
  with no legacy mode (no `fdsc.participants.*` means DSP returns 404).
  `controlplane-oid4vc` is unchanged: keep its v3 management API and
  `/api/dsp/2025-1`.
- The fdsc-edc chart (umbrella pins `0.7.10`, appVersion 1.8.7) has no 2.x
  chart published, so the image is pinned through
  `fdsc-edc.common.deployment.image.tag: "2.1.1"` -- the oldest 2.x the DSP
  flows work on. The chart has no keys for the new properties. Set them
  via `fdsc-edc.deployment.dcp.config.additionalProperties`: a string rendered
  without indent, so each continuation line needs exactly 4 leading spaces. A
  per-deployment value replaces the `common` one (mergeOverwrite).
- Context id = participant DID, so the IdentityHub STS alias
  `<did>-sts-client-secret` is reused. DSP: `/api/dsp/<ctx>/<profile>/...`;
  management: `.../v5beta/participants/<ctx>/...` with an OAuth2 JWT
  (`edc.iam.oauth2.issuer`/`jwks.url`, scopes `management-api:*`).
- Plan and full fact list: `IMPLEMENTATION_PLAN.md`; upstream reference:
  SEAMWARE/fdsc-edc `docs/multi-dataspace.md`.

## Important Files
- `charts/data-space-connector/Chart.yaml` -- dependency graph (current
  version 10.24.0).

- `charts/data-space-connector/values.yaml` -- ~4190-line config surface;
  top-level sections start at these approximate line numbers:
  `decentralizedIam` (26), `scorpio` (291), `keycloak` (420),
  `tm-forum-api` (1441), `rainbow` (1820), `contract-management` (1911),
  `dataSpaceConfig` (2079), `managedMongo` (2133), `marketplace` (2152),
  `fdsc-edc` (2362), `identityhub` (2973), `tracing` (3752),
  `opentelemetry-collector` (3878), `consent-facade` (4134),
  `consent-owner-resolver` (4161).
- trust-anchor chart -- in its own repo (FIWARE/trust-anchor), published to
  `oci://quay.io/fiware/helm-charts/trust-anchor`. The build pulls it into
  `target/charts/trust-anchor` (pom property `trust-anchor.chart.version`); the IT
  deploys that pulled chart.
- `charts/data-space-connector/templates/_helpers.tpl` -- shared Helm
  partials (`dsc.labels`, `dsc.otel.*`, etc.).
- `charts/data-space-connector/templates/identityhub-deployment.yaml` --
  reference for how env/volumes/initContainers/OTEL agent are wired.
- `charts/data-space-connector/templates/rainbow-deployment.yaml` --
  simpler deployment with init container pattern.
- `pom.xml` + `it/` -- integration test harness.
- `doc/release-notes/10-x.md` -- follow existing format when adding entries.
- `doc/deployment-integration/observability/README.md` -- OTEL tracing docs.

## Local demo (`demo/`)

The laptop demo is maintained on the `local-demo` branch on top of upstream `main`. The sections below are its working
map. Read them before changing anything under `demo/`, the local Marketplace flow, or the k3s values it relies on, and
update them whenever those workflows or their source-of-truth locations change.

Cluster-wide pieces (cert-manager, the Mongo and Postgres operators, the demo CA secret `ca-secret`) live in the
`operators` namespace, see `k3s/operators.yaml`.

### Preserve the working tree

- The repository may intentionally have uncommitted and untracked user changes. Inspect `git status --short` before
  editing and never discard, reset, or overwrite unrelated work.
- Use source files under `charts/`, `k3s/`, `it/src/`, `demo/`, and `doc/`. Do not edit generated Maven output under
  `target/` or `it/target/`.
- Runtime state and logs live under `demo/.state/` and `demo/logs/`. They are diagnostic artifacts, not source.
- `it/bin/` may contain a copied/generated test tree in a local worktree. Treat `it/src/` and the root `pom.xml`/`it/pom.xml`
  as the authoritative sources unless a task explicitly establishes otherwise.

### Canonical entry points

- Project overview and component architecture: `README.md`
- General local deployment: `doc/deployment-integration/local-deployment/LOCAL.md`
- Laptop runner reference: `demo/README.md`
- The demo on a virtual machine, for other people to try: `demo/VM.md` (ADR 0020)
- Canonical MacBook + Android Marketplace walkthrough: `demo/MARKETPLACE_RUNBOOK.md`
- Marketplace component details: `doc/MARKETPLACE_INTEGRATION.md`
- Provider deployment configuration: `doc/deployment-integration/roles/provider/README.md`
- Local provider and consumer values: `k3s/provider.yaml`, `k3s/consumer.yaml`
- Local integration scenarios: `it/src/test/resources/it/local_deployment.feature` and
  `it/src/test/resources/it/local_marketplace.feature`
- Shared Marketplace test implementation: `it/src/test/java/org/fiware/dataspace/it/components/StandardStepDefinitions.java`
- Energy Insights catalog policy template: `it/src/test/resources/policies/energy-insights-portal.json`

### Source and build map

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

### Local demo lifecycle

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

### Local networking and certificates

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

### Marketplace readiness and Energy Insights demonstration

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

The manual Wallet identities are local-development fixtures. They work with a wallet app and, without one, through
**Continue in this browser** on any login page:

- Seller: provider Keycloak, `employee@provider.org` / `test`, credential `user-sd`.
- Buyer: consumer Keycloak, `employee@consumer.org` / `test`, credential `marketplace-user-sd`.

The buyer credential is a holder-bound `LegalPersonCredential` with roles targeted at
`did:web:mp-operations.org`, including `customer`, `REPRESENTATIVE`, and `READER`. The same credential authenticates
Marketplace checkout and Energy Insights access. Issuer and login QRs are short-lived; generate a fresh QR after a
failure or timeout.

### How purchase-gated access works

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

### Entitlement-bearing Marketplace products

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

The shared `createProductOffering(...)` helper deliberately forces these fields because the Java mapper otherwise omits
empty collections. TMForum API 2.x accepts the empty price list but does not store it, so the offering comes back
without `productOfferingPrice`. Charging Backend before 11.10.0 fails the checkout of such an offering with HTTP 500,
which is why `k3s/provider.yaml` pins `marketplace.bizEcosystemChargingBackend` to 11.10.0. Do not remove that pin while
the chart's default is older, and do not assert that the stored offering still contains the empty list.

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

### Energy Insights portal implementation

`demo/mockservice/` is a dependency-free Node 22 application packaged as a standalone Helm chart. Maven renders it
into `rendered/participants/energy-insights` through the `template-energy-insights-portal` execution in `pom.xml`, and
`apply-participants` deploys it. The `helm-install` profile (`k3s/deploy.sh`) does not deploy it.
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

### Browser wallet implementation

`demo/browser-wallet/` signs people in with an email address and Keycloak password, without a wallet app (ADR 0019). It is
packaged and rendered like the portal (`template-browser-wallet` in `pom.xml`); `wallet.js` holds OID4VCI/OID4VP,
`server.js` routes and sessions, `pages.js` HTML.

- Login page button -> `/login` (the page's own query) -> email address, whose domain picks the Keycloak
  (`issuers[].emailDomains`) -> Keycloak code flow with PKCE (client `browser-wallet` in both realms) -> `/share` -> verifier `/api/v1/authorization` -> presentation -> app callback.
- The code flow runs twice: `openid` to learn who signed in, then silently with the credential's scope. Do not merge
  them. Keycloak answers for whoever still has a session, ignoring `login_hint`, and refuses accounts without the
  credential without naming them; either way the wrong person would be signed in or blamed.
- An account needs the client roles and an entry on its **Verifiable credentials** tab. Only users in the realm values get
  that entry automatically (`wallets.issueCredentialsToUsers`). `demo/demo-accounts.sh add` makes an account in the
  running demo by copying the stock `employee` of the company; see "Add demo accounts" in `demo/README.md`.
- Open the verifier login only after the sign-in: it expires after 30 s (VCVerifier `sessionExpiry`).
- `/api/v1/authorization` gives a same-device login only to services with `authorizationType: DEEPLINK`. The
  Marketplace's service has that type for this reason; its QR page is opened by path and ignores it.
- The button is inserted by the verifier's init container `add-browser-wallet-button` in `k3s/provider.yaml`. Its image
  has to match the verifier's version; `marketplace-demo.sh check` compares them after a merge. The page's stylesheet is
  trimmed: a class it does not use itself has no effect, so look at the rendered page after a change.
- Keep the allowlist (`relyingParties`), the callback check, the `Origin` check, and the rule that only claims shown on
  the page are shared. `Referrer-Policy: no-referrer` would break every form (`Origin: null`).
- The verifier's registration job skips services that already exist, and realm values only apply to a new realm: after
  changing either, recreate the cluster.

### Visitor companies

`demo/demo-companies.sh` gives people who try the demo a company each (ADR 0021): a realm `visitor-<n>` in the consumer
Keycloak, made through the admin API while the demo runs. `demo/keycloak-admin.sh` holds what it shares with
`demo/demo-accounts.sh`.

- The names are a contract between four places: the script, `numberedIssuers` in `demo/browser-wallet/values.yaml`,
  `visitorAccessRules` and `visitorDataUrl` in `demo/mockservice`, and the `@visitor` matcher in `demo/vm-demo.sh`.
- The realm is copied from `test-realm` (credential `marketplace-user-sd`, clients `browser-wallet` and the provider's
  DID), without service accounts and without the `admin` role. Keep it that way: these logins are public on a VM.
- Keycloak 26.8 signs an SD-JWT only with a key whose certificate is neither missing nor self-signed
  ("HAIP-6.1.1 violation"). The key comes from a cert-manager `Certificate` with `rotationPolicy: Never` and is posted as
  an `ecdsa-generated` component; `vc.signing_key_id` has to name it. A wrong key is silently replaced by a new one, which
  is why the script compares.
- `status-list-enabled: "false"` has to be set explicitly. Without it the revocation plugin contacts a public server.
- `demo/company-dids` (did-helper, `DID_TYPE=keycloak`) serves `did:web:demo-companies.test:<realm>` for every realm.
- A reset wipes the trusted issuers, the rules and the marketplace. `run_feature` in `demo/marketplace-demo.sh` ends with
  `demo-companies.sh sync` for that reason. The PAP lists 25 policies unless asked for more (`pageSize`), and answers a
  second `PUT` of a policy with 500.
- Contract Management installs a product's `policyConfig` as written. A seller can thereby open anybody's data.

### The demo on a virtual machine

`demo/VM.md` is the runbook and ADR 0020 the reasoning. The cluster is the laptop's; a public domain only changes what
a browser opens.

- `demo/demo-settings.sh` is sourced by every demo script. It reads `DSC_DEMO_BASE_DOMAIN`, `DSC_DEMO_USER_PASSWORD`,
  `DSC_DEMO_TLS` and `DSC_DEMO_ACME_EMAIL` from the environment, then from `demo/vm.env` (not committed), and falls back
  to the laptop's values. `DemoSettings.java` reads the first two for the seed. With nothing set, nothing changes: keep
  it that way, and do not leave a `demo/vm.env` on a laptop.
- Only six hosts move to `<name>.<domain>`: `marketplace`, `energy-insights`, `browser-wallet`, `verifier`,
  `keycloak-consumer`, `keycloak-provider`. DIDs and every other host keep their laptop names, and scripts still reach
  all of them through Squid. A new host that a browser opens has to be added in three places: `demo-settings.sh`,
  `demo/vm/render.sh` and `write_caddyfile` in `demo/vm-demo.sh`.
- `demo/vm/render.sh` writes the renamed values and the cluster's DNS rewrite to `demo/.state/render`; `local-demo.sh
  run` hands them to Maven through the `deploy.*` properties of `pom.xml`. Do not edit the rendered files, and do not
  add the public names to `k3s/*.yaml`.
- The edge proxy (`demo/vm-demo.sh edge`, container `dsc-demo-edge`, state in `demo/.state/edge`) is an allowlist for
  those six hosts and the only thing that may listen on a public interface. Never publish Traefik or Squid: the policy,
  trust, catalogue and management APIs behind them have no login. Of the Keycloaks only the sign-in and sign-out
  pages and `/resources/*` are forwarded: the realm values carry service-account secrets, so the token, credential,
  account and admin endpoints must stay inside. `demo/vm-demo.sh check` proves both the allowlist and the refusals;
  extend it with the edge.
- Caddy matches a decoded, tidied path and forwards the raw one, and Keycloak reads the two differently: every matcher
  for the Keycloaks needs the `not vars_regexp` line that refuses encoded and dotted paths.
- With a public domain the cluster's ports 8080, 8443 and 8888 bind to `127.0.0.1` (`deploy.portAddress`). The plugin
  cannot do that for the Kubernetes API port 6443, which is why the runbook requires a firewall.
- `render.sh` replaces the fixture password `test` in the realm values with `DSC_DEMO_USER_PASSWORD`. It matches the
  exact line `"value": "test"`; keep new fixture accounts in that form.
- The domain and the password are written into the realms and the verifier's registrations when a cluster is created.
  Changing either takes `vm-demo.sh down` and `up`.
- Rehearse on a laptop with `DSC_DEMO_SETTINGS_FILE=<file>` pointing at settings for `dsc-demo.localhost` and
  `DSC_DEMO_TLS=internal`; browsers resolve that domain to the machine itself. The edge then serves certificates of its
  own CA, so drive a browser that ignores certificate errors and uses no proxy.
- The closest rehearsal of a hosted machine is an OrbStack machine, see "In an OrbStack machine" in `demo/VM.md`. It
  must not be an `--isolated` one: without `/dev/kmsg` the kubelet exits. Debian and Ubuntu differ from macOS in ways the
  scripts have tripped over: Maven colours its output in a pipe, and the JDK's directory ends in the architecture.
- A wallet app on a phone is not supported there: the DIDs and status lists are not published.

### Adding another arbitrary protected service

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

### Known demo behavior and diagnostics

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

### Validation expectations

Run checks proportional to the files changed. Common commands are:

```shell
git diff --check
bash -n demo/local-demo.sh demo/marketplace-demo.sh demo/prepare-wallet-apk.sh
bash -n demo/demo-settings.sh demo/demo-accounts.sh demo/vm-demo.sh demo/vm/render.sh demo/vm/bootstrap.sh
bash -n demo/demo-companies.sh demo/keycloak-admin.sh
node --check demo/mockservice/server.js
node --test demo/mockservice/test/server.test.js
helm lint demo/mockservice
helm template energy-insights demo/mockservice --namespace provider --skip-tests
(cd demo/browser-wallet && npm run check && npm test)
helm lint demo/browser-wallet
helm template browser-wallet demo/browser-wallet --namespace provider --skip-tests
helm lint demo/company-dids
helm template company-dids demo/company-dids --namespace consumer --skip-tests
```

For Java/Cucumber or deployment changes, use JDK 17 and the relevant Maven profile/scenario rather than silently
substituting a newer JDK. Avoid rerunning destructive `--reset` commands against an interactive purchase in progress.
The focused Marketplace feature can be run against an existing cluster with:

```shell
mvn -pl it resources:testResources -Ptest
mvn -pl it integration-test -Plocal-test \
  -Dcucumber.features="file:$(pwd)/it/src/test/resources/it/local_marketplace.feature"
```

### Editing conventions for this repository

- Keep the demo shell scripts compatible with Bash 3.2 shipped by macOS.
- Keep secrets and bearer material out of logs, test failure messages, browser HTML, and command output.
- Prefer deterministic exact-name assertions over relying on Marketplace list ordering.
- Preserve the distinction between public demo-only diagnostic ingresses and the protected production-style route.
- When changing Helm values, check rendered manifests as well as YAML syntax.
- When changing a Marketplace product shape, test both cart behavior and checkout; catalog creation alone is not enough.
- Update the canonical runbook whenever manual Wallet, proxy, credential, callback, or order steps change.
