// Shared by the tests: a browser that keeps one cookie, and stand-ins for the services around ours.
import { once } from "node:events";

import { addressesOf } from "../src/shared/addresses.js";

export const addresses = addressesOf("demo.test");

export const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
export const decode = (value) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
export const unsignedJwt = (payload) => `${encode({ alg: "none" })}.${encode(payload)}.sig`;
export const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
export const moved = (location) => new Response(null, { status: 302, headers: { Location: location } });

/** Starts the server for one test and returns a browser that talks to nothing else. */
export async function openBrowser(t, server, baseUrl) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const local = `http://127.0.0.1:${server.address().port}`;

  const browser = { cookie: undefined, setCookie: undefined };
  browser.send = async (address, { form, origin = baseUrl } = {}) => {
    const response = await fetch(local + address.replace(baseUrl, ""), {
      redirect: "manual",
      method: form ? "POST" : "GET",
      headers: { ...(browser.cookie && { Cookie: browser.cookie }), ...(form && origin && { Origin: origin }) },
      ...(form && { body: new URLSearchParams(form) }),
    });
    browser.setCookie = response.headers.get("set-cookie") ?? browser.setCookie;
    browser.cookie = browser.setCookie?.split(";", 1)[0];
    return { status: response.status, location: response.headers.get("location"), headers: response.headers, body: await response.text() };
  };
  return browser;
}

/** What the services write to the log, collected instead of printed. */
export function captureLog(t) {
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  return lines;
}
