"use strict";
// FlightClub Markdown · Native in-plugin renderer for Callout Headings (`## [!type] Title`)
// and Inline Callouts (`[!type]{text}` / `[!type]`) across Reading View and CM6 Live Preview.
// Works on Obsidian >= 1.5.0 without external Callout Studio, and yields automatically if
// the optional `callout-studio` community plugin is active.

const ALIASES = new Map([
  ["summary", "abstract"], ["tldr", "abstract"],
  ["hint", "tip"], ["important", "tip"],
  ["check", "success"], ["done", "success"],
  ["help", "question"], ["faq", "question"],
  ["caution", "warning"], ["attention", "warning"],
  ["fail", "failure"], ["missing", "failure"],
  ["error", "danger"], ["cite", "quote"],
]);

const LABELS = {
  note: "Нотатка",
  info: "Довідка",
  tip: "Порада",
  todo: "До виконання",
  question: "Питання",
  warning: "Увага",
  danger: "Небезпека",
  bug: "Помилка",
  success: "Готово",
  example: "Приклад",
  quote: "Цитата",
  abstract: "Підсумок",
  failure: "Невдала спроба",
};

const TONES = {
  bug: "danger",
  failure: "danger",
  danger: "danger",
  warning: "warning",
  question: "warning",
  tip: "positive",
  success: "positive",
  todo: "important",
  abstract: "important",
  example: "important",
  quote: "quote",
  note: "note",
  info: "note",
};

// Exact same safe grammar as src/lib/vault/markdown.js and CustomMarkdownPage.tsx.
const INLINE_TOKEN_RE = /\[!([\p{L}\p{N}][\p{L}\p{N}_-]{0,79})\](?:\{([^{}\n\[\]]{1,300})\}|(?![({\[]))/gu;
const HEADING_LINE_RE = /^(#{1,6}[ \t]+)\[!([\p{L}\p{N}][\p{L}\p{N}_-]{0,79})\](?![({\[]|\{)(?=[ \t]+\S|[ \t]*$)/u;
const HEADING_TEXT_START_RE = /^\[!([\p{L}\p{N}][\p{L}\p{N}_-]{0,79})\](?![({\[]|\{)(?=[ \t]|$)/u;
const BLOCKQUOTE_CALLOUT_RE = /^[ \t]*(?:>[ \t]*)+\[![\p{L}\p{N}]/u;
const EXCLUDED_DOM = "code, pre, a, button, script, style, textarea, input, .fc-studio-tag, .frontmatter, .metadata-container, .math, .cm-math";
const EXCLUDED_SYNTAX = /code[-_ ]?(?:block|text|span)|(?:inline|fenced|indented|hmd)[-_ ]?code|frontmatter|comment|math|\burl\b|\bhtml\b/i;

function resolveCalloutMeta(rawKind) {
  const lower = String(rawKind || "").toLowerCase();
  const canonical = ALIASES.get(lower) || lower;
  const tone = Object.prototype.hasOwnProperty.call(TONES, canonical) ? TONES[canonical] : "note";
  const labelUa = Object.prototype.hasOwnProperty.call(LABELS, canonical) ? LABELS[canonical] : String(rawKind || "");
  return { rawKind: String(rawKind || ""), kind: canonical, tone, labelUa };
}

function isEscapedAt(text, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return (slashes % 2) === 1;
}

function scanInlineTokens(text) {
  const src = String(text || "");
  if (!src.includes("[!")) return [];
  const out = [];
  INLINE_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = INLINE_TOKEN_RE.exec(src)) !== null) {
    if (isEscapedAt(src, m.index)) continue;
    const end = m.index + m[0].length;
    // Never reinterpret a raw blockquote callout header (`[!warning]+` / `[!warning]-`) as an inline badge.
    if (!m[2] && (src[end] === "+" || src[end] === "-")) continue;
    const meta = resolveCalloutMeta(m[1]);
    out.push({
      from: m.index,
      to: end,
      raw: m[0],
      hasPhrase: typeof m[2] === "string",
      label: m[2] || m[1],
      ...meta,
    });
  }
  return out;
}

function hasExternalCalloutStudio(app) {
  return Boolean(app?.plugins?.plugins?.["callout-studio"]);
}

function createCalloutTagElement(doc, token) {
  const mark = doc.createElement("mark");
  mark.className = "fc-studio-tag";
  mark.setAttribute("data-fc-callout-tone", token.tone);
  mark.setAttribute("data-fc-callout-kind", token.kind);
  const tip = token.labelUa && token.labelUa.toLowerCase() !== token.kind
    ? `${token.labelUa} · ${token.kind}`
    : token.kind;
  mark.setAttribute("title", tip);
  mark.textContent = token.label;
  return mark;
}

function firstMeaningfulTextNode(container) {
  const doc = container.ownerDocument;
  if (!doc || typeof doc.createTreeWalker !== "function") return null;
  const walker = doc.createTreeWalker(container, 4, {
    acceptNode(node) {
      if (!node.data || !node.data.trim()) return 2;
      if (node.parentElement?.closest?.(".heading-collapse-indicator, code, pre, script, style")) return 2;
      return 1;
    },
  });
  return walker.nextNode() ? walker.currentNode : null;
}

function renderReadingCallouts(element, app) {
  if (!element || hasExternalCalloutStudio(app)) return false;
  const doc = element.ownerDocument;
  if (!doc) return false;
  let changed = false;

  const headings = [];
  if (/^H[1-6]$/.test(element.tagName || "")) headings.push(element);
  if (typeof element.querySelectorAll === "function") {
    for (const h of element.querySelectorAll("h1, h2, h3, h4, h5, h6")) headings.push(h);
  }
  for (const h of headings) {
    if (h.classList?.contains?.("fc-studio-heading")) continue;
    const first = firstMeaningfulTextNode(h);
    if (!first) continue;
    const trimmed = first.data.trimStart();
    const hm = HEADING_TEXT_START_RE.exec(trimmed);
    if (!hm) continue;
    const meta = resolveCalloutMeta(hm[1]);
    h.classList.add("fc-studio-heading");
    h.setAttribute("data-fc-callout-tone", meta.tone);
    h.setAttribute("data-fc-callout-kind", meta.kind);
    changed = true;
  }

  if (typeof doc.createTreeWalker !== "function") return changed;
  const walker = doc.createTreeWalker(element, 4, {
    acceptNode(node) {
      if (!node.data || !node.data.includes("[!")) return 2;
      if (node.parentElement?.closest?.(EXCLUDED_DOM)) return 2;
      return 1;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);

  for (const node of nodes) {
    const tokens = scanInlineTokens(node.data);
    if (!tokens.length) continue;
    const frag = doc.createDocumentFragment();
    let cursor = 0;
    for (const tok of tokens) {
      if (tok.from > cursor) frag.append(doc.createTextNode(node.data.slice(cursor, tok.from)));
      frag.append(createCalloutTagElement(doc, tok));
      cursor = tok.to;
    }
    if (cursor < node.data.length) frag.append(doc.createTextNode(node.data.slice(cursor)));
    node.replaceWith(frag);
    changed = true;
  }
  return changed;
}

function tokenInExcludedSyntax(tree, from, to) {
  if (!tree) return false;
  for (let node = tree.resolveInner(from, 1); node; node = node.parent) {
    if (EXCLUDED_SYNTAX.test(node.name)) return true;
  }
  let excluded = false;
  tree.iterate({
    from,
    to,
    enter(ref) {
      if (EXCLUDED_SYNTAX.test(ref.name)) excluded = true;
      return !excluded;
    },
  });
  return excluded;
}

function registerNativeCalloutRendering(plugin, obsidian) {
  if (typeof plugin.registerMarkdownPostProcessor === "function") {
    plugin.registerMarkdownPostProcessor((element) => {
      renderReadingCallouts(element, plugin.app);
    });
  }

  if (typeof plugin.registerEditorExtension !== "function") return;
  let Prec, Decoration, ViewPlugin, WidgetType, syntaxTree;
  try {
    ({ Prec } = require("@codemirror/state"));
    ({ Decoration, ViewPlugin, WidgetType } = require("@codemirror/view"));
    ({ syntaxTree } = require("@codemirror/language"));
  } catch {
    return;
  }

  const isLivePreview = (state) => Boolean(obsidian?.editorLivePreviewField && state.field(obsidian.editorLivePreviewField, false));

  class CalloutTagWidget extends WidgetType {
    constructor(token) {
      super();
      this.token = token;
    }
    eq(other) {
      return this.token.raw === other.token.raw && this.token.tone === other.token.tone;
    }
    toDOM(view) {
      return createCalloutTagElement(view.dom.ownerDocument, this.token);
    }
    ignoreEvent() {
      return false;
    }
  }

  function hasVisibleCalloutToken(view) {
    const { state, visibleRanges } = view;
    for (const range of visibleRanges || []) {
      if (state.doc.sliceString(range.from, range.to).includes("[!")) return true;
    }
    return false;
  }

  function buildDecorations(view) {
    if (hasExternalCalloutStudio(plugin.app)) return Decoration.none;
    const { state, visibleRanges } = view;
    if (!isLivePreview(state)) return Decoration.none;
    let tree = null;
    const seen = new Set();
    const specs = [];

    for (const range of visibleRanges || []) {
      const startLine = state.doc.lineAt(range.from).number;
      const endLine = state.doc.lineAt(range.to).number;
      for (let num = startLine; num <= endLine; num++) {
        if (seen.has(num)) continue;
        seen.add(num);
        const line = state.doc.line(num);
        const text = line.text;
        if (!text.includes("[!") || BLOCKQUOTE_CALLOUT_RE.test(text)) continue;

        const hm = HEADING_LINE_RE.exec(text);
        if (hm) {
          if (!tree) tree = syntaxTree(state);
          const tokenStart = line.from + hm[1].length;
          if (!tokenInExcludedSyntax(tree, tokenStart, tokenStart + 2)) {
            const meta = resolveCalloutMeta(hm[2]);
            specs.push(
              Decoration.line({
                attributes: {
                  class: "fc-studio-heading",
                  "data-fc-callout-tone": meta.tone,
                  "data-fc-callout-kind": meta.kind,
                },
              }).range(line.from),
            );
          }
        }

        const tokens = scanInlineTokens(text);
        for (const tok of tokens) {
          const from = line.from + tok.from;
          const to = line.from + tok.to;
          const cursorInside = state.selection.ranges.some((sel) => sel.from <= to && sel.to >= from);
          if (cursorInside) continue;
          if (!tree) tree = syntaxTree(state);
          if (tokenInExcludedSyntax(tree, from, to)) continue;
          specs.push(Decoration.replace({ widget: new CalloutTagWidget(tok) }).range(from, to));
        }
      }
    }

    return specs.length ? Decoration.set(specs, true) : Decoration.none;
  }

  const extension = ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.decorations = buildDecorations(view);
      }
      update(update) {
        if (hasExternalCalloutStudio(plugin.app)) {
          if (this.decorations && this.decorations !== Decoration.none && this.decorations.size > 0) {
            this.decorations = Decoration.none;
          }
          return;
        }
        const prevLp = isLivePreview(update.startState);
        const nextLp = isLivePreview(update.state);
        if (!nextLp) {
          if (this.decorations && this.decorations !== Decoration.none && this.decorations.size > 0) {
            this.decorations = Decoration.none;
          }
          return;
        }
        const isEmpty = !this.decorations || this.decorations === Decoration.none || this.decorations.size === 0;
        const treeChanged = !isEmpty && syntaxTree(update.startState) !== syntaxTree(update.state);
        if (!update.docChanged && !update.selectionSet && !update.viewportChanged && prevLp === nextLp && !treeChanged) {
          return;
        }
        if (isEmpty && !hasVisibleCalloutToken(update.view)) return;
        this.decorations = buildDecorations(update.view);
      }
    },
    { decorations: (inst) => inst.decorations },
  );

  plugin.registerEditorExtension(Prec.low(extension));
}

module.exports = {
  ALIASES,
  LABELS,
  TONES,
  resolveCalloutMeta,
  scanInlineTokens,
  hasExternalCalloutStudio,
  createCalloutTagElement,
  renderReadingCallouts,
  registerNativeCalloutRendering,
};
