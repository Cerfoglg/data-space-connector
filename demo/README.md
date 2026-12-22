# Local laptop demo

This runner deploys the repository's Minimum Viable Data Space and executes the focused, canonical Cucumber example. It demonstrates two participants and a trust anchor, credential issuance, policy and entity creation, authenticated access to provider data, and rejection of unauthenticated access. The cluster is deliberately left running after the test so it can be inspected and demonstrated.

The implementation wraps the existing [`local_deployment.feature`](../it/src/test/resources/it/local_deployment.feature) and Maven profiles; it does not maintain a second deployment recipe. For the component-level explanation and manual API examples, see the [local deployment guide](../doc/deployment-integration/local-deployment/LOCAL.md).

To let other people try the demo from their own computers, see [Run the demo on a virtual machine](./VM.md).

## Requirements

- macOS or Linux
- Docker with at least 16 GiB available to its engine; more than 24 GiB is recommended
- JDK 17 and Maven 3.6.3 or newer
- `kubectl` 1.31 or newer
- At least 10 GiB free disk; 20 GiB is recommended
- Internet access for Maven artifacts, Helm, charts, generated API inputs, and container images; the first run downloads the most data

`curl`, `jq`, and `openssl` are not needed by the focused Cucumber flow, but they are required by the Marketplace readiness and preparation commands. `yq` remains optional. A host Helm installation is not required: Maven downloads and uses Helm 3.17.3.

The runner prefers JDK 17 even if the default `java` is newer. On macOS it discovers `/usr/libexec/java_home -v 17` and Homebrew's `openjdk@17`; on Linux it checks the conventional `/usr/lib/jvm` locations. This avoids known compilation failures with this repository's Lombok version on very new JDKs. It changes neither shell configuration nor the global `JAVA_HOME`. To choose a runtime explicitly:

```bash
DSC_DEMO_JAVA_HOME=/path/to/jdk-17 ./demo/local-demo.sh doctor
```

## Run the demonstration

From the repository root:

```bash
./demo/local-demo.sh doctor
./demo/local-demo.sh
```

`run` is the default command, so the second line is equivalent to:

```bash
./demo/local-demo.sh run
```

The preflight checks required tool versions, the exact Java Maven will use, Docker connectivity and memory, host ports `6443`, `8080`, `8443`, and `8888`, and free disk. It stops before modifying anything if a required check fails.

The runner then invokes this repository-owned flow exactly:

```bash
mvn clean integration-test -Ptest,local-test \
  -Dhelm.version=3.17.3 \
  -Dcucumber.features=classpath:it/local_deployment.feature
```

Expect 5-10 minutes on a warm machine and longer on the first pull. Output streams to the terminal. Completed timestamped logs are stored in `demo/logs/`, outside Maven's `target` directories, so later `mvn clean` runs do not erase them. On failure the runner also writes a timestamped post-mortem with Docker state, nodes, pods, workloads, events, and pod descriptions. It does not tear the failed cluster down, preserving evidence for inspection.

For the complete clean-start Marketplace walkthrough on a MacBook and Galaxy phone—including the isolated browser proxy, phone proxy, prepared Wallet, exact credentials, seller/buyer flow, recovery, and cleanup—follow the [Marketplace demo runbook](./MARKETPLACE_RUNBOOK.md). It is the canonical repeatable procedure; the sections below are command reference.

## Explore the running cluster

```bash
./demo/local-demo.sh status
```

The command automatically uses `it/target/k3s.yaml` (the integration-test flow) or `target/k3s.yaml` (the documented `local` Maven flow) and prints nodes and all pods. To use `kubectl` directly after this runner:

```bash
export KUBECONFIG="$(pwd)/it/target/k3s.yaml"
kubectl get pods --all-namespaces
```

Useful direct browser/API diagnostic endpoints are:

- Marketplace UI (view-only diagnostic): `https://marketplace.127.0.0.1.nip.io/`
- Energy Insights portal (view-only diagnostic): `https://energy-insights.127.0.0.1.nip.io/`
- Consumer Keycloak: `https://keycloak-consumer.127.0.0.1.nip.io/`
- Trust registry: `https://tir.127.0.0.1.nip.io/v4/issuers`
- Provider data gateway: `https://mp-data-service.127.0.0.1.nip.io/`
- Provider PAP (demo-only direct access): `https://pap-provider.127.0.0.1.nip.io/policy`
- Provider Scorpio (demo-only direct access): `https://scorpio-provider.127.0.0.1.nip.io/ngsi-ld/v1/entities`

The Marketplace's interactive Login flow must use the portless URL `https://marketplace.127.0.0.1.nip.io/` in a browser configured with the HTTP proxy `127.0.0.1:8888`. The Energy Insights portal likewise uses the portless `https://energy-insights.127.0.0.1.nip.io/` URL. Their verifier and callback URLs are portless, so opening a direct `:8443` endpoint can display a page but cannot complete authentication. In this local profile, **Register** is a shortcut to consumer Keycloak credential onboarding; seller onboarding uses the provider Keycloak link in the guide.

Verify the server-side prerequisites, then prepare the concrete Wallet-gated Energy Insights portal:

```bash
./demo/marketplace-demo.sh check
./demo/marketplace-demo.sh portal-prepare --reset
```

`portal-prepare --reset` deliberately replaces local Marketplace test data, publishes `M&P Energy Insights Portal Access`, creates its protected report, and proves that the purchase policy is absent. Open `https://energy-insights.127.0.0.1.nip.io/` through the browser proxy and log in with the consumer's `marketplace-user-sd` Wallet credential to show the denied page. Purchase that exact offering in the Wallet-backed Marketplace, complete its order as the provider, and then run:

```bash
./demo/marketplace-demo.sh portal-after
```

The final command waits for policy provisioning. Refresh the existing portal session to replace the denied page with the protected EnergyReport dashboard; no second credential or CLI wallet is involved. The former `api-*` command names remain compatibility aliases. The [Marketplace demo runbook](./MARKETPLACE_RUNBOOK.md) provides the exact start-to-finish sequence; the broader [Marketplace integration guide](../doc/MARKETPLACE_INTEGRATION.md) explains the components. The `seed --reset`, `test --reset`, and `prepare --reset` commands remain useful for the K8S entitlement regression examples.

### Sign in without a wallet app

Every login page of the demo has a **Continue in this browser** button below its QR code. It leads to the browser wallet, which asks for an email address, opens the login page of that person's company, fetches the same credential a phone would hold, and presents it. No phone, proxy on a phone, or prepared APK is needed:

| Role | Company | Account |
| --- | --- | --- |
| Buyer | Fancy Marketplace | `employee@consumer.org` / `test` |
| Seller | M&P Operations | `employee@provider.org` / `test` |

The part after the `@` decides whose Keycloak asks for the password. The wallet then shows what it is about to share; confirm with **Share and sign in**. It remembers the account for 30 minutes, so the next login needs only that click. To change between buyer and seller, choose **Use another account** there.

The service is [`browser-wallet/`](./browser-wallet), a dependency-free Node application packaged like the portal and deployed with it. Its [`values.yaml`](./browser-wallet/values.yaml) lists the companies people can sign in at, with their email domains, and the only apps it starts a login for; a new app has to be added there. Keys and credentials stay in the memory of its single replica, so a restart signs everybody out. Because they are on the server and not on a person's device, use it only with demo identities. [ADR 0019](../doc/adr/0019-browser-wallet-for-the-laptop-demo.md) records why it works this way.

`demo/marketplace-demo.sh check` covers the button, the password pages of both companies, and the login of both apps. The `helm-install` profile deploys neither the portal nor the browser wallet, so the button leads nowhere there.

#### Add demo accounts

A purchase belongs to the company, not to the person who made it: everybody at that company whose credential has the `READER` role can open what one of them bought, and colleagues see each other's orders in the Marketplace. Testers who should each start at "Access denied" need a company of their own.

**Another person, in the running demo.** The address decides the company: `@consumer.org` buys at Fancy Marketplace, `@provider.org` sells at M&P Operations.

```bash
./demo/demo-accounts.sh add alice@consumer.org --first Alice --last Example
./demo/demo-accounts.sh list
./demo/demo-accounts.sh remove alice@consumer.org
```

`add` gives the account the roles, groups and verifiable credentials of that company's `employee` and prints a generated password once; `--password` sets one instead. `remove` deletes only accounts that `add` created.

The same by hand, for a buyer: open `https://keycloak-consumer.127.0.0.1.nip.io/admin/master/console/#/test-realm/users` in the proxied browser and sign in as `keycloak-admin`. This prints the password:

```bash
kubectl --kubeconfig it/target/k3s.yaml -n consumer get secret issuance-secret -o jsonpath='{.data.keycloak-admin}' | base64 -d
```

1. Add a user with an email address that ends in `@consumer.org`, a first name, and a last name.
2. Set a password on the **Credentials** tab, with **Temporary** off.
3. On the **Role mapping** tab, assign the client roles `customer`, `REPRESENTATIVE`, and `READER` of `did:web:mp-operations.org`.
4. On the **Verifiable credentials** tab, choose **Create verifiable credential** and select `marketplace-user-sd`. Without it the password works, but the wallet reports that the account has no credential.

**For every new cluster.** Accounts added either way disappear with the cluster. To keep one, copy the `employee` entry under `keycloak.realm.users` in [`k3s/consumer.yaml`](../k3s/consumer.yaml) and change its username, names, email, and password. New clusters give every user listed there the credentials automatically.

**Another company.** Use a [visitor company](#add-visitor-companies). A company of any other kind needs its own Keycloak realm, identity (DID), and entry in the trust registries. Once those exist, add it to `config.issuers` in the wallet's [`values.yaml`](./browser-wallet/values.yaml) with its `emailDomains`; a domain can belong to one company only.

#### Add visitor companies

A visitor company is for one person who tries the demo. It starts without purchases, sees only its own orders and offers, and can both buy and sell. It is a realm in Fancy Marketplace's Keycloak with an identity, trust entries, and a sample report of its own; [ADR 0021](../doc/adr/0021-visitor-companies-as-realms-of-one-keycloak.md) explains the choice.

```bash
./demo/demo-companies.sh add 2              # prints the sign-ins
./demo/demo-companies.sh list --passwords
./demo/demo-companies.sh remove visitor-1
```

- **Sign in** as `tester@visitor-1.test` with **Continue in this browser**, in the Marketplace and in the portal.
- **Its data** is at `https://energy-insights.127.0.0.1.nip.io/data/1`. The company itself can open it, everybody else after buying it.
- **To sell it**, follow `https://energy-insights.127.0.0.1.nip.io/data/1/sell`, which holds the two texts the product form asks for.

The companies are saved in `demo/.state/companies`, which only you can read. A reset brings them back without their orders and offers. After `down` and `run`, they return with the next `marketplace-demo.sh ... --reset`, or with `./demo/demo-companies.sh sync`. The number of a removed company is not used again.

Cluster from before this was added? Recreate it: the service that publishes the identities is part of the deployment.

### Sign in with an Android wallet

Before using an Android wallet against the local certificates, create the CA-aware development APK while the cluster is running:

```bash
./demo/prepare-wallet-apk.sh
```

The helper verifies the pinned upstream EUDI Wallet and patching tools, embeds only the current `cert-manager` demo CA in Android's debug trust configuration, signs the result with a stable development key, and writes `demo/.state/wallet/EUDI-wallet-FIWARE-local.apk`. It needs no Android Studio; the first run downloads about 505 MB and uses roughly 2 GiB of temporary disk space.

The stock EUDI APK cannot use this cluster directly: it targets a modern Android version but does not opt into a custom or user-installed CA. Uninstall that stock APK before installing the locally prepared APK for the first time because their signatures differ. If recreating the cluster rotates its CA, rerun the helper, install the new output, and reissue both demo credentials; credentials retained from the old issuer state must not be reused. Use this debug Wallet only with the supplied demo identities and remove it after the demonstration.

The certificates are generated for local development and are not trusted by the host. Accept the browser warning for this local environment or use `curl -k`, for example:

```bash
curl -ks https://tir.127.0.0.1.nip.io:8443/v4/issuers | jq .
```

The automated Java flow and the interactive Marketplace authentication flow use Squid at `localhost:8888`, which is why their URLs omit the explicit `:8443` port.

## Collect diagnostics and component logs

Every form saves a timestamped file under `demo/logs/` and also prints it:

```bash
# Cluster state, events, and pod descriptions
./demo/local-demo.sh logs

# Add the last 200 lines from all containers in all pods
./demo/local-demo.sh logs --all

# Add logs for all pods in one namespace
./demo/local-demo.sh logs provider

# Add logs for one pod or Kubernetes resource
./demo/local-demo.sh logs provider deployment/provider-apisix
```

Use `status` first to discover current namespaces, pod names, and workload names.

## Clean up

The exact normal cleanup is:

```bash
./demo/local-demo.sh down
```

Teardown calls the k3s Maven plugin's `k3s:rm` goal using the recorded deployment profile. It does not use broad Docker cleanup commands. The image cache is preserved by default, making subsequent starts faster. To remove it together with the cluster:

```bash
./demo/local-demo.sh down --purge-cache
```

Choose `--purge-cache` while this checkout's container still exists. Once the container has been removed, the plugin's globally named cache volume cannot be attributed safely to one checkout, so the runner refuses to delete it.

The Maven plugin uses the global Docker name `k3s-maven-plugin`. To protect other clones, the runner serializes create/remove operations with a per-user host lock and stores the exact container ID plus a checkout-specific marker under the ignored `demo/.state/` directory and inside the container. The identity is also tied to this checkout's filesystem object, so copying `.state` does not copy cleanup authority. It never overwrites a different checkout's marker, and `down` removes a container only when ownership matches. For an unmarked cluster created from this checkout before the runner existed, it can establish ownership only by successfully reaching the live localhost cluster with this repository's generated kubeconfig. Otherwise it refuses cleanup. A container created during a partial runner startup is recorded on exit, so it remains safely removable.

## Common preflight failures

- **Ports or the global k3s container occupied:** if it is an earlier run from this checkout, use `./demo/local-demo.sh down`. If another checkout owns it, use that checkout for cleanup.
- **Docker memory:** raise Docker Desktop's or the alternate engine's VM memory allocation to at least 16 GiB, preferably 24 GiB or more.
- **Docker unreachable:** start Docker Desktop on macOS or the Docker service on Linux.
- **Java too new:** install JDK 17 or set `DSC_DEMO_JAVA_HOME` for this invocation. The runner will use it only for Maven.
- **Linux networking:** if warned about `br_netfilter`, run `sudo modprobe br_netfilter` before retrying.
