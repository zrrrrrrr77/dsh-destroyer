import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

let registration;
const sandbox = {
  window: {
    __DSH_DESTROYER_TEST__: true,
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

const plugin = registration.factory(() => ({}));
assert.ok(plugin.test && typeof plugin.test.movePageWindow === "function");
const windowAt = (total, page) => {
  const value = plugin.test.movePageWindow(total, page);
  return { page: value.page, pages: value.pages, start: value.start, end: value.end };
};

assert.deepEqual(windowAt(8, 0), { page: 0, pages: 2, start: 0, end: 7 });
assert.deepEqual(windowAt(8, 1), { page: 1, pages: 2, start: 7, end: 8 });
assert.deepEqual(windowAt(8, 99), { page: 1, pages: 2, start: 7, end: 8 });
assert.deepEqual(windowAt(7, 0), { page: 0, pages: 1, start: 0, end: 7 });
assert.deepEqual(windowAt(15, 0), { page: 0, pages: 3, start: 0, end: 7 });
assert.deepEqual(windowAt(15, 2), { page: 2, pages: 3, start: 14, end: 15 });
assert.deepEqual(windowAt(15, -3), { page: 0, pages: 3, start: 0, end: 7 });
assert.deepEqual(windowAt(0, 0), { page: 0, pages: 1, start: 0, end: 0 });

console.log("test-move-pagination: 7 per page, bounds and clamping passed");
