// Runs the built main.js against a small fake DOM, so these tests cover the shipped code rather than a copy of it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

console.log("🚀 Verifying user-reported issues against the built plugin...");

class FakeElement {
  constructor(tagName, className = "", children = []) {
    this.tagName = tagName.toUpperCase();
    this.nodeType = 1;
    this.parentElement = null;
    this.children = [];
    this.attributes = {};
    this.style = { setProperty() {}, removeProperty() {} };
    const classes = new Set(className.split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force = !classes.has(name)) => (force ? classes.add(name) : classes.delete(name))
    };
    this.classes = classes;
    children.forEach((child) => this.append(child));
  }

  append(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  matches(selector) {
    return selector.split(",").some((part) => this.matchesCompound(part.trim()));
  }

  matchesCompound(selector) {
    const negated = [];
    const positive = selector.replace(/:not\(\.([\w-]+)\)/g, (_, name) => {
      negated.push(name);
      return "";
    });
    const tokens = positive.match(/\.[\w-]+|\[[^\]]+\]|^[a-z]+/g) ?? [];
    assert.equal(tokens.join(""), positive, `The fake DOM does not support the selector "${selector}"`);

    return negated.every((name) => !this.classes.has(name)) && tokens.every((token) => {
      if (token.startsWith(".")) return this.classes.has(token.slice(1));
      if (!token.startsWith("[")) return this.tagName === token.toUpperCase();

      const [, name, operator, value] = token.match(/^\[([\w-]+)(\*?=)['"](.*)['"]\]$/);
      const actual = name === "class" ? [...this.classes].join(" ") : this.getAttribute(name) ?? "";
      return operator === "=" ? actual === value : actual.includes(value);
    });
  }

  querySelectorAll(selector) {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector)
    ]);
  }
}

const el = (tagName, className, ...children) => new FakeElement(tagName, className, children);
const fakeDocument = () => ({ body: el("body", "") });

async function loadPlugin(savedSettings = {}) {
  const document = fakeDocument();
  const observers = [];
  const handlers = {};
  let layoutReady = () => {};

  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {
      this.target = null;
    }
  }

  class Plugin {
    constructor() {
      this.app = {
        workspace: {
          on: (name, handler) => (handlers[name] = handler),
          onLayoutReady: (callback) => (layoutReady = callback),
          getLeavesOfType: () => [],
          iterateAllLeaves: () => {}
        }
      };
    }
    loadData() {
      return Promise.resolve(savedSettings);
    }
    registerMarkdownPostProcessor(callback) {
      this.postProcess = callback;
    }
    register(callback) {
      this.unload = callback;
    }
    registerEvent() {}
    registerEditorExtension() {}
    addSettingTab() {}
    addCommand() {}
  }

  const nodeRequire = createRequire(import.meta.url);
  const obsidian = { Plugin, PluginSettingTab: class {}, Setting: class {}, MarkdownView: class {} };
  const module = { exports: {} };
  new Function("require", "module", "exports", "document", "MutationObserver", "Node", fs.readFileSync("main.js", "utf8"))(
    (id) => (id === "obsidian" ? obsidian : nodeRequire(id)),
    module,
    module.exports,
    document,
    MutationObserver,
    { ELEMENT_NODE: 1 }
  );

  const plugin = new module.exports.default();
  await plugin.onload();

  return {
    plugin,
    document,
    handlers,
    layoutReady: () => layoutReady(),
    // Adds a node the way Obsidian does after load: only an observer still attached to that body can see it.
    insert(doc, parent, node) {
      parent.append(node);
      for (const observer of observers) {
        if (observer.target === doc.body) observer.callback([{ addedNodes: [node] }]);
      }
    }
  };
}

function livePreview(...content) {
  const cmContent = el("div", "cm-content", ...content);
  const view = el("div", "markdown-source-view mod-cm6 is-live-preview", el("div", "cm-sizer", el("div", "cm-contentContainer", cmContent)));
  return { view, cmContent };
}

const pluginClasses = (element) => [...element.classes].filter((name) => name.startsWith("dynamic-wide-content"));

console.log("  → Issue #7: CodeMirror widget buffers are not images");
{
  const { document, insert } = await loadPlugin();
  const buffers = [el("img", "cm-widgetBuffer"), el("img", "cm-widgetBuffer")];
  const photo = el("img", "");
  const embed = el("div", "internal-embed image-embed", photo);
  const externalImage = el("img", "");
  const { view } = livePreview(
    el("div", "cm-line", buffers[0], el("span", "cm-em"), buffers[1]),
    embed,
    el("div", "cm-line", externalImage)
  );

  insert(document, document.body, view);

  for (const buffer of buffers) {
    assert.deepEqual(pluginClasses(buffer), [], "img.cm-widgetBuffer must be left alone, or it shows up as an empty rectangle");
  }

  const lateBuffer = el("img", "cm-widgetBuffer");
  insert(document, embed.parentElement.children[0], lateBuffer);
  assert.deepEqual(pluginClasses(lateBuffer), [], "Buffers CodeMirror adds while typing must be left alone too");

  assert(embed.classes.has("dynamic-wide-content-image-block"), "Real image embeds must still be widened");
  assert(photo.classes.has("dynamic-wide-content-media"), "The image inside an embed must still be marked as media");
  assert(externalImage.classes.has("dynamic-wide-content-image-block"), "Plain images must still be widened");
}
console.log("    ✔ Widget buffers verified successfully.");

console.log("\n🎉 REPORTED ISSUE TESTS PASSED!");
