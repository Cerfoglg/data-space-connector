# Run the demo on a virtual machine

The [laptop demo](./README.md) is reached only from the laptop that runs it. This guide puts the same demo on a virtual machine, so that other people can try it from their own computers with nothing but a browser: no proxy, no certificate warning, no wallet app. They sign in with **Continue in this browser** and an account you give them.

It is a trial environment for demo identities. It has not been run on a hosted virtual machine yet: everything below was rehearsed on a laptop and in a Linux machine on that laptop, with stand-in domains and the edge proxy's own certificates. [What was and was not tested](#what-was-tested) lists the difference.

## How it works

```text
tester's browser --443--> edge proxy --127.0.0.1:8443--> ingress controller --> six services
                          (six hosts, public certificates)

operator --ssh tunnel--> Squid on 127.0.0.1:8888 --> ingress controller --> every service
```

The cluster is the laptop's cluster. Three things change when a domain is configured:

- **Six hosts get public names.** They are the ones a browser opens during a sign-in and a purchase:

  | Public host | What it is |
  | --- | --- |
  | `marketplace.<domain>` | Marketplace |
  | `energy-insights.<domain>` | Energy Insights portal |
  | `browser-wallet.<domain>` | Sign-in without a wallet app |
  | `verifier.<domain>` | Login pages of both apps |
  | `keycloak-consumer.<domain>` | Password page of the buyer's company |
  | `keycloak-provider.<domain>` | Password page of the seller's company |

  Every other host keeps its laptop name, such as `pap-provider.127.0.0.1.nip.io`.
- **An edge proxy publishes those six hosts and nothing else.** It is a Caddy container on the machine, outside the cluster, and it obtains publicly trusted certificates for them. Of the two Keycloaks it forwards only the pages people sign in and out on: the admin consoles, the account pages and the endpoints that hand out tokens and credentials are not public. The policy, trust, catalogue and management APIs of the cluster have no login of their own, which is why they stay behind the proxy.
- **The cluster's own ports listen on `127.0.0.1`.** Operators reach everything through an SSH tunnel.

[ADR 0020](../doc/adr/0020-public-edge-for-the-demo-on-a-virtual-machine.md) records why it is built this way.

## What you need

- **A machine** with Ubuntu 22.04 or 24.04, or Debian 12. The installer needs the distribution to package JDK 17. 8 vCPU, 32 GiB of memory and 50 GiB of disk leave headroom; 4 vCPU and 16 GiB is the least the cluster runs with. The rehearsal ran on arm64; x86-64 is what upstream's tests run the cluster on, and the images the demo adds are published for both.
- **A public IPv4 address that does not change** when the machine restarts.
- **A domain you control**, and one DNS record in it: `*.<domain>` pointing at that address. Every public host is one label below the domain, so the single wildcard record covers them. A subdomain kept for the demo, such as `dsc-demo.example.com`, is a good choice: inside the cluster, every name below the domain is answered with the demo's ingress controller.
- **A firewall in front of the machine** that lets in TCP 80 and 443 from everywhere, TCP 22 from your own addresses, and nothing else. This is required, not a precaution: the cluster's Kubernetes API port, 6443, listens on every interface of the machine. It has to be the provider's firewall, such as a security group: Docker publishes ports past a firewall on the machine itself, `ufw` included.

On AWS, for example: an `m7i.2xlarge` (or `m7g.2xlarge` for arm64) with a 50 GiB gp3 volume, an Elastic IP, a security group with those three rules, and a Route 53 record `*.dsc-demo.example.com` of type A for the Elastic IP. Nothing in the setup is specific to AWS.

## Set it up

1. **Install the prerequisites.** The `vm-demo` branch is not part of the upstream repository, so push it to a repository the machine can read first. Then, on the machine, as a user who may use `sudo`:

   ```bash
   sudo apt-get update && sudo apt-get install -y git   # not every image has it
   git clone --branch vm-demo <your repository's URL> data-space-connector
   cd data-space-connector
   sudo ./demo/vm/bootstrap.sh
   ```

   The script installs Docker Engine, JDK 17, Maven, kubectl and the small tools the demo scripts use, and adds you to the `docker` group. Log out and in again afterwards.

2. **Name the domain.**

   ```bash
   ./demo/vm-demo.sh init dsc-demo.example.com --email you@example.com
   ```

   This writes `demo/vm.env`, which is not committed, with a generated password for the demo accounts. Every demo script reads that file from now on. The email address is handed to the certificate authority and can be left out.

3. **Check.**

   ```bash
   ./demo/vm-demo.sh doctor
   ```

   It verifies that the six names resolve, that ports 80 and 443 are free, and the prerequisites of the cluster.

4. **Deploy.**

   ```bash
   ./demo/vm-demo.sh up
   ```

   This deploys the cluster, seeds the Marketplace with its three offerings, creates five [visitor companies](#visitor-companies), starts the edge proxy, and checks what the proxy publishes and what it refuses. Expect 15 to 30 minutes on a new machine, most of it downloads. It ends with the addresses and accounts to hand out.

`up` waits until the edge proxy has a certificate for each of the six hosts, which a public certificate authority issues within a minute or two.

## Accounts

Nobody can register. Neither realm allows it, and the Marketplace's **Register** link leads to a page of the buyer company's Keycloak that the edge proxy does not publish. You hand the accounts out.

### Visitor companies

Give everybody who tries the demo a company of their own. It starts without purchases, sees only its own orders and offers, and can both buy and sell. `up` creates as many as `DSC_DEMO_COMPANIES` in `demo/vm.env` says, five unless changed, and prints their sign-ins.

```bash
./demo/demo-companies.sh list --passwords    # what to hand out
./demo/demo-companies.sh add 3               # more, while the demo runs
./demo/demo-companies.sh remove visitor-2    # with its offers, data and access rules
```

Hand out one company per person, and remove it after the visit. Its number is not used again, so nobody inherits what somebody else bought. The sign-ins are saved in `demo/.state/companies` on the machine and stay valid after a reset or a new cluster; the orders and offers do not survive either.

The companies are called `visitor-1`, `visitor-2` and so on. Keep it that way, and do not enter real names, addresses or company names anywhere in the demo: other visitors see each other's offers.

### The two stock companies

Fancy Marketplace buys and M&P Operations sells. `up` prints their accounts:

| Role | Sign in as | Company |
| --- | --- | --- |
| Buyer | `employee@consumer.org` | Fancy Marketplace |
| Seller | `employee@provider.org` | M&P Operations |

Both have the password `DSC_DEMO_USER_PASSWORD` of `demo/vm.env`.

**More people in one of them.** On the machine:

```bash
./demo/demo-accounts.sh add alice@consumer.org --first Alice --last Example
./demo/demo-accounts.sh add bob@provider.org
./demo/demo-accounts.sh list
./demo/demo-accounts.sh remove alice@consumer.org
```

The address decides the company: `@consumer.org` buys, `@provider.org` sells, and the part before the `@` is yours to choose. `add` gives the account the roles, groups and verifiable credentials of that company's `employee`, and prints a generated password once. Somebody who plays both sides needs an account at each company. `remove` deletes only accounts that `add` created; a session that is already open lasts until it expires.

These accounts live in the cluster and go with it: add them again after `down` and `up`. Accounts under `keycloak.realm.users` in `k3s/consumer.yaml` and `k3s/provider.yaml` are created with every new cluster instead, with the password of `demo/vm.env` in place of `test`.

On any login page, people choose **Continue in this browser**, type their email address, and then their password on their company's page.

**Everybody at a company shares its purchases.** A purchase belongs to the company, not to the person: all buyers of Fancy Marketplace see the same orders and can open what one of them bought. To show that company at "Access denied" again, reset the demo with `./demo/marketplace-demo.sh portal-prepare --reset`. That removes every order and offering, those of the visitor companies too, so agree on it with the people who are using the demo. Accounts and visitor companies stay.

## What a visitor does

Send people their sign-in, the addresses, and the parts below that fit. On every login page they choose **Continue in this browser** below the QR code, enter their address, such as `tester@visitor-3.test`, then their password, and choose **Share and sign in**.

**See your own data.** Open `https://energy-insights.<domain>/data/3`, with your company's number. Nobody else can open it yet; try the number of another company.

**Sell it.** Open `https://energy-insights.<domain>/data/3/sell` and follow the steps. It takes a catalogue, a product with the two texts from that page, and an offer. With the procurement mode **Automatic**, buyers get access as soon as they order; with **Manual**, you complete each order yourself.

**Buy something.** Open `https://marketplace.<domain>/`, log in, and under **Browse services** choose **Add to cart** on the offer of another visitor company. Accept its terms, open the cart, choose **Proceed to purchase**, add a billing address, and choose **Checkout**. Invent the address; the phone number has to be a possible one, such as `+44 2079460123`, which is reserved for films. Once the seller has completed the order, the seller's data opens at `https://energy-insights.<domain>/data/<their number>`.

**Without other visitors around**, let one person have two companies, in browser windows that do not share cookies, or let them buy *M&P Energy Insights Portal Access* and complete the order for them as described next.

### The same with the two stock companies

This is the story of the laptop demo. The buyer and the seller need browser windows that do not share cookies, such as a normal and a private one.

1. **See the denial.** Open `https://energy-insights.<domain>/` and choose **Sign in**, then **Continue in this browser** below the QR code. Enter the buyer's email address, then the password on Fancy Marketplace's page, and choose **Share and sign in**. The portal answers that there is no access yet.
2. **Buy.** Open `https://marketplace.<domain>/` and choose **Login**, **Continue in this browser** and **Share and sign in**. Under **Browse services**, choose **Add to cart** on *M&P Energy Insights Portal Access* and confirm in the side panel. Open the cart, choose **Proceed to purchase**, add a billing address, and choose **Checkout**. Any address will do; the phone number has to be valid for the country code in front of it. The order is listed as *Unchecked*.
3. **Fulfil, as the seller.** In the other window, log in to the Marketplace with the seller's email address. Open `https://marketplace.<domain>/product-orders`, choose **As Provider**, and open the order with the eye icon. Use the green button of its item three times, each confirmed with **Yes, Confirm**, until the order is *completed*.
4. **See the report.** In the buyer's window, reload `https://energy-insights.<domain>/dashboard`. Within a minute it shows the energy report.

[The laptop runbook](./MARKETPLACE_RUNBOOK.md#11-prove-denial-then-buy-the-offering) explains what happens behind each step.

## Operate it

Everything that is not one of the six public hosts is reached through Squid, which listens on the machine's loopback interface. From your own computer:

```bash
ssh -L 8888:127.0.0.1:8888 <user>@<machine>
```

A browser profile with the HTTP proxy `127.0.0.1:8888` then reaches every host of the demo, as on the laptop, including the two Keycloak admin consoles at `https://keycloak-consumer.<domain>/admin/master/console/` and `https://keycloak-provider.<domain>/admin/master/console/`. That browser sees the demo CA's certificates and warns about them. Keep it apart from the browser you test the public addresses with.

On the machine, the laptop's commands work unchanged and read the same `demo/vm.env`:

```bash
./demo/vm-demo.sh status                       # cluster, edge proxy, addresses
./demo/vm-demo.sh check                        # what the edge publishes and refuses
./demo/demo-companies.sh list                  # the visitor companies
./demo/demo-accounts.sh list                   # who can sign in at the stock companies
./demo/marketplace-demo.sh check               # readiness of the Marketplace and the sign-in
./demo/marketplace-demo.sh portal-prepare --reset
./demo/marketplace-demo.sh portal-after
./demo/local-demo.sh logs provider deployment/browser-wallet
./demo/vm-demo.sh edge logs
./demo/vm-demo.sh down
```

- **Rebuild the cluster about once a month**, with `down` and `up`, and never let it get older than 60 days. The certificates that hold the signing keys of the two stock companies are renewed then, with new keys, and Keycloak keeps signing with the old ones: sign-ins are expected to fail from that moment. A rebuild also clears old orders. The visitor companies come back with the same sign-ins.
- **After a restart of the machine** the edge proxy comes back and the cluster's container stays stopped. Run `./demo/vm-demo.sh down` and `./demo/vm-demo.sh up`. The certificates are kept in `demo/.state/edge` and the visitor companies in `demo/.state/companies`; orders, carts and the accounts you added are not.
- **To change the domain or the password**, edit `demo/vm.env`, then `down` and `up`. Both are part of the realms and of the verifier's identity, which are only written when a cluster is created.
- **To update the demo**, `git pull`, then `down` and `up`.
- **To take it offline but keep the cluster**, `./demo/vm-demo.sh edge down`. `edge up` publishes it again.

## Without a domain

A name from a wildcard DNS service, such as `<address>.sslip.io` or `<address>.nip.io`, resolves without a domain of your own. Certificate authorities count the certificates of everybody who uses such a service together, so a request for a publicly trusted one is often refused. Use the edge proxy's own certificates there, and expect a browser warning for each of the six hosts:

```bash
./demo/vm-demo.sh init 203-0-113-10.sslip.io --tls internal
```

The same works on a laptop, to rehearse a change without a virtual machine. `dsc-demo.localhost` is a domain that browsers resolve to the laptop itself:

```bash
./demo/vm-demo.sh init dsc-demo.localhost --tls internal
./demo/vm-demo.sh up
```

The edge proxy uses the host's network, which Docker Desktop only offers when "host networking" is enabled in its settings. Remove `demo/vm.env` afterwards, or the laptop demo keeps deploying for that domain.

### In an OrbStack machine

On a Mac with [OrbStack](https://orbstack.dev), a Linux machine of its own is the closest rehearsal of a hosted one: every step of [Set it up](#set-it-up) runs as written, and nothing touches the checkout on the Mac. Stop a laptop demo first, because OrbStack forwards the machine's ports to the same ports of the Mac.

```bash
orb create --user demo ubuntu:24.04 dsc-demo-vm
orb info dsc-demo-vm | grep IPv4      # e.g. 192.168.139.177
orb -m dsc-demo-vm                    # a shell in the machine; run `cd` first, it opens in the Mac's folder
```

In step 2, name the domain after that address: `./demo/vm-demo.sh init 192-168-139-177.sslip.io --tls internal`. The Mac's browsers then reach the demo with no proxy, after a certificate warning for each host.

- **Not with `--isolated`.** An isolated machine has no `/dev/kmsg` and refuses the priorities Kubernetes gives its pods; the cluster stops seconds after it starts, and Maven reports `Status 409: container ... is not running`.
- **The network can see it.** With OrbStack's *Expose ports to LAN* for machines enabled, ports 80, 443 and 6443 of the machine are also open on the Mac's own address. `orb config set machines.expose_ports_to_lan false` closes them, for all machines.
- `orb delete dsc-demo-vm` removes the machine and everything in it.

## Limits

- **Demo identities only.** The browser wallet holds every signed-in person's key and credential on the server, and the stock accounts share one password. Every seller account of M&P Operations is an administrator of the Marketplace, as the stock seller is; the visitor companies are not.
- **A visitor who sells is hosted.** Their data sits behind the gateway and the policy engine of M&P Operations. In a real data space every provider runs its own and keeps control of its data; say so to people who come as providers.
- **Sellers can open each other's data.** The rule in a product is installed as the seller wrote it, whatever data it names, and an order for that product then opens that data. Keep nothing but sample data in the demo.
- **Of M&P Operations' offerings, only Energy Insights ends in a browser.** The two K8S offerings sell access to an API, which is not one of the six public hosts. They can be ordered, and used through the tunnel only.
- **One cluster, no backups.** State lives in the cluster and goes with it.
- **No wallet app.** The DIDs and status lists a phone would have to read are not published, and the verifier signs its requests with a certificate of the demo CA. [The laptop demo](./MARKETPLACE_RUNBOOK.md) remains the place for a wallet on a phone.
- **Public means public.** Anybody who knows the address sees the Marketplace's catalogue and the login pages. Signing in takes an account.
- **The Marketplace's pages call other sites.** Its stock front end loads fonts, a script library and placeholder images from third parties and reports to a LinkedIn tracking address. That is the Business API Ecosystem image as published, on the laptop too; tell the people you invite if that matters to them.

## Troubleshooting

- **A browser cannot connect, or the certificate is not trusted.** `./demo/vm-demo.sh edge logs` shows why a certificate was not issued; the usual causes are a DNS record that does not point at the machine yet, or port 80 or 443 closed in the firewall.
- **`up` or `edge up` stops with "no certificate".** The lines it prints from the edge proxy name the reason. Fix the DNS record or the firewall and run `./demo/vm-demo.sh edge up` again; the cluster keeps running.
- **`check` reports that Keycloak names itself differently.** The cluster was deployed before the domain was set or changed. `down`, then `up`.
- **A login ends on a page of `127.0.0.1.nip.io`.** A host that a browser opens is missing from the six. It has to be added to `demo/demo-settings.sh`, `demo/vm/render.sh` and the edge's configuration in `demo/vm-demo.sh`.
- **A visitor company cannot sign in.** `./demo/demo-companies.sh list` shows whether the demo has it; `sync` brings back what is missing.
- **Everything else:** [the laptop demo's diagnostics](./README.md#collect-diagnostics-and-component-logs) apply as they are.

## What was tested

The visitor companies, rehearsed on a laptop with `dsc-demo.localhost` and the edge proxy's own certificates:

- `vm-demo.sh up` from nothing, with two saved companies that came back and three new ones, and `vm-demo.sh check` with every line passing.
- In browsers without a proxy, through the edge proxy only, two pairs of companies at the same time: each seller opens its data and publishes it with the texts of the guide, the buyer is refused, orders, and opens the data. One pair with the procurement mode Manual, the other with Automatic. None of the others gets in, and neither do the stock companies.
- `demo-companies.sh` with `add`, `list`, `remove` and `sync`, and a reset with 34 access rules installed, after which the companies are back and only the rules for their own data are left.
- That the rule of one seller opens the data of another company, see [Limits](#limits).
- Not tested: the renewal of the certificates after 60 days. That sign-ins fail then follows from the configuration.

In an [OrbStack machine](#in-an-orbstack-machine) (Ubuntu 24.04, arm64, 19.6 GiB of memory), set up from a clone by the steps of this guide, with an `sslip.io` domain and the edge proxy's own certificates:

- `bootstrap.sh`, `init`, `doctor` and `up`, which ends with every line of `check` passing.
- From the Mac's browser, with no proxy and over public DNS: the buyer is denied, orders Energy Insights, the seller completes the order, and the dashboard shows the report. An account of `demo-accounts.sh add` signs in too.
- From the Mac, ports 8080, 8443 and 8888 of the machine are closed, and the Kubernetes API on 6443 is open but answers 401 without credentials.
- A restart of the machine: the edge proxy comes back and answers 502 until `down` and `up` have rebuilt the cluster.

Rehearsed on a laptop (macOS, arm64, Docker in a Linux virtual machine), with `dsc-demo.localhost` and the edge proxy's own certificates:

- `vm-demo.sh up` from nothing: the deployment for a domain, the focused Cucumber feature, the Marketplace seed, the edge proxy, and `vm-demo.sh check` with every line passing.
- The complete Marketplace feature, purchase included, against a deployment for the domain.
- In two browsers with no proxy, through the edge proxy only: the buyer signs in to the portal and is denied, signs in to the Marketplace and orders Energy Insights, the seller completes the order, the buyer's dashboard shows the report, and the buyer signs out. Of the demo's hosts the browsers asked for the six and no other, and of the Keycloaks for nothing the edge proxy refuses.
- An account made with `demo-accounts.sh add` signs in the same way, with its own name in the credential, and no longer after `remove`.
- `demo/vm/bootstrap.sh` in Ubuntu 22.04, Ubuntu 24.04 and Debian 12 containers (arm64), where it installs every tool. A container has no service manager, so starting Docker and the kernel settings were not exercised there.
- The laptop demo without a domain, to confirm it is unchanged: deployment, both Cucumber features, the Marketplace checks.

Not run yet: the whole setup on a hosted virtual machine, an x86-64 machine, and certificates from a public certificate authority.
