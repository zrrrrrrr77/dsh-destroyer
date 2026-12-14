import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
assert.ok(plugin.test && plugin.test.locale, "client must expose test-only locale hooks");
const { en, zh } = plugin.test.locale;
const enKeys = Object.keys(en).sort();
const zhKeys = Object.keys(zh).sort();
assert.deepEqual(zhKeys, enKeys, "zh and en dictionaries must carry the same keys");

const placeholders = (template) => {
  const names = new Set();
  const re = /\{(\w+)\}/g;
  let match;
  while ((match = re.exec(template)) !== null) names.add(match[1]);
  return [...names].sort();
};
for (const key of enKeys) {
  assert.equal(typeof en[key], "string", `en ${key} must be a string`);
  assert.equal(typeof zh[key], "string", `zh ${key} must be a string`);
  assert.deepEqual(
    placeholders(zh[key]),
    placeholders(en[key]),
    `placeholders differ for ${key}`,
  );
  assert.equal(/[\u3400-\u9fff]/u.test(en[key]), false, `English value still has CJK: ${key}`);
}

let active = "en";
const locale = {
  bind(namespace) {
    assert.equal(namespace, "dsh-destroyer");
    return (key, params) => {
      const dictionary = active === "zh" ? zh : en;
      const template = Object.prototype.hasOwnProperty.call(dictionary, key) ? dictionary[key] : key;
      return template.replace(/\{(\w+)\}/g, (match, name) =>
        params && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
    };
  },
};
plugin.test.configure(locale);
assert.equal(plugin.test.translate("备份状态"), "Backup status");
assert.equal(plugin.test.translate("move.success"), "Session moved.");
assert.equal(
  plugin.test.translate("move.note.unconfirmed", { reason: "reason" }),
  "The session moved, but I could not confirm that it appears first in the regular session area: reason",
);
active = "zh";
assert.equal(plugin.test.translate("备份状态"), "备份状态");
assert.equal(plugin.test.translate("move.success"), "会话已移动。");

const React = {
  createElement(type, props, ...children) {
    return { type, props, children };
  },
};
active = "en";
const h = plugin.test.createH(React);
const translated = h(
  "button",
  { title: "关闭", "aria-label": "关闭", description: "移到回收站" },
  "备份状态",
  ["从回收站恢复"],
);
assert.equal(translated.props.title, "Close");
assert.equal(translated.props["aria-label"], "Close");
assert.equal(translated.props.description, "Move to the recycle bin");
assert.deepEqual(translated.children, ["Backup status", ["Restore from the recycle bin"]]);

const raw = h("span", { "data-dsd-raw": "true" }, "备份状态");
assert.deepEqual(raw.children, ["备份状态"], "user-provided move-list text must stay raw");

/*
 * Every Chinese UI literal outside the dictionaries must be a dictionary key.
 * Console diagnostics are deliberately not localized and all start with the
 * plugin's log prefix.
 */
const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
const staticStart = source.indexOf("\tvar UI_STATIC_EN = {");
const staticEnd = source.indexOf("\tvar uiTranslate = null;");
assert.ok(staticStart > 0 && staticEnd > staticStart);
const executableSource = source.slice(0, staticStart) + source.slice(staticEnd);
const literalPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gs;
const missing = new Set();
for (const match of executableSource.matchAll(literalPattern)) {
  const literal = match[0].slice(1, -1);
  if (!/[\u3400-\u9fff]/u.test(literal)) continue;
  if (literal.startsWith("[dsh-destroyer]")) continue;
  if (!Object.prototype.hasOwnProperty.call(en, literal)) missing.add(literal);
}
assert.deepEqual([...missing], [], "every Chinese UI literal must have a locale entry");

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.ok(manifest.exports["./locale/*.json"], "the locale JSON resources must be exported");
assert.ok(manifest.files.includes("locale/*.json"), "locale resources must be packed");
assert.ok(manifest.files.includes("README.en.md"), "the English detail document must be packed");
for (const language of ["en", "zh"]) {
  const resource = JSON.parse(readFileSync(new URL(`../locale/${language}.json`, import.meta.url), "utf8"));
  assert.equal(typeof resource.meta.title, "string");
  assert.ok(resource.meta.title.length > 0, `${language} title must not be empty`);
  assert.equal(typeof resource.meta.description, "string");
  assert.ok(resource.meta.description.length > 0, `${language} description must not be empty`);
  assert.equal(typeof resource.meta.detail, "string");
  assert.ok(existsSync(new URL(`../${resource.meta.detail}`, import.meta.url)), `${language} detail document must exist`);
}

console.log("test-locale: static strings, dynamic templates, React props and fallbacks are covered");
