import assert from "node:assert/strict";
import { test } from "node:test";
import type { CredentialAnswer } from "../src/index.ts";

test("credential kind alone narrows the Azure and Google fields", () => {
  function fields(answer: CredentialAnswer): string[] {
    switch (answer.kind) {
      case "accountKey":
        return [answer.accountKey];
      case "serviceAccount":
        return [answer.projectId, answer.clientEmail, answer.privateKey];
      default:
        return [];
    }
  }
  assert.deepEqual(fields({ kind: "accountKey", accountKey: "account" }), ["account"]);
  assert.deepEqual(
    fields({
      kind: "serviceAccount",
      projectId: "project",
      clientEmail: "email",
      privateKey: "private",
    }),
    ["project", "email", "private"],
  );
});
