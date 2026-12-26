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
    this.styles = {};
    this.style = {
      setProperty: (name, value) => (this.styles[name] = value),
      removeProperty: (name) => delete this.styles[name]
    };
    this.listeners = {};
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

  addEventListener(type, listener) {
    (this.listeners[type] ??= new Set()).add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners[type]?.delete(listener);
  }

  load(naturalWidth) {
    this.naturalWidth = naturalWidth;
    this.listeners.load?.forEach((listener) => listener({ currentTarget: this }));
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

// activeDocument is the window that has focus, which is not always the main one.
async function loadPlugin(savedSettings = {}, activeDocument) {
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
  new Function("require", "module", "exports", "document", "activeDocument", "MutationObserver", "Node", fs.readFileSync("main.js", "utf8"))(
    (id) => (id === "obsidian" ? obsidian : nodeRequire(id)),
    module,
    module.exports,
    document,
    activeDocument ?? document,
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

// Every selector in styles.css with the declarations of its rule. Commas inside :is() and :not() do not split.
const cssRules = [...fs.readFileSync("styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .flatMap(([, selectors, declarations]) => selectors.trim().split(/,\s*\n/).map((selector) => ({ selector: selector.trim(), declarations })));

const pluginClasses = (element) => [...element.classes].filter((name) => name.startsWith("dynamic-wide-content"));

console.log("  → Issue #3: Live Preview content is watched in every window");
{
  const liveTable = () => {
    const embed = el("div", "cm-embed-block cm-table-widget", el("table", "table-editor"));
    return { embed, view: livePreview(embed).view };
  };
  const isWide = ({ embed }) => embed.classes.has("dynamic-wide-content-table-block");

  // Another window has focus while the plugin loads.
  const { document, handlers, layoutReady, insert } = await loadPlugin({}, fakeDocument());
  layoutReady();

  const first = liveTable();
  insert(document, document.body, first.view);
  assert(isWide(first), "The main window must be watched even if it did not have focus when the plugin loaded");

  const rerendered = liveTable();
  insert(document, first.embed.parentElement, rerendered.embed);
  assert(isWide(rerendered), "Tables CodeMirror renders again must be widened without a manual refresh");

  const unseen = liveTable();
  document.body.append(unseen.view);
  handlers["file-open"]();
  assert(isWide(unseen), "Opening a note must rescan its content");

  const popout = fakeDocument();
  handlers["window-open"]({}, { document: popout });
  const popoutTable = liveTable();
  insert(popout, popout.body, popoutTable.view);
  assert(isWide(popoutTable), "Popout windows must be watched too");
  assert(popout.body.classes.has("dynamic-wide-content-live-preview"), "Popout windows must get the settings classes");

  handlers["window-close"]({}, { document: popout });
  const afterClose = liveTable();
  insert(popout, popout.body, afterClose.view);
  assert(!isWide(afterClose), "Closed windows must no longer be watched");
}
console.log("    ✔ Live Preview observers verified successfully.");

console.log("  → Issue #3: Live Preview code blocks leave room for line numbers");
{
  const [rule] = cssRules.filter(({ declarations }) => declarations.includes("var(--dynamic-wide-content-code-columns, 0)"));
  assert(rule.declarations.includes("* 1ch + max(var(--size-4-4, 16px), 3em)"), "Themes with line numbers use up to 2.8em of padding, without room for it the last word wraps");
}
console.log("    ✔ Code block padding verified successfully.");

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

console.log("  → Issue #8: Embedded bases are widened");
{
  const { document, plugin, insert } = await loadPlugin();
  const base = el("div", "internal-embed bases-embed is-loaded");
  const codeBlockBase = el("div", "block-language-base bases-embed");
  const codeBlockEmbed = el("div", "cm-embed-block cm-lang-base", codeBlockBase);
  const noteEmbed = el("div", "internal-embed markdown-embed");
  const { view } = livePreview(base, codeBlockEmbed, noteEmbed);
  insert(document, document.body, view);

  assert(base.classes.has("dynamic-wide-content-base-block"), "![[name.base]] must be widened in Live Preview");
  assert(codeBlockEmbed.classes.has("dynamic-wide-content-base-block"), "The outer block of a base code block must be widened");
  assert(!codeBlockBase.classes.has("dynamic-wide-content-base-block"), "Only the outermost element of a base may be the wide block");
  assert.deepEqual(pluginClasses(noteEmbed), [], "Note embeds must not be treated as bases");
  assert(document.body.classes.has("dynamic-wide-content-bases"), "Bases must be widened by default, also for settings saved by older versions");

  const readingBase = el("div", "internal-embed bases-embed");
  plugin.postProcess(el("div", "markdown-rendered", readingBase));
  assert(readingBase.classes.has("dynamic-wide-content-base-block"), "![[name.base]] must be widened in Reading view");

  plugin.unload();
  assert.deepEqual(pluginClasses(base), [], "Unloading the plugin must clean up bases");

  const disabled = await loadPlugin({ widenBases: false });
  assert(!disabled.document.body.classes.has("dynamic-wide-content-bases"), "The Widen bases setting must be able to turn it off");

  const css = fs.readFileSync("styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const baseRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector]) => selector.includes("base-block"));
  assert.equal(baseRules.length, 2, "styles.css must have one rule for all bases and one for cards");
  for (const [, selectors] of baseRules) {
    for (const selector of selectors.trim().split(/,\n/)) {
      assert(selector.includes("body.dynamic-wide-content.") && selector.includes(".dynamic-wide-content-bases "), "Base rules must depend on the setting");
      assert(selector.includes(":not(.callout *, .markdown-embed *)"), "Bases in callouts and embedded notes must keep their width, their container clips them");
    }
  }
  assert(baseRules[0][2].includes("max-width: var(--dynamic-wide-content-max);"), "Bases must be capped at the pane width like other wide blocks");
  assert(baseRules[0][2].includes("min-width: var(--bases-embed-width, 100%);"), "Bases must not get narrower than Obsidian makes them on phones");
  assert(baseRules[1][1].includes('[data-view-type="cards"]') && baseRules[1][2].includes("width: var(--dynamic-wide-content-max);"), "Cards need an explicit width, they have no content width");
}
console.log("    ✔ Embedded bases verified successfully.");

console.log("  → Images with an explicit size keep it");
{
  const { document, insert } = await loadPlugin();
  const sized = el("img", "");
  sized.attributes.width = "30";
  const embed = el("div", "internal-embed image-embed", sized);
  embed.attributes.width = "30";
  insert(document, document.body, livePreview(el("div", "cm-line", embed)).view);
  assert.equal(sized.getAttribute("width"), "30", "The plugin must not touch the width attribute Obsidian sets");

  const forImages = cssRules.filter(({ selector }) => /dynamic-wide-content-image-(block|inner)/.test(selector));
  const resets = forImages.filter(({ declarations }) => declarations.includes("width: auto;"));
  assert.equal(resets.length, 3, "styles.css must still show unsized images at their natural width");
  for (const { selector } of resets) {
    assert(selector.includes("[width])"), `"${selector}" must skip images with a width attribute, or ![[image.png|30]] loses its size`);
  }

  const boxes = forImages.filter(({ declarations }) => /min-width: 100%;|overflow-x: auto;/.test(declarations));
  assert.equal(boxes.length, 4, "Unsized images must still get a wide block in Reading view and in Live Preview");
  for (const { selector } of boxes) {
    assert(/:not\(:is\((img, )?\[width\], :has\(img\[width\]\)\)\)/.test(selector), `"${selector}" must skip sized images, or inline ones are forced onto their own line`);
  }

  const sizedRules = forImages.filter(({ selector }) => !/:not\([^)]*\[width\]/.test(selector));
  assert(sizedRules.length > 0, "Sizes wider than the text column need their own rule");
  for (const { selector, declarations } of sizedRules) {
    assert(/\[width\](:not\([^)]*\))*$/.test(selector), `"${selector}" must only match images with a width attribute`);
    assert(!/(^|[\s;])(width|height|display):/.test(declarations), "Sized images must keep the size and display Obsidian gives them");
  }
}
console.log("    ✔ Sized images verified successfully.");

console.log("  → Image embeds in Reading view are centered, not only moved right");
{
  const { plugin } = await loadPlugin();
  const embed = el("span", "internal-embed image-embed", el("img", ""));
  plugin.postProcess(el("div", "markdown-rendered", el("p", "", embed)));
  assert(embed.classes.has("dynamic-wide-content-image-block"), "The inline span of an image embed is the wide block in Reading view");

  const display = cssRules.filter(({ selector, declarations }) => selector.includes(".dynamic-wide-content-image-block.image-embed") && declarations.includes("display: block;"));
  assert.equal(display.length, 1, "Image embeds must be blocks in Reading view, a transform does nothing on an inline span");
  assert(display[0].selector.includes(".dynamic-wide-content-reading.dynamic-wide-content-images .markdown-rendered "), "The rule must depend on the settings");
  assert(display[0].selector.includes(":not(:is([width], :has(img[width])))"), "Sized images must stay in the line of text");
  assert(display[0].selector.includes(":not(.callout *, .markdown-embed *)"), "Images in callouts and embedded notes must stay as Obsidian shows them");
}
console.log("    ✔ Image embeds in Reading view verified successfully.");

console.log("  → Wide images in Live Preview do not make the note scroll sideways");
{
  const display = cssRules.filter(({ selector, declarations }) => selector.includes(".dynamic-wide-content-image-block.image-embed") && declarations.includes("display: flex;"));
  assert.equal(display.length, 1, "Image embeds must not stay inline-flex in Live Preview, moving them widens the area the note can scroll");
  assert(display[0].selector.includes(".dynamic-wide-content-live-preview.dynamic-wide-content-images .markdown-source-view.mod-cm6 "), "The rule must depend on the settings");
  assert(display[0].selector.includes(":not(:is([width], :has(img[width])))"), "Sized images must stay in the line of text");
  assert(display[0].selector.includes(":not(.callout *, .markdown-embed *)"), "Images in callouts and embedded notes must stay as Obsidian shows them");
}
console.log("    ✔ Wide images in Live Preview verified successfully.");

console.log("  → TaskNotes boards can grow to the width of their columns");
{
  const { document, insert } = await loadPlugin();
  const board = el("div", "tn-bases-integration tn-tasknotesKanban");
  const base = el("div", "internal-embed bases-embed tasknotes-view-active", el("div", "bases-view", board));
  const widget = el("div", "tasknotes-plugin tasknotes-relationships-widget", el("div", "relationships__bases-container", base));
  insert(document, document.body, livePreview(widget).view);
  assert(widget.classes.has("dynamic-wide-content-tasknotes-block"), "The relationships widget must be the wide block");

  const css = fs.readFileSync("styles.css", "utf8").replace(/\r\n/g, "\n");
  assert.match(css, /@container \(min-width: 700px\) \{\n[^{}]*\{\s*container-type: normal;\s*\}\n\}/, "Narrow panes must keep the containers, the compact TaskNotes toolbar depends on them");

  const lifted = cssRules.filter(({ selector, declarations }) => selector.includes(".tn-tasknotesKanban") && declarations.includes("container-type: normal;"));
  for (const mode of ["reading", "live-preview"]) {
    for (const setting of ["bases", "tasknotes"]) {
      const rules = lifted.filter(({ selector }) => selector.includes(`.dynamic-wide-content-${mode}.dynamic-wide-content-${setting} `));
      assert(rules.some(({ selector }) => selector.endsWith(":has(.tn-tasknotesKanban)")), `The embed around a board must stop being a size container (${mode}, ${setting})`);
      assert(rules.some(({ selector }) => selector.endsWith(" .tn-tasknotesKanban")), `The board must stop being a size container (${mode}, ${setting})`);
    }
  }
  for (const { selector } of lifted) {
    assert(selector.includes(":not(.callout *, .markdown-embed *)"), `"${selector}" must skip callouts and embedded notes, boards keep their width there`);
  }

  const insideWidget = cssRules.filter(({ selector, declarations }) => /base-block|\.dynamic-wide-content-bases .*tn-tasknotesKanban/.test(selector) && /left: 50%|width: var|container-type/.test(declarations));
  assert(insideWidget.length > 0, "Bases must still be widened");
  for (const { selector } of insideWidget) {
    assert(selector.includes(":not(.tasknotes-relationships-widget *)"), `"${selector}" must skip the relationships widget, or its base is moved out of the widget`);
  }
}
console.log("    ✔ TaskNotes boards verified successfully.");

console.log("  → Images without an embed around them are not stretched");
{
  const { plugin, document, insert } = await loadPlugin();
  const property = "--dynamic-wide-content-image-width";
  const image = el("img", "");
  const section = el("div", "markdown-rendered", el("p", "", image));
  plugin.postProcess(section);
  assert(image.classes.has("dynamic-wide-content-image-block"), "Without an embed the image itself is the wide block");
  assert.equal(image.styles[property], undefined, "The width is not known before the image has loaded");

  image.load(1400);
  assert.equal(image.styles[property], "1400px", "The width must be stored once the image has loaded, CSS needs it to center wide images");

  insert(document, document.body, section);
  assert.equal(image.listeners.load.size, 1, "Marking an image again must not add more listeners");

  const embedded = el("img", "");
  plugin.postProcess(el("div", "markdown-rendered", el("span", "internal-embed image-embed", embedded)));
  embedded.load(1400);
  assert.equal(embedded.styles[property], undefined, "Images inside an embed do not need it");

  plugin.unload();
  assert.equal(image.styles[property], undefined, "Unloading the plugin must clean up the stored width");
  image.load(1400);
  assert.equal(image.styles[property], undefined, "Unloading the plugin must remove the listener");

  for (const { selector } of cssRules.filter(({ selector, declarations }) => selector.includes("image-block") && declarations.includes("min-width: 100%;"))) {
    assert(selector.includes(":not(:is(img, "), `"${selector}" must skip the image itself, or min-width scales small images up to the column`);
  }

  const margins = cssRules.filter(({ selector, declarations }) => selector.includes("image-block") && declarations.includes("margin-inline: min(0px,"));
  assert.equal(margins.filter(({ declarations }) => declarations.includes(`var(${property}, 0px)`)).length, 2, "Wide images must be centered in Reading view and in Live Preview");
  for (const { selector } of margins) {
    assert(selector.includes(":not(td *, th *)"), `"${selector}" must skip table cells, negative margins cut the image off there`);
  }
}
console.log("    ✔ Images without an embed verified successfully.");

console.log("  → Small tables in Live Preview have no scrollbars");
{
  const scrolls = cssRules.findIndex(({ selector, declarations }) => selector.endsWith(".mod-cm6 .dynamic-wide-content-table-inner") && declarations.includes("overflow-x: auto;"));
  const open = cssRules.findIndex(({ selector }) => selector.endsWith(".mod-cm6 .cm-table-widget > .table-wrapper.dynamic-wide-content-table-inner"));
  assert(open > scrolls, "The wrapper inside the table widget needs its own rule, after the one that makes it scroll");
  assert(cssRules[open].declarations.includes("overflow: visible;"), "The buttons that add a row or a column stick out of the wrapper, so it must not scroll");
  assert(cssRules[open].declarations.includes("max-width: none;"), "The wrapper must be as wide as the table, or the add column button covers the cells");
}
console.log("    ✔ Small tables verified successfully.");

console.log("  → The language label of a code block stays on top");
{
  const codeLine = ".cm-line.HyperMD-codeblock.dynamic-wide-content-code-line:not(.HyperMD-list-line)";
  const lines = cssRules.find(({ selector, declarations }) => selector.endsWith(codeLine) && declarations.includes("transform: translateX(-50%);"));
  assert(lines, "Code lines in Live Preview must be widened");
  // Moving the lines puts each one above the line before it, and the label hangs down from the first line.
  const first = cssRules.find(({ selector }) => selector === lines.selector.replace(".HyperMD-codeblock.", ".HyperMD-codeblock-begin."));
  assert(first?.declarations.includes("z-index: 1;"), "The first line must be above the second, or that one covers half of the language label");
}
console.log("    ✔ Language label verified successfully.");

console.log("  → Themes that center every block themselves (Minimal)");
{
  const className = "dynamic-wide-content-centered-blocks";
  const { document, plugin, handlers } = await loadPlugin();
  assert(!document.body.classes.has(className), "Themes with a narrow text column must keep the normal rules");

  let lineWidth = "";
  document.defaultView = { getComputedStyle: () => ({ getPropertyValue: (name) => (name === "--content-line-width" ? lineWidth : "") }) };
  lineWidth = " min(40rem, 88%)";
  handlers["css-change"]();
  assert(document.body.classes.has(className), "Switching to Minimal must be noticed without a restart");
  lineWidth = "";
  handlers["css-change"]();
  assert(!document.body.classes.has(className), "Switching back to another theme must be noticed too");
  lineWidth = "40rem";
  handlers["css-change"]();
  plugin.unload();
  assert(!document.body.classes.has(className), "Unloading the plugin must remove the class");

  const rules = cssRules.filter(({ selector }) => selector.includes(`.${className}.`));
  const centered = rules.filter(({ declarations }) => declarations.includes("transform: none;"));
  assert(centered.some(({ selector }) => selector.includes(".cm-content > .dynamic-wide-content-wide-block")), "Blocks in Live Preview must use the theme's centering");
  assert(centered.some(({ selector }) => selector.includes(".cm-content > .cm-line.HyperMD-codeblock.dynamic-wide-content-code-line")), "Code lines in Live Preview must use the theme's centering");
  assert(centered.some(({ selector }) => selector.includes(".markdown-preview-sizer > .dynamic-wide-content-wide-block")), "Blocks in Reading view must use the theme's centering");
  for (const { selector, declarations } of centered) {
    assert(/left: auto;/.test(declarations) && /--container-table-margin: auto;/.test(declarations), `"${selector}" must not add its own offset to the theme's margins, or blocks end up too far right`);
    assert(declarations.includes("min-width: var(--content-line-width);"), `"${selector}" must not use 100%, the column is as wide as the pane there`);
    assert(selector.includes(".is-readable-line-width "), `"${selector}" must only apply with readable line width on`);
  }
  assert(cssRules.some(({ selector, declarations }) => selector.includes("dynamic-wide-content-code-line") && declarations.includes("var(--dynamic-wide-content-column, 100%)")), "Short code blocks must stay as wide as the text");
}
console.log("    ✔ Themes that center every block verified successfully.");

console.log("  → Wide blocks in callouts and embedded notes are not widened past them");
{
  // left: 50% with a transform, or the pane width as a limit, moves a block outside the callout that clips it.
  const breaksOut = ({ declarations }) => declarations.includes("left: 50%;") || declarations.includes("var(--dynamic-wide-content-max)");
  const blockRules = cssRules.filter((rule) => /dynamic-wide-content-\w+-block/.test(rule.selector) && breaksOut(rule));

  for (const type of ["table", "code", "diagram", "image", "base", "tasknotes"]) {
    for (const mode of ["reading", "live-preview"]) {
      assert(
        blockRules.some(({ selector }) => selector.includes(`.dynamic-wide-content-${mode}.`) && selector.includes(`.dynamic-wide-content-${type}-block`)),
        `Top level ${type} blocks must still be widened (${mode})`
      );
    }
  }
  for (const { selector } of blockRules) {
    assert(selector.includes(":not(.callout *, .markdown-embed *)"), `"${selector}" must skip callouts and embedded notes, they clip the left side`);
  }

  for (const type of ["table", "code", "diagram", "tasknotes"]) {
    const inner = cssRules.filter(({ selector, declarations }) => selector.endsWith(`.dynamic-wide-content-${type}-inner`) && declarations.includes("overflow-x: auto;"));
    assert.equal(inner.length, 2, `Wide ${type} content must stay scrollable in Reading view and in Live Preview`);
    for (const { selector } of inner) {
      assert(!selector.includes(":not("), `"${selector}" must also scroll in callouts and embedded notes`);
    }
  }

  const naturalWidth = cssRules.filter(({ selector, declarations }) => selector.includes("image-block") && declarations.includes("width: auto;"));
  for (const { selector } of naturalWidth) {
    assert(selector.includes(":not(.callout *, .markdown-embed *)"), `"${selector}" must let images shrink to fit callouts and embedded notes`);
  }
}
console.log("    ✔ Callouts and embedded notes verified successfully.");

console.log("\n🎉 REPORTED ISSUE TESTS PASSED!");
