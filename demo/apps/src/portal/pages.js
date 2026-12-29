// The visitors' guide: what this data space is, how to buy, how to sell, and what a contract changes.
import { dataPathOf, dataTypeOf } from "../shared/companies.js";
import { layout, problemContent, route } from "../shared/look.js";
import { accessTexts } from "../shared/rules.js";
import { html } from "../shared/web.js";

const extraStyles = html`
  .compare { gap: 2.25rem; }
  .compare h3 { margin-bottom: 1rem; }
  .yes { color: var(--go); font-weight: 700; }
  .no { color: var(--soft); }
  td.number { font-variant-numeric: tabular-nums lining-nums; white-space: nowrap; }
`;

const numberFormat = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const timeFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function routeOf({ company, seller, open }) {
  return route([
    { state: "passed", title: company, detail: "asks for the data, with a credential" },
    { state: "passed", title: "Who is asking?", detail: "The credential is genuine, and the company takes part in this data space." },
    open
      ? { state: "passed", title: "Is there a contract?", detail: "Yes. The rule from the order allows it." }
      : { state: "stopped", title: "Is there a contract?", detail: "No. The request stops here." },
    { state: open ? "passed" : "ahead", title: seller, detail: open ? "answers with its data" : "never sees the request" },
  ]);
}

export function createPages({ addresses }) {
  const page = (title, account, content) =>
    layout({
      title,
      site: "Data space demo",
      top: html`<a class="home" href="/">Data space demo</a><a href="/buy">Buy data</a><a href="/sell">Sell data</a><a href="/data">All data</a><a href="${addresses.marketplace}">Marketplace</a>
        <span class="who">${account
          ? html`<span>${account.companyName}</span><form method="post" action="/sign-out"><button>Sign out</button></form>`
          : html`<a href="/login">Sign in</a>`}</span>`,
      content,
      foot: "A demo of the FIWARE Data Space Connector. The software is real. The companies, people and readings are made up, and other visitors can see what you publish, so leave real names and data out.",
      extraStyles,
    });

  const copyable = (id, title, value) => html`<section class="text">
    <header><strong>${title}</strong><button type="button" data-copy="${id}" hidden>Copy</button></header>
    <pre id="${id}" tabindex="0">${JSON.stringify(value, null, 2)}</pre>
  </section>`;

  return {
    home: ({ account }) => page(undefined, account, html`
      <section class="intro">
        <h1>Data that opens with a contract</h1>
        <p>This is a small, working data space. You are an employee of one of its companies. Order another company's data, or offer your own, and see how the contract decides who gets in.</p>
      </section>
      <section class="sheet compare">
        <div><h3>Before your company orders</h3>${routeOf({ company: "Your company", seller: "Wind farm", open: false })}</div>
        <div><h3>After your company orders</h3>${routeOf({ company: "Your company", seller: "Wind farm", open: true })}</div>
      </section>
      <section class="pair">
        <div class="buy"><h2>Buy data</h2>
          <ol class="line">
            <li><h3>Ask for data and be refused</h3></li>
            <li><h3>Order it at the marketplace</h3></li>
            <li><h3>Ask again and read it</h3></li>
          </ol>
          <div class="actions"><a class="button" href="/buy">Start buying</a></div></div>
        <div class="sell"><h2>Sell data</h2>
          <ol class="line">
            <li><h3>Describe your data and who may read it</h3></li>
            <li><h3>Put it on offer at the marketplace</h3></li>
            <li><h3>Watch a buyer get in</h3></li>
          </ol>
          <div class="actions"><a class="button" href="/sell">Start selling</a></div></div>
      </section>
      <section class="intro"><h2>Who runs what</h2>
        <p>Everything here runs on one server. In a real data space, these parts belong to different organisations, each on its own systems.</p>
        <div class="scroll"><table>
          <thead><tr><th scope="col">Part</th><th scope="col">What it does</th><th scope="col">Who runs it in real life</th></tr></thead>
          <tbody>
            <tr><th scope="row"><a href="${addresses.marketplace}">Marketplace</a></th><td>Lists offers and takes orders. It never touches the data.</td><td>One operator for the whole data space</td></tr>
            <tr><th scope="row"><a href="${addresses.trustAnchor}/v4/issuers">Trust anchor</a></th><td>Keeps the list of companies that take part.</td><td>The authority of the data space</td></tr>
            <tr><th scope="row">Connector</th><td>Stands in front of the data and lets in who has a contract. The companies here share one.</td><td>Every company that offers data</td></tr>
            <tr><th scope="row">Company <span class="together">sign-in</span></th><td>Knows the employees and gives them their credentials.</td><td>Every company</td></tr>
            <tr><th scope="row"><a href="${addresses.wallet}">Wallet</a></th><td>Holds your credential and shows it when you sign in.</td><td>You, as an app on your phone</td></tr>
          </tbody></table></div>
      </section>`),

    buy: ({ account, example }) => page("Buy data", account, html`
      <div class="buy">
      <section class="intro"><h1>Buy data</h1><p>You order access for your whole company. Everybody who works there can then read the data.</p></section>
      <ol class="line" style="margin-top:2.5rem">
        <li><h3>Ask for the data first</h3>
          <p>Pick a company and ask for its data. The connector knows who you are and still refuses, because your company has no contract yet.</p>
          <div class="actions"><a class="button" href="${example ? `/data/${example.id}` : "/data"}">${example ? `Ask for the data of ${example.name}` : "See all data"}</a></div></li>
        <li><h3>Order it at the marketplace</h3>
          <ul>
            <li>Open the marketplace, choose <strong>Login</strong> and use the same account as here.</li>
            <li>Choose <strong>Browse services</strong> and find ${example ? html`the offer <strong>Wind farm energy readings</strong>` : "an offer"}. Choose <strong>Add to cart</strong>, and again in the panel that opens.</li>
            <li>Open the cart at the top right. Choose <strong>Proceed to purchase</strong>, then <strong>Checkout</strong>. The billing address is made up and already filled in.</li>
          </ul>
          <div class="actions"><a class="button" href="${addresses.marketplace}">Open the marketplace</a></div></li>
        <li><h3>Ask again</h3>
          <p>Some sellers accept every order at once, others look at each one. As soon as yours is completed, the marketplace tells the seller's connector, and the same request goes through.</p>
          <div class="actions"><a class="button plain" href="/data">See what is open to you</a></div></li>
      </ol></div>`),

    sell: ({ account }) => {
      const { credentials, policy } = accessTexts(account.companyId, addresses);
      return page("Sell data", account, html`
      <div class="sell">
      <section class="intro"><h1>Sell the data of ${account.companyName}</h1><p>Your company already has data here: made-up meter readings. Nobody else can read them until you offer them and somebody orders.</p></section>
      <ol class="line" style="margin-top:2.5rem">
        <li><h3>Look at what you are selling</h3>
          <p>You can always read your own data. It has the type <code>${dataTypeOf(account.companyId)}</code>.</p>
          <div class="actions"><a class="button plain" href="/data/${account.companyId}">Open your data</a></div></li>
        <li><h3>Describe the product</h3>
          <ul>
            <li>Open the marketplace, choose <strong>Login</strong> and use the same account as here. Then open <strong>My Offerings</strong> in the menu at the top right.</li>
            <li>Under <strong>Products</strong>, choose <strong>Add new product specification</strong>. Make up a name and two short descriptions.</li>
            <li>The form wants a picture too. Save this one if you have none at hand.</li>
          </ul>
          <div class="actions"><a class="button" href="${addresses.marketplace}">Open the marketplace</a><a class="button plain" href="/meters.svg" download>Save a picture</a></div></li>
        <li><h3>Say who may read it</h3>
          <p>In the step <strong>Dataspace configuration</strong>, add these two texts. They are written for ${account.companyName}. The first says which credential a buyer needs, the second what a buyer may do.</p>
          ${copyable("credentials", "Credentials configuration", credentials)}
          ${copyable("policy", "Authorization policy", policy)}
          <ul>
            <li>For each text, choose <strong>Add dataspace configuration</strong> and give it a name. As its type, choose the heading it has here.</li>
            <li>Paste the text under <strong>Values</strong>, choose <strong>Add JSON</strong>, then <strong>Save configuration option</strong>.</li>
            <li>Leave the steps after that empty. At the end, choose <strong>Save and create product</strong>, then <strong>Validate product specification</strong>.</li>
          </ul></li>
        <li><h3>Put it on offer</h3>
          <ul>
            <li>Under <strong>Product offers</strong>, choose <strong>New product offer</strong>. Choose your product, a category, and the price plan <strong>Free</strong>.</li>
            <li>The procurement mode decides who lets buyers in. With <strong>Automatic</strong>, an order opens the data at once. With <strong>Manual</strong>, you accept every order yourself.</li>
            <li>Choose <strong>Create offer</strong>, then <strong>Confirm &amp; publish</strong>. It is still a draft now. To put it on sale, choose <strong>Publish</strong> in the menu at the end of its row.</li>
          </ul></li>
        <li><h3>Sell it</h3>
          <p>Ask somebody at another company to order it, or sign in as another company in a private window. With <strong>Manual</strong>, you then accept the order:</p>
          <ul>
            <li>Open <strong>Product Orders</strong> in the menu at the top right, then <strong>As Provider</strong>.</li>
            <li>Open the order with the eye button, press the green button and confirm. Do this three times, until the order is completed.</li>
          </ul></li>
      </ol></div>`);
    },

    dataSets: ({ account, sets }) => page("All data", account, html`
      <section class="intro"><h1>All data in this data space</h1><p>Your company, ${account.companyName}, asked for each of these just now.</p></section>
      <div class="scroll"><table>
        <thead><tr><th scope="col">Company</th><th scope="col">Data</th><th scope="col">Answer</th></tr></thead>
        <tbody>${sets.map(({ id, name, state }) => html`<tr>
          <th scope="row"><a href="/data/${id}">${name}</a></th>
          <td>Meter readings</td>
          <td class="${state === "open" ? "yes" : "no"}">${id === account.companyId ? "Your own data" : { open: "Open to you", closed: "Needs a contract", unknown: "No answer" }[state]}</td></tr>`)}</tbody>
      </table></div>
      <div class="actions"><a class="button" href="${addresses.marketplace}">Open the marketplace</a></div>`),

    data: ({ account, company, readings }) => {
      const open = readings !== undefined;
      const own = company.id === account.companyId;
      return page(`Data of ${company.name}`, account, html`
      <section class="intro"><h1>${open ? `The data of ${company.name}` : `${company.name} does not let you in yet`}</h1>
        <p>${own
          ? "This is your own company's data, so you need no contract."
          : open
            ? `${account.companyName} has a contract for this data.`
            : `The connector recognised you, but ${account.companyName} has no contract for this data. Order it at the marketplace, then ask again. A new order can take half a minute to arrive here.`}</p></section>
      ${!own && html`<section class="sheet">${routeOf({ company: account.companyName, seller: company.name, open })}</section>`}
      ${open
        ? html`<div class="scroll"><table>
            <thead><tr><th scope="col">Site</th><th scope="col">Energy</th><th scope="col">Temperature</th><th scope="col">Measured (UTC)</th></tr></thead>
            <tbody>${readings.map(({ site, energy, temperature }) => html`<tr><th scope="row">${site?.value}</th>
              <td class="number">${numberFormat.format(energy?.value)} kWh</td><td class="number">${numberFormat.format(temperature?.value)} °C</td>
              <td>${energy?.observedAt && timeFormat.format(new Date(energy.observedAt))}</td></tr>`)}</tbody></table></div>
          <div class="actions"><a class="button plain" href="/data">All data</a></div>`
        : html`<div class="actions"><a class="button" href="${addresses.marketplace}">Open the marketplace</a><a class="button plain" href="/data/${company.id}">Ask again</a></div>`}
      <details><summary>The request behind this page</summary>
        <p><code>GET ${addresses.data}${dataPathOf(company.id)}</code></p>
        <p>It carried your access token, which the connector's verifier gave you for your credential. The answer was <strong>${open ? "200, OK" : "403, forbidden"}</strong>.</p></details>`);
    },

    problem: ({ title, message, retry }, account) =>
      page(title, account, problemContent({ title, message, action: html`${retry && html`<a class="button" href="${retry}">Try again</a>`}<a class="button plain" href="/">Go to the first page</a>` })),
  };
}
