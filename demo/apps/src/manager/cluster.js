// The few things the company manager asks of Kubernetes. It uses its own service account, whose rights
// are listed in templates/manager.yaml.
import { readFileSync } from "node:fs";
import https from "node:https";

const ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount";
const RESOURCES = {
  Secret: ["/api/v1", "secrets"],
  ConfigMap: ["/api/v1", "configmaps"],
  Certificate: ["/apis/cert-manager.io/v1", "certificates"],
  Ingress: ["/apis/networking.k8s.io/v1", "ingresses"],
};

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const call = https.request(
      {
        host: "kubernetes.default.svc",
        path,
        method,
        ca: readFileSync(`${ACCOUNT}/ca.crt`),
        timeout: 20_000,
        headers: {
          Authorization: `Bearer ${readFileSync(`${ACCOUNT}/token`, "utf8")}`,
          ...(body && { "Content-Type": "application/apply-patch+yaml" }),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      },
    );
    call.on("timeout", () => call.destroy(new Error("Kubernetes did not answer")));
    call.on("error", reject);
    call.end(body && JSON.stringify(body));
  });
}

export function createCluster(send = request) {
  const pathOf = (kind, namespace, name = "") => `${RESOURCES[kind][0]}/namespaces/${namespace}/${RESOURCES[kind][1]}/${name}`;

  async function ask(method, path, body, allowed = [200, 201]) {
    const answer = await send(method, path, body);
    if (!allowed.includes(answer.status)) throw new Error(`Kubernetes refused to ${method} ${path}: ${answer.body.message ?? answer.status}`);
    return answer;
  }

  return {
    async get(kind, namespace, name) {
      const { status, body } = await ask("GET", pathOf(kind, namespace, name), undefined, [200, 404]);
      return status === 200 ? body : undefined;
    },
    async list(kind, namespace, label) {
      const { body } = await ask("GET", `${pathOf(kind, namespace)}?labelSelector=${encodeURIComponent(label)}`);
      return body.items;
    },
    /** Creates the object, or changes the existing one to match. */
    async apply(object) {
      const { kind, metadata } = object;
      await ask("PATCH", `${pathOf(kind, metadata.namespace, metadata.name)}?fieldManager=company-manager&force=true`, object);
    },
    async remove(kind, namespace, name) {
      await ask("DELETE", pathOf(kind, namespace, name), undefined, [200, 202, 404]);
    },
  };
}
