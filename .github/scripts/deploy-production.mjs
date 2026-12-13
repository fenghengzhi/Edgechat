import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// A PushSubscription is tied to the VAPID public key. Only create the key on
// the first deployment, together with the Worker version that will use it.
export function deployProduction(runWrangler, huaweiSecret = "") {
  const config = ["--config", "wrangler.production.json"];
  const names = JSON.parse(runWrangler(["secret", "list", ...config, "--format", "json"]));
  if (!Array.isArray(names) || !names.every(secret => typeof secret?.name === "string")) {
    throw new Error("Cannot verify existing Worker secrets");
  }
  const args = ["deploy", ...config, "--keep-vars", "--no-experimental-provision", "--no-experimental-auto-create"];
  const secrets = {};
  if (!names.some(secret => secret.name === "WEB_PUSH_VAPID_JWK")) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    secrets.WEB_PUSH_VAPID_JWK = JSON.stringify(privateKey.export({ format: "jwk" }));
  }
  // Install only missing bindings. Redeploying or removing the temporary
  // Actions secret must never rotate the credentials already on the Worker.
  if (huaweiSecret && !names.some(secret => secret.name === "HUAWEI_CLIENT_SECRET")) {
    secrets.HUAWEI_APP_ID = huaweiAppId;
    secrets.HUAWEI_CLIENT_SECRET = huaweiSecret;
  }
  if (!Object.keys(secrets).length) {
    runWrangler(args);
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "edgechat-push-"));
  try {
    const file = join(directory, "secrets.json");
    writeFileSync(file, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
    runWrangler([...args, "--secrets-file", file]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const huaweiAppId = "120256903";

export async function verifyHuaweiCredentials(secret, send = fetch) {
  const response = await send("https://oauth-login.cloud.huawei.com/oauth2/v3/token", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: huaweiAppId, client_secret: secret }),
  });
  const result = response.ok && await response.json().catch(() => null);
  if (!result?.access_token || !(Number(result.expires_in) > 0)) {
    throw new Error("Huawei OAuth verification failed");
  }
  console.log("Huawei Push OAuth verified.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const huaweiSecret = process.env.HUAWEI_PUSH_BOOTSTRAP;
  delete process.env.HUAWEI_PUSH_BOOTSTRAP;
  if (huaweiSecret) await verifyHuaweiCredentials(huaweiSecret);
  deployProduction(args => execFileSync("node_modules/.bin/wrangler", args, {
    encoding: "utf8",
    stdio: ["ignore", args[0] === "secret" ? "pipe" : "inherit", "inherit"],
  }), huaweiSecret);
}
