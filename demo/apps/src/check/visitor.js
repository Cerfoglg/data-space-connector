// A visitor without a screen: keeps cookies, follows links and redirects, and fills in forms.
const MAX_REDIRECTS = 20;
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#039;": "'", "&#39;": "'" };

const attributesOf = (tag) => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value.replace(/&[\w#]+;/g, (entity) => ENTITIES[entity] ?? entity)]));

export class Visitor {
  constructor(fetchImpl = globalThis.fetch) {
    this.fetch = fetchImpl;
    this.cookies = new Map(); // by host, then by name
  }

  async send(url, { method = "GET", body, headers = {} } = {}) {
    const { host } = new URL(url);
    const jar = this.cookies.get(host) ?? new Map();
    const response = await this.fetch(url, {
      method,
      body,
      redirect: "manual",
      headers: { ...headers, ...(jar.size > 0 && { Cookie: [...jar].map((pair) => pair.join("=")).join("; ") }) },
      signal: AbortSignal.timeout(30_000),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(";");
      const [name, ...value] = pair.split("=");
      const ended = attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute)) || value.join("=") === "";
      if (ended) jar.delete(name.trim());
      else jar.set(name.trim(), value.join("="));
    }
    this.cookies.set(host, jar);
    return response;
  }

  /** Opens an address and follows it to the page it ends at. */
  async open(url, options) {
    let address = url;
    let response = await this.send(address, options);
    for (let hops = 0; [301, 302, 303].includes(response.status); hops += 1) {
      if (hops === MAX_REDIRECTS) throw new Error(`${new URL(url).host} redirects without end`);
      address = new URL(response.headers.get("location"), address).toString();
      response = await this.send(address);
    }
    this.address = address;
    this.status = response.status;
    this.body = await response.text();
    return this;
  }

  /** Submits the form with this action, or the only one, with its hidden fields and the given values. */
  async submit(values = {}, action = "") {
    const forms = [...this.body.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)].map(([form]) => ({ form, ...attributesOf(/<form\b[^>]*>/.exec(form)[0]) }));
    const chosen = forms.find((form) => form.action?.includes(action));
    if (!chosen) throw new Error(`no form on ${this.where()}`);
    const hidden = [...chosen.form.matchAll(/<input\b[^>]*>/g)].map(([tag]) => attributesOf(tag)).filter(({ type, name }) => type === "hidden" && name);
    const fields = new URLSearchParams({ ...Object.fromEntries(hidden.map(({ name, value = "" }) => [name, value])), ...values });
    return this.open(new URL(chosen.action, this.address).toString(), { method: "POST", body: fields, headers: { Origin: new URL(this.address).origin } });
  }

  /** Where the visitor is, without anything that would sign somebody in. */
  where() {
    const { host, pathname } = new URL(this.address);
    return `${host}${pathname} (HTTP ${this.status})`;
  }
}
