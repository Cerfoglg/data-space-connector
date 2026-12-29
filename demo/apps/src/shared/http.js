// HTTP calls between services, for code that only wants the answer or a reason why there is none.
import { setTimeout as pause } from "node:timers/promises";

export function createCaller({ fetchImpl = globalThis.fetch, attempts = 6, pauseMs = 2_000 } = {}) {
  return async function call(what, url, { method = "GET", json, form, token, headers, expected = [200] } = {}) {
    const options = {
      method,
      headers: { ...(json !== undefined && { "Content-Type": "application/json" }), ...(token && { Authorization: `Bearer ${token}` }), ...headers },
      body: json === undefined ? form && new URLSearchParams(form) : JSON.stringify(json),
    };
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt >= attempts;
      try {
        const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(30_000) });
        // a service that is still starting, or restarting, behind its address
        if (last || ![502, 503, 504].includes(response.status)) return await read(what, response, expected);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (last) throw new Error(`${what}: no answer from ${new URL(url).host} (${error.cause?.code ?? error.message})`, { cause: error });
      }
      await pause(pauseMs);
    }
  };
}

class HttpError extends Error {}

async function read(what, response, expected) {
  const text = await response.text();
  if (!expected.includes(response.status)) throw new HttpError(`${what}: HTTP ${response.status} ${text.slice(0, 300)}`.trim());
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}
