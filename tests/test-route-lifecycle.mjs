import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-route-lifecycle-"));
process.env.DSH_HOME = home;

const host = await import(new URL("../index.js", import.meta.url).href).then((module) => module);
let routes = new Map();
let disposers = [];

function createContext() {
  return {
    logger() {
      return { info() {}, warn() {}, error() {} };
    },
    effect(callback) {
      disposers.push(callback());
      return { dispose() {} };
    },
    on() {
      return () => {};
    },
    emit() {},
    get() {
      return undefined;
    },
    webServer: {
      register(route) {
        if (routes.has(route.path)) {
          throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
        }
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
}

async function unload() {
  for (const dispose of disposers.reverse()) {
    if (typeof dispose === "function") await dispose();
  }
  disposers = [];
}

try {
  const ctx = createContext();
  host.apply(ctx);
  assert.ok(routes.size > 0, "first mount must register routes");
  for (const route of routes.values()) {
    assert.equal(route.auth, "required", `route ${route.path} must explicitly require DSH route admission`);
  }

  // 同一进程里第二次装配应被跳过，不能抛重复路由。
  host.apply(createContext());
  assert.ok(routes.has("/api/destroyer/health"), "router remains owned by first instance");

  // 模拟插件 fiber 卸载：路由与进程级令牌都必须释放。
  await unload();
  assert.equal(routes.size, 0, "unload must unregister every route");

  // 同一模块实例再次启用（禁用后重新启用会复用模块）必须还能成功装配。
  host.apply(createContext());
  assert.ok(routes.size > 0, "re-enable in the same process must register routes again");
  await unload();
  assert.equal(routes.size, 0, "second unload must unregister every route again");
  console.log("test-route-lifecycle: route ownership, duplicate guard, unload, re-enable passed");
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
