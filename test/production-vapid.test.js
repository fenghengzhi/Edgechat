import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import test from "node:test";
import { deployProduction, verifyHuaweiCredentials } from "../.github/scripts/deploy-production.mjs";

test("only the first authorized deployment adds Huawei bindings and preserves existing credentials", async () => {
  const secret = "test secret & +";
  const names = [{ name: "WEB_PUSH_VAPID_JWK" }, { name: "EDGECHAT_TURN_API_TOKEN" }];
  let file;
  await verifyHuaweiCredentials(secret, async (url, options) => {
    assert.equal(url, "https://oauth-login.cloud.huawei.com/oauth2/v3/token");
    assert.equal(options.redirect, "error");
    assert.equal(options.body.get("client_secret"), secret);
    assert.equal(options.body.get("client_id"), "120256903");
    return Response.json({ access_token: "mock", expires_in: 3600 });
  });
  await assert.rejects(verifyHuaweiCredentials(secret, async () => Response.json({ error: secret })),
    error => error.message === "Huawei OAuth verification failed");
  deployProduction(args => {
    if (args[0] === "secret") return JSON.stringify(names);
    assert.equal(args.includes(secret), false);
    file = args[args.indexOf("--secrets-file") + 1];
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file)), { HUAWEI_APP_ID: "120256903", HUAWEI_CLIENT_SECRET: secret });
  }, secret);
  assert.equal(existsSync(file), false);
  names.push({ name: "HUAWEI_APP_ID" }, { name: "HUAWEI_CLIENT_SECRET" });
  for (const next of ["", "do not rotate"]) {
    deployProduction(args => {
      if (args[0] === "secret") return JSON.stringify(names);
      assert.ok(args.includes("--keep-vars"));
      assert.ok(!args.includes("--secrets-file"));
    }, next);
  }
});

test("deploys with a private P-256 key on first use and removes the temporary secret on failure", () => {
  let file;
  assert.throws(() => deployProduction(args => {
    if (args[0] === "secret") return "[]";
    file = args[args.indexOf("--secrets-file") + 1];
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const { WEB_PUSH_VAPID_JWK } = JSON.parse(readFileSync(file));
    const key = createPrivateKey({ key: JSON.parse(WEB_PUSH_VAPID_JWK), format: "jwk" });
    assert.equal(key.asymmetricKeyDetails.namedCurve, "prime256v1");
    throw new Error("deployment interrupted");
  }), /deployment interrupted/);
  assert.equal(existsSync(file), false);
});

test("keeps the existing VAPID key and fails closed on ambiguous secret listings", () => {
  const commands = [];
  deployProduction(args => {
    commands.push(args);
    return JSON.stringify([{ name: "WEB_PUSH_VAPID_JWK" }]);
  });
  assert.deepEqual(commands.map(args => args[0]), ["secret", "deploy"]);
  assert.ok(!commands[1].includes("--secrets-file"));
  for (const listing of ['{}', '[{}]', 'not JSON']) {
    assert.throws(() => deployProduction(args => {
      assert.equal(args[0], "secret");
      return listing;
    }));
  }
});
