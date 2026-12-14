import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

let registration;
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(value) {
        registration = value;
      },
    },
  },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
};

vm.runInNewContext(
  readFileSync(new URL("../client.js", import.meta.url), "utf8"),
  sandbox,
  { filename: "client.js" },
);

assert.equal(registration.id, "dsh-destroyer");
const plugin = registration.factory((id) => {
  assert.equal(id, "react");
  return {};
});
assert.equal(typeof plugin.apply, "function");
for (const service of ["slots", "sessions", "workspaces", "uiWorkspace", "remoteAccess", "locale"]) {
  assert.ok(plugin.inject.includes(service), `client plugin must inject ${service}`);
}
console.log("test-client-inject: required client services are declared");
