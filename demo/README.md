# Data space demo

In a data space, companies share data directly with each other. Contracts decide who gets in, and each
company's connector enforces them.

This is a small data space on one server, for people who want to see the FIWARE Data Space Connector at
work before they set it up themselves. Visitors get an account at a made-up company. They buy data from
another company at a central marketplace, and put their own company's data on sale.

The software is real: the connector, the marketplace and the trust anchor are installed exactly as
FIWARE publishes them. The companies, people and readings are made up.

![The first page of the visitors' guide. Before a company orders, its request for data is stopped because there is no contract. After it has ordered, the same request is answered.](doc/guide.png)

| You want to | Go to |
|---|---|
| put the demo on a server | [Set it up](#set-it-up) |
| give somebody an account | [Invite visitors](#invite-visitors) |
| present the demo yourself | [Show it in ten minutes](#show-it-in-ten-minutes) |
| keep it running | [Look after it](#look-after-it) |
| try it on a Mac first | [Rehearse on a Mac](#rehearse-on-a-mac) |
| understand what happens | [How it works](#how-it-works) |
| use a newer connector | [Moving to a newer version](#moving-to-a-newer-version) |

## Set it up

You need a server, a domain name and about half an hour, most of it waiting.

### 1. Get a server

- **System:** Ubuntu 24.04 or 26.04
- **Processor:** x86-64 (Intel or AMD), 4 cores or more. ARM servers do not work, because two of the
  programs are only published for x86-64.
- **Memory:** 16 GB
- **Disk:** 50 GB
- **Network:** a public IPv4 address. Ports 80 and 443 are open to everybody, port 22 to you, and no other.

**On AWS**, `t3.xlarge` or `m7i-flex.xlarge` will do. Change three things from what AWS suggests:

- Raise the disk from 8 GB to 50 GB.
- Open ports 80 and 443 in the security group.
- Give the server an Elastic IP. Its address would otherwise change whenever you stop it.

**On Hetzner Cloud**, `CPX42` or `CCX23` will do, or the cheaper `CX43` when it is available. Create a
firewall for the server, because Hetzner leaves all ports open without one.

### 2. Point a domain to it

Create two DNS records of type A, both with the address of the server:

| Record | Leads to |
|---|---|
| `demo.example.org` | the visitors' guide |
| `*.demo.example.org` | everything else, such as `marketplace.demo.example.org` |

### 3. Install the demo

Sign in to the server and run these commands. `nano` opens the settings: enter your domain and your
email address there.

```bash
git clone --depth 1 --branch central-marketplace-demo https://github.com/Cerfoglg/data-space-connector.git
cd data-space-connector/demo
cp demo.env.example demo.env
nano demo.env
./demo.sh setup
```

The first `setup` downloads about 4 GB. In a test at about 50 Mbit/s, it took 13 minutes. You can run it
again at any time: it repairs or updates what is there and keeps the companies.

At the end, let the demo test itself. This walks the whole way of a visitor, from the first sign-in
to the opened data:

```bash
./demo.sh check
```

## Invite visitors

```bash
./demo.sh company add "Acme Energy"
```

This creates a company with one employee and prints what to hand out:

```text
Acme Energy
  Start here   https://demo.example.org
  Marketplace  https://marketplace.demo.example.org
  Account      alex-tester@acme-energy.test   k7mp-x2hd-9rvt
```

That is all a visitor needs, together with a browser. The guide at the first address leads them
through both roles, step by step.

Two companies are there from the start. **Sample Wind Farm** sells its readings and accepts every
order at once. **Sample City** has not bought anything yet.

Some advice:

- **Give every visitor a company of their own.** Orders and offers belong to a company, not to a person.
- **Use made-up names.** All visitors see the names of the companies and what they offer.
- **Know who gets an account.** Whoever has one can publish texts and pictures that all visitors see. If
  somebody misuses that, remove their company.
- **The email addresses do not exist.** They are only names for signing in, and nothing is ever sent.
- **Ten visitors at once are fine.** In a test with 4 cores and 16 GB, ten of them started at the same
  moment, and all had their data within 20 seconds.

| Command | What it does |
|---|---|
| `./demo.sh company add "Acme Energy" "Beta Grid"` | adds several companies |
| `./demo.sh company add "Acme Energy" --person "Ada Example"` | adds a company with this person, or this person to a company that exists. Repeat `--person` for more people. |
| `./demo.sh company list` | lists the companies and their people |
| `./demo.sh company show "Acme Energy"` | prints the accounts again |
| `./demo.sh company remove "Acme Energy"` | removes a company with its accounts, data and offers |

## Show it in ten minutes

Add a new company before every presentation. The refusal at the beginning is half of the story, and
it only happens to a company that has not ordered yet.

1. **Be refused.** Open the guide and choose *Buy data*, then *Ask for the data of Sample Wind Farm*.
   Sign in with the new account. The wallet shows the credential that your company has just issued.
   The connector recognises you, and still refuses: there is no contract.
2. **Order.** Open the marketplace and choose *Login*. The same credential works here, although the
   marketplace belongs to somebody else. Order *Wind farm energy readings* under *Browse services*.
3. **Get in.** Go back to the guide and choose *Ask again*. The same person sends the same request with
   the same credential, and now the data comes. Nobody at the wind farm had to do anything.
4. **Sell.** Choose *Sell data*. The guide has two texts to copy: one says which credential a buyer needs,
   the other what a buyer may do. They turn an entry in a catalogue into a contract that the
   connector enforces. Creating the product and the offer takes about five minutes.
5. **Find a buyer.** Sign in as Sample City in a private window and order your offer. If you chose *Manual*
   as its procurement mode, the data stays closed until you accept the order as the seller.

## Look after it

| Command | What it does |
|---|---|
| `./demo.sh status` | shows whether everything runs |
| `./demo.sh check` | tries the whole demo once, in about ten seconds |
| `./demo.sh setup` | repairs or updates the demo and keeps the companies |
| `./demo.sh reset` | deletes all companies, offers and orders and starts afresh. After a change of the domain, this is needed as well. |
| `./demo.sh uninstall` | removes the demo and its cluster from the server |

- **After a reboot**, everything starts by itself. `status` tells you when it is ready, after two to five
  minutes. Reboot now and then: it keeps the certificates inside the cluster fresh, which are valid
  for a year.
- **Keep the system up to date**, as on any server: `sudo apt update && sudo apt upgrade`. The parts of
  the demo change only when you [move to a newer version](#moving-to-a-newer-version).
- **There are no backups.** `reset`, or a new server, gives you the same demo again.
- **Keep the logs to yourself.** The marketplace writes the access tokens of its visitors into them.
- **What the internet can reach** is the guide, the wallet, the marketplace, the sign-in of each company,
  the list of the trust anchor, and the connector, which asks for a credential. Everything without a
  login stays inside the server, such as databases and the pages for administrators.

### When something does not work

| What you see | What to do |
|---|---|
| `setup` stops with "No certificate for ..." | Let's Encrypt cannot reach the server. Check the firewall and the DNS records, then run `setup` again. After five failures, Let's Encrypt makes you wait for up to an hour. |
| `setup` stops because something "has not started" | Over a slow connection, the downloads can take longer than `setup` waits. Run it again a few minutes later. It continues where it stopped. |
| `status` says "not ready" | Wait a few minutes. If it stays like that, read the log of the program it names. For one in the group *marketplace*: `sudo k3s kubectl -n marketplace logs NAME` |
| `check` fails | Its last lines say at which step and what it found there. Run `setup`, then `check` again. |
| An order is completed, but the data stays closed | Ask again after half a minute. The report to the seller's connector sometimes gets lost, and the demo then repeats it. If the data still stays closed, one of the two texts from the guide is missing in the product or was changed. |
| A visitor has to sign in again | This is normal after half an hour, and after a restart. |
| Too much has been tried out | `./demo.sh reset` |

## Rehearse on a Mac

[OrbStack](https://orbstack.dev) runs small Linux machines on a Mac. The demo behaves there as it does on a
server, except that it issues its certificates itself. It uses about 8 GB of memory. Give OrbStack at
least 12 GB, in its settings under *System*.

In the folder `demo`, copy `demo.env.example` to `demo.env` and enter these two lines instead of the ones that
are there:

```bash
DEMO_DOMAIN=dsc-demo.orb.local
DEMO_CERTIFICATES=private
```

Then create a machine, tell OrbStack where its web server is, and set up the demo in it:

```bash
orb create ubuntu:24.04 dsc-demo
orb config set machine.dsc-demo.http_port 80
orb config set machine.dsc-demo.https_port 443
orb -m dsc-demo ./demo.sh setup
```

Open <https://dsc-demo.orb.local> when it is done. All other commands work the same way, with
`orb -m dsc-demo` in front of them. `orb stop dsc-demo` and `orb start dsc-demo` pause the demo and
bring it back, and `orb delete dsc-demo` removes it.

## How it works

What happens when a visitor buys data:

```mermaid
sequenceDiagram
  actor V as Visitor
  participant W as Company sign-in<br/>and wallet
  participant C as Seller's connector
  participant M as Marketplace
  V->>W: signs in
  W->>W: company issues a credential
  V->>C: asks for data, shows the credential
  C-->>V: refused, there is no contract
  V->>M: shows the same credential, places an order
  M->>C: reports the completed order
  C->>C: adds an access rule for the buyer's company
  V->>C: asks again
  C-->>V: data
```

The connector and the marketplace trust a credential for two reasons: it is signed by the company it
speaks for, and the trust anchor lists that company as a member of the data space.

Every part is an installation of its own, as if it belonged to a different organisation. Together they
run in k3s, a small Kubernetes, on the one server:

| Part | What it is | Names below the domain | Settings |
|---|---|---|---|
| Trust anchor | the list of the companies in the data space | `trust-anchor` | [trust-anchor.yaml](values/trust-anchor.yaml) |
| Companies | Keycloak with a realm for each company: its people, its key and its identity (`did:web`) | `companies` | [companies.yaml](values/companies.yaml) |
| Marketplace | FIWARE's Business API Ecosystem on a TM Forum API, run by a neutral operator | `marketplace`, `marketplace-verifier` | [marketplace.yaml](values/marketplace.yaml) |
| Provider | the sellers' connector: gateway, access rules, verifier, order handling, and the data behind it | `provider`, `provider-data`, `provider-verifier`, `provider-contracts` | [provider.yaml](values/provider.yaml) |
| Demo | the visitors' guide, a wallet in the browser, and the program behind `./demo.sh company` | the domain itself, `wallet` | [apps](apps) |

The first four are the published charts of FIWARE with a file of settings. Only the last one was
written for the demo. It uses the others through their normal interfaces and changes nothing in them.

### What is different in a real data space

| In this demo | In reality |
|---|---|
| Everything runs on one server. | Every organisation runs its own part. |
| All sellers share one connector. | Every seller has a connector in front of its own data. |
| You add companies with a command. | The authority of the data space admits them. |
| The wallet is a page in the browser. | It is an app on a phone, or a company's own service. |
| All offers are free. | Offers can have a price. |
| There is one copy of everything and no backup. | Important parts run twice and are backed up. |

Because the sellers share a connector, a skilled visitor could write an access rule that opens the
data of another company. With made-up data that does no harm. **Never put real data into the demo.**

### For visitors who want their own

FIWARE describes how to deploy each role of a data space: [consumer](../doc/deployment-integration/roles/consumer/README.md),
[provider](../doc/deployment-integration/roles/provider/README.md) and
[operator](../doc/deployment-integration/roles/operator/README.md), who also runs the central marketplace. The
[settings of this demo](values) are complete examples of these roles, with a comment on everything
that is not obvious.

## Moving to a newer version

The demo has no fork of the connector to maintain. [versions.env](versions.env) names the published versions, and
[values](values) holds the settings for them. To use a newer connector:

1. Read what has changed, in FIWARE's [release notes](../doc/release-notes).
2. Change `CONNECTOR_VERSION` in `versions.env`, on a second machine first. A
   [rehearsal on a Mac](#rehearse-on-a-mac) is enough.
3. Run `./demo.sh setup`. If a setting no longer exists, the chart usually refuses it and names it.
4. Run `./demo.sh check`. If something behaves differently, it names the step.
5. Commit the change. On the server, run `git pull`, then `setup` and `check` again.

Some settings only work around the behaviour of a certain version. [doc/workarounds.md](doc/workarounds.md) lists them,
and says how to find out whether they are still needed.

This branch only adds the folder `demo` to FIWARE's repository. Merging their `main` branch therefore
cannot cause conflicts. You need that only for their documentation and examples, because the server
downloads the connector itself:

```bash
git pull --no-rebase https://github.com/FIWARE/data-space-connector.git main
```

### What is in this folder

| File or folder | What it is |
|---|---|
| [demo.sh](demo.sh) | the only command you need, with its parts in [lib](lib) |
| [demo.env.example](demo.env.example) | the settings of one installation: domain, email address, kind of certificates |
| [versions.env](versions.env) | what is installed, in which version |
| [values](values) | the settings of the trust anchor, the companies, the marketplace and the provider |
| [cluster](cluster) | certificates, names and web server of the cluster |
| [apps](apps) | guide, wallet and company manager, in JavaScript without dependencies. `npm test` in this folder tests them. |
| [doc](doc) | [why it is built this way](doc/adr/0001-published-charts-and-a-central-marketplace.md), and the [workarounds](doc/workarounds.md) |

### What has been tested

In December 2026, on machines in OrbStack on a Mac, with Ubuntu 24.04 and 26.04:

- the first `setup` on an empty machine, also over a connection so slow that it had to be run again
- both roles in a browser, with offers that are accepted automatically and by hand
- ten visitors at once, on 4 cores and 16 GB
- a reboot, a change of the domain, `reset` and `uninstall`
- a move to a newer connector, to the preview 10.27.0-408: only the version number had to be changed
- the way to certificates from Let's Encrypt, with Pebble, the test server of its makers

Not tested yet:

- **A server at AWS or Hetzner.** The Mac has an ARM processor, so the demo as a whole has not run on
  x86-64 yet. All its programs are published for x86-64, and FIWARE tests the connector there.
- The real Let's Encrypt, which needs a public server.
- A wallet app on a phone.
