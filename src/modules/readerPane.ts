import { createAbortController, fetchWithAbort } from "../utils/abortPolyfill";
import MarkdownIt from "markdown-it";
import katex from "katex";
import hljs from "highlight.js";
import {
  buildCleanDialogHistoryForApi,
  cleanToolLeakage,
  configureMarkdownMath,
  configureMarkdownForNote,
   decodeBasicHtmlEntities,
  EMPTY_CLEANED_MODEL_PLACEHOLDER,
  sanitizeMessageForModelHistory,
  setSafeInnerHTML,
  unwrapKatexHtml,
} from "../utils/markdownSanitizer";
import { config, version as pkgVersion } from "../../package.json";
import Addon, { ChatMessage } from "../addon";
import { getSettings } from "./settings";
import { buildSidebarToolContextPrompt } from "./sidebarToolPrompt";
import { getLocaleID } from "../utils/locale";
import {
  getProviderConfig,
  GEMINI_MODELS,
  DEEPSEEK_MODELS,
  DOUBAO_MODELS
} from "../constants";
import { getProvider } from "../providers";
import {
  hasRagIndex,
  loadRagIndex,
  buildRagIndexForItem,
  type RagIndex,
} from "./ragIndex";
import { searchChunksBalanced } from "./ragSearch";
import {
  copyMarkdownToClipboard,
  initMathCopyListener,
  normalizeMarkdownForExport,
  callAI,
  callAIStream as callAIStreamCore,
  mergeUserAndTimeout,
  rewriteQueryForSearch,
  getFullAnalysisSettings,
  ensureGlobals as ensureAnalysisGlobals,
  makeAbortError,
} from "./multiPaperChatCore";
import {
  compactDialogMessagesForRequest,
  sliceRecentDialogMessages,
  estimateTokens,
  estimateDialogMessagesTokens,
  estimateUserPartsArrayTokens,
  COMPACTION_SUMMARY_MARKER,
  type DialogMessage,
} from "../utils/contextCompaction";
import {
  escapeHtml,
  getBestPdfAttachment,
  getPdfText,
  getPdfBase64,
  getFileData,
  arrayBufferToBase64,
} from "../utils/pdfHelpers";
import {
  createSmartScrollController,
  type SmartScrollController,
  type SmartScrollState,
} from "../utils/chatScroll";

Zotero.debug("[ResearchCopilot] Loading readerPane module...");

let md: any = null;
let mermaidInitialized = false;
let mermaidLib: any = null;

/**
 * Zotero's ItemPaneManager may re-render a section at any time (sidebar scroll,
 * layout change, item metadata update, etc.).  When that happens `renderChat` is
 * called with a *new* `body` element and all previously-created DOM references
 * become detached.  An in-flight streaming loop that still closes over the *old*
 * `renderMessages` / `setBusy` would keep writing to invisible nodes.
 *
 * This map always holds the **latest** closures for each session key so that the
 * streaming loop can pick them up after a re-render.
 */
const _sidebarScrollStates = new Map<string, SmartScrollState>();

const _livePane = new Map<string, {
  body: HTMLElement;
  renderMessages: (forceScroll?: boolean) => void;
  updateStreamingBubble: () => void;
  finalizeStreamingTurn: (fromIdx: number) => void;
  setBusy: (busy: boolean) => void;
  scrollCtrl: SmartScrollController;
}>();

export function cleanupReaderPanes() {
  for (const [, pane] of _livePane) {
    try {
      pane.scrollCtrl.destroy();
    } catch {}
  }
  _livePane.clear();
}

// escapeHtml removed — using shared import from pdfHelpers.ts

function encodeMermaidSource(text: string) {
  return encodeURIComponent(text);
}

function decodeMermaidSource(text: string) {
  return decodeURIComponent(text);
}

const MERMAID_START_RE =
  /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|journey|gantt|pie|mindmap|timeline|gitGraph|quadrantChart|xychart-beta|sankey-beta|requirementDiagram|block-beta|packet-beta|architecture-beta)\b/i;

function normalizeMermaidBlock(text: string) {
  if (!text) return text;
  if (/```mermaid[\s\S]*?```/i.test(text)) return text;
  const trimmed = text.trimStart();
  if (MERMAID_START_RE.test(trimmed)) {
    return `\`\`\`mermaid\n${trimmed}\n\`\`\``;
  }
  return text;
}

function ensureMermaidInit() {
  if (!mermaidLib) return;
  if (mermaidInitialized) return;
  mermaidLib.initialize({
    startOnLoad: false,
    securityLevel: "loose",
    suppressErrorRendering: false,
    theme: "default",
  });
  mermaidInitialized = true;
}

async function getMermaidLib() {
  if (mermaidLib) return mermaidLib;
  try {
    const mod: any = await import("mermaid");
    mermaidLib = mod?.default || mod;
    return mermaidLib;
  } catch (e) {
    Zotero.debug(`[ResearchCopilot] Mermaid module load failed: ${e}`);
    return null;
  }
}

async function renderMermaidInElement(root: HTMLElement) {
  const nodes = Array.from(root.querySelectorAll(".gemini-chat-mermaid")) as HTMLElement[];
  if (nodes.length === 0) return;

  const lib = await getMermaidLib();
  if (!lib) {
    for (const node of nodes) {
      if (node.getAttribute("data-rendered") === "true") continue;
      const raw = node.getAttribute("data-mermaid");
      if (!raw) continue;
      let diagramText = "";
      try {
        diagramText = decodeMermaidSource(raw);
      } catch (_e) {
        diagramText = "";
      }
      node.classList.add("gemini-chat-mermaid-error");
      node.textContent = diagramText || "Mermaid is unavailable in current runtime.";
      node.setAttribute("data-rendered", "true");
    }
    return;
  }

  ensureMermaidInit();
  for (const node of nodes) {
    if (node.getAttribute("data-rendered") === "true") continue;
    const raw = node.getAttribute("data-mermaid");
    if (!raw) continue;

    let diagramText = "";
    try {
      diagramText = decodeMermaidSource(raw);
    } catch (e) {
      Zotero.debug(`[ResearchCopilot] Mermaid decode failed: ${e}`);
      continue;
    }

    try {
      const id = `gemini-mermaid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const { svg, bindFunctions } = await lib.render(id, diagramText);
      node.innerHTML = svg;
      node.setAttribute("data-rendered", "true");
      if (typeof bindFunctions === "function") bindFunctions(node);
    } catch (e) {
      Zotero.debug(`[ResearchCopilot] Mermaid render failed: ${e}`);
      node.classList.add("gemini-chat-mermaid-error");
      node.textContent = `Mermaid render error\n\n${diagramText}`;
      node.setAttribute("data-rendered", "true");
    }
  }
}

function getMarkdown() {
  if (!md) {
    try {
      Zotero.debug("[ResearchCopilot] Initializing MarkdownIt...");
      md = new MarkdownIt({
        xhtmlOut: true, // Use '/' to close single tags (<br />)
        html: true,
        linkify: true,
        // false: smart quotes break **bold** when adjacent to CJK punctuation/quotes in markdown-it.
        typographer: false,
        breaks: true,
        highlight: (str: string, lang: string) => {
          if (lang && hljs.getLanguage(lang)) {
            try {
              const out = hljs.highlight(str, { language: lang, ignoreIllegals: true }).value;
              return `<pre class="gemini-code-block hljs"><code>${out}</code></pre>`;
            } catch (e) {
              Zotero.debug(`[ResearchCopilot] hljs language render failed (${lang}): ${e}`);
            }
          }
          try {
            const out = hljs.highlightAuto(str).value;
            return `<pre class="gemini-code-block hljs"><code>${out}</code></pre>`;
          } catch (e) {
            Zotero.debug(`[ResearchCopilot] hljs auto render failed: ${e}`);
            return `<pre class="gemini-code-block"><code>${escapeHtml(str)}</code></pre>`;
          }
        },
      });

      const defaultFence = md.renderer.rules.fence;
      md.renderer.rules.fence = (tokens: any[], idx: number, options: any, env: any, self: any) => {
        const token = tokens[idx];
        const info = (token.info || "").trim().toLowerCase();
        if (info === "mermaid") {
          const encoded = encodeMermaidSource(token.content || "");
          return `<div class="gemini-chat-mermaid" data-mermaid="${encoded}"></div>`;
        }
        if (defaultFence) {
          return defaultFence(tokens, idx, options, env, self);
        }
        return self.renderToken(tokens, idx, options);
      };

      Zotero.debug("[ResearchCopilot] Initializing TexMath...");
      configureMarkdownMath(md, katex);
      Zotero.debug("[ResearchCopilot] MarkdownIt initialized success.");
    } catch (e) {
      Zotero.debug(`[ResearchCopilot] Failed to init Markdown: ${e} `);
      md = {
        render: (text: string) => text,
      };
    }
  }
  return md;
}

let mdForNote: any = null;
function getMarkdownForNote() {
  if (!mdForNote) {
    try {
      mdForNote = new MarkdownIt({
        xhtmlOut: true,
        html: true,
        linkify: true,
        typographer: true,
        breaks: true,
        highlight: (str: string, lang: string) => {
          if (lang && hljs.getLanguage(lang)) {
            try { return `<pre class="gemini-code-block hljs"><code>${hljs.highlight(str, { language: lang, ignoreIllegals: true }).value}</code></pre>`; } catch (e) { }
          }
          try { return `<pre class="gemini-code-block hljs"><code>${hljs.highlightAuto(str).value}</code></pre>`; } catch (e) {
            return `<pre class="gemini-code-block"><code>${escapeHtml(str)}</code></pre>`;
          }
        },
      });
      configureMarkdownForNote(mdForNote);
    } catch (e) { }
  }
  return mdForNote;
}


function renderMdForNote(text: string): string {
  try { return getMarkdownForNote().render(normalizeMarkdownForExport(text)); } catch (_) { return escapeHtml(text); }
}

type RenderOptions = {
  body: HTMLElement;
  item: Zotero.Item;
};

export function registerReaderPane(addon: Addon): string {
  const paneKey =
    Zotero.ItemPaneManager.registerSection({
      paneID: "gemini-chat",
      pluginID: config.addonID,
      header: {
        l10nID: getLocaleID("section-header"),
        icon: `chrome://${config.addonRef}/content/icons/gemini.svg`,
      },
      sidenav: {
        l10nID: getLocaleID("section-sidenav"),
        icon: `chrome://${config.addonRef}/content/icons/gemini.svg`,
      },
      bodyXHTML: `<div class="gemini-chat-body"></div>`,
      onRender: ({ body, item }: RenderOptions) => {
        // Only render if we are likely in a valid context.
        if (!body || !item) return;
        renderChat(body, item, addon);
      },
      onItemChange: async ({ tabType, body, item, setEnabled }: any) => {
        // Strictly only enable for "reader"
        const enabled = tabType === "reader";
        if (typeof setEnabled === "function") setEnabled(enabled);

        if (enabled && body && item) {
          renderChat(body, item, addon);
        } else if (body) {
          body.removeAttribute("data-rc-mounted-key");
          body.innerHTML = "";
        }
      },
    }) || "";

  return paneKey;
}

export function registerSidebarButton(getPaneKey: () => string) {
  if (!Zotero.Reader) {
    Zotero.debug("[ResearchCopilot] Zotero.Reader not found, skipping sidebar button registration.");
    return;
  }
  Zotero.Reader.registerEventListener(
    "renderSidebarAnnotationHeader",
    (event) => {
      try {
        const { doc, append } = event;
        if (!doc || doc.getElementById("gemini-chat-sidebar-button")) return;

        // Ensure we are in a valid window context
        if (!doc.ownerGlobal || !doc.ownerGlobal.Zotero) return;

        const btn = doc.createElementNS(
          "http://www.w3.org/1999/xhtml",
          "button",
        );
        btn.id = "gemini-chat-sidebar-button";
        btn.className = "gemini-chat-jump";
        btn.textContent = "Research Copilot";
        btn.setAttribute("data-l10n-id", getLocaleID("sidebar-button"));

        btn.title = "Open Research Copilot chat pane";
        btn.style.cssText =
          "border:1px solid transparent;border-radius:4px;padding:2px 6px;cursor:pointer;background:var(--color-field-bg, #ececec);";
        btn.addEventListener("click", (e) => {
          // Use stopImmediatePropagation to be sure, but be careful
          e.preventDefault();
          e.stopPropagation();
          const paneKey = getPaneKey();
          if (!paneKey) return;

          const details = doc.querySelector("item-details") as any;
          if (details && typeof details.scrollToPane === "function") {
            details.scrollToPane(paneKey);
          }
        });
        append(btn);
      } catch (e) {
        Zotero.debug(`[ResearchCopilot] Error in renderSidebarAnnotationHeader: ${e}`);
      }
    },
    config.addonID,
  );
}

function renderChat(body: HTMLElement, item: Zotero.Item, addon: Addon) {
  Zotero.debug(`[ResearchCopilot] renderChat called for item ${item?.id}`);

  if (!item || !item.id) {
    Zotero.debug("[ResearchCopilot] renderChat aborted: invalid item");
    return;
  }

  try {
    // Stable key: parent item vs attachment both map to the same open PDF, so + context survives re-renders.
    const openPdfForKey =
      item.isAttachment() && item.attachmentContentType === "application/pdf"
        ? item
        : getBestAttachment(item);
    const itemKey = openPdfForKey ? `pdf-${openPdfForKey.id}` : `item-${item.id}`;
    const messages = addon.getSession(itemKey);
    const doc = body.ownerDocument;
    const HTML_NS = "http://www.w3.org/1999/xhtml";

    const createElement = (tagName: string) => {
      return doc.createElementNS(HTML_NS, tagName) as HTMLElement;
    };

    // Safely get head
    const head = doc.head || doc.getElementsByTagName("head")[0] || doc.documentElement;

    let currentSettings: any = {};
    try {
      currentSettings = getSettings();
    } catch (e) {
      Zotero.debug(`[ResearchCopilot] Error getting settings: ${e}`);
    }

    // Inject / update CSS when version changes
    try {
      let style = doc.getElementById("gemini-chat-styles") as HTMLElement | null;
      const isNewStyle = !style;
      if (!style) {
        style = createElement("style");
        style.id = "gemini-chat-styles";
      }
      if (isNewStyle || style.getAttribute("data-rc-ver") !== pkgVersion) {
        style.setAttribute("data-rc-ver", pkgVersion);
        style.textContent = `
          :root {
            --gemini-bg-app: #f5f5f7; /* iOS-like background */
            --gemini-bg-header: rgba(245, 245, 247, 0.95); /* Match app bg */
            --gemini-bg-bubble-user: #007AFF;
            --gemini-bg-bubble-model: #ffffff;
            --gemini-text-primary: #1d1d1f;
            --gemini-text-secondary: #86868b;
            --gemini-border-light: #e5e5e5;
            --gemini-input-bg: #ffffff;
            --gemini-shadow-sm: 0 1px 2px rgba(0,0,0,0.04);
          }
          .gemini-chat-body {
            overflow: hidden !important;
            min-width: 0 !important;
            max-width: 100% !important;
            width: 100% !important;
            box-sizing: border-box !important;
            contain: inline-size !important;
          }
          .gemini-chat-wrapper {
            display: flex;
            flex-direction: column;
            height: ${currentSettings.chatHeight || 500}px;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            background-color: var(--gemini-bg-app);
            color: var(--gemini-text-primary);
            font-size: 14px;
            width: 100%;
            min-width: 0;
            overflow: hidden;
            box-sizing: border-box;
            contain: inline-size;
            position: relative;
          }
          .gemini-chat-resize-handle {
            height: 6px;
            cursor: ns-resize;
            background: transparent;
            position: relative;
            flex-shrink: 0;
            z-index: 20;
            transition: background 0.15s;
          }
          .gemini-chat-resize-handle::after {
            content: '';
            position: absolute;
            left: 50%;
            top: 50%;
            transform: translate(-50%, -50%);
            width: 32px;
            height: 3px;
            border-radius: 2px;
            background: var(--gemini-border-light);
            transition: background 0.15s, width 0.15s;
          }
          .gemini-chat-resize-handle:hover::after {
            background: #007AFF;
            width: 48px;
          }
          .gemini-chat-header {
            padding: 12px 16px;
            background: var(--gemini-bg-header);
            border-bottom: 1px solid var(--gemini-border-light);
            display: flex;
            flex-direction: column;
            gap: 10px;
            z-index: 10;
            min-width: 0;
            overflow: hidden;
          }
          .gemini-chat-title-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 8px;
            min-width: 0;
          }
          .gemini-chat-title-group {
            display: flex;
            align-items: center;
            gap: 8px;
            flex: 1;
            min-width: 0; /* Allow shrinking */
          }
          .gemini-chat-title {
            font-weight: 600;
            font-size: 15px;
            background: linear-gradient(135deg, #007AFF, #5856D6);
            -webkit-background-clip: text;
            -webkit-text-fill-color: transparent;
            flex-shrink: 0;
          }
          .gemini-chat-model-select {
            font-size: 12px;
            padding: 4px 8px;
            border: 1px solid var(--gemini-border-light);
            border-radius: 6px;
            max-width: 200px;
            background-color: transparent;
            color: var(--gemini-text-primary);
            cursor: pointer;
            transition: all 0.2s;
            flex-shrink: 1; /* Allow shrinking */
            min-width: 0;
          }
          .gemini-chat-model-select:hover {
            border-color: #007AFF;
          }
          .gemini-chat-subtitle {
            font-size: 11px;
            color: var(--gemini-text-secondary);
            overflow: hidden;
            text-overflow: ellipsis;
            padding-left: 2px;
            display: -webkit-box;
            -webkit-line-clamp: 1;
            -webkit-box-orient: vertical;
            word-break: break-all;
          }
          
          /* Prompts Area */
          .gemini-chat-prompts {
            display: flex;
            gap: 8px;
            flex-wrap: wrap; /* Allow wrapping */
            padding: 2px 0 6px 0;
          }

          .gemini-chat-prompt-chip {
            white-space: nowrap;
            padding: 6px 12px;
            font-size: 12px;
            border: 1px solid transparent;
            border-radius: 16px;
            background: white;
            box-shadow: var(--gemini-shadow-sm);
            cursor: pointer;
            transition: all 0.2s cubic-bezier(0.25, 0.8, 0.25, 1);
            color: var(--gemini-text-primary);
            font-weight: 500;
          }
          .gemini-chat-prompt-chip:hover {
            transform: translateY(-1px);
            box-shadow: 0 2px 5px rgba(0,0,0,0.08);
            color: #007AFF;
          }
          
          /* Copy Math Button */
          .katex-mathml { user-select: none; -webkit-user-select: none; -moz-user-select: none; }
          .katex-display { overflow-x: auto; overflow-y: hidden; max-width: 100%; padding: 2px 0; }
          .katex-display, .katex { position: relative; }
          .copy-math-btn {
            position: absolute;
            top: -12px;
            right: 0;
            display: none;
            background: rgba(0, 0, 0, 0.7);
            color: white;
            border: none;
            padding: 2px 6px;
            border-radius: 4px;
            font-size: 10px;
            cursor: pointer;
            z-index: 50;
            white-space: nowrap;
          }
          .katex-display:hover .copy-math-btn,
          .katex:hover .copy-math-btn {
            display: block;
          }
          .copy-math-btn:hover { background: black; }

          .gemini-chat-messages {
            flex: 1;
            overflow-y: auto;
            overflow-x: hidden;
            overflow-anchor: none;
            padding: 16px;
            display: flex;
            flex-direction: column;
            gap: 16px;
            min-width: 0;
          }


          .gemini-chat-bubble {
            max-width: 88%;
            padding: 10px 14px;
            border-radius: 18px;
            position: relative;
            font-size: 14px;
            line-height: 1.5;
            word-wrap: break-word;
            overflow-wrap: break-word;
            box-shadow: var(--gemini-shadow-sm);
            user-select: text;
          }
          .gemini-chat-bubble.user {
            align-self: flex-end;
            background: var(--gemini-bg-bubble-user);
            color: white;
            border-bottom-right-radius: 4px;
            background-image: linear-gradient(135deg, #007AFF, #005ecb);
          }
          .gemini-chat-bubble.model {
            align-self: flex-start;
            background: var(--gemini-bg-bubble-model);
            color: var(--gemini-text-primary);
            border-bottom-left-radius: 4px;
            display: flex;
            flex-direction: column;
          }
          .rc-bubble-body {
            min-width: 0;
          }
          .gemini-chat-bubble.model .rc-copy-md-footer,
          .gemini-chat-copy-md-footer {
            margin-top: 8px;
            padding-top: 8px;
            border-top: 1px solid var(--gemini-border-light);
            display: flex;
            justify-content: flex-end;
            flex-shrink: 0;
          }
          .gemini-chat-bubble.model .rc-copy-md-btn,
          .gemini-chat-copy-md-btn {
            font-size: 11px;
            padding: 4px 10px;
            border-radius: 6px;
            border: 1px solid var(--gemini-border-light);
            background: #fff;
            cursor: pointer;
            color: #007AFF;
          }
          .gemini-chat-bubble.model .rc-copy-md-btn:hover,
          .gemini-chat-copy-md-btn:hover {
            background: rgba(0, 122, 255, 0.08);
            border-color: #007AFF;
          }
          .gemini-chat-bubble.system {
            align-self: center;
            background-color: transparent;
            box-shadow: none;
            color: var(--gemini-text-secondary);
            font-size: 11px;
            padding: 4px 8px;
            border: 1px solid var(--gemini-border-light);
            border-radius: 12px;
          }
          
          .gemini-chat-bubble p { margin: 0 0 8px 0; }
          .gemini-chat-bubble p:last-child { margin: 0; }
          .gemini-chat-bubble pre.gemini-code-block,
          .gemini-chat-bubble pre {
            background: #1f2937;
            color: #e5e7eb;
            padding: 10px 12px;
            border-radius: 8px;
            overflow-x: auto;
            margin: 8px 0;
            border: 1px solid #374151;
            box-sizing: border-box;
            max-width: 100%;
          }
          .gemini-chat-bubble pre code {
            background: transparent;
            color: inherit;
            font-family: "Consolas", "Monaco", "Courier New", monospace;
            font-size: 12px;
            line-height: 1.45;
          }
          .gemini-chat-bubble code {
            font-family: "Consolas", "Monaco", "Courier New", monospace;
            background: #f3f4f6;
            color: #111827;
            border-radius: 4px;
            padding: 1px 4px;
            font-size: 12px;
          }
          .gemini-chat-mermaid {
            background: #ffffff;
            border: 1px solid var(--gemini-border-light);
            border-radius: 8px;
            margin: 8px 0;
            padding: 8px;
            overflow-x: auto;
          }
          .gemini-chat-mermaid svg {
            display: block;
            max-width: 100%;
            min-height: 48px;
            margin: 0 auto;
          }
          .gemini-chat-mermaid-error {
            white-space: pre-wrap;
            font-family: "Consolas", "Monaco", "Courier New", monospace;
            color: #b91c1c;
            background: #fef2f2;
            border-color: #fecaca;
          }
          
          /* Save Button */
          .gemini-chat-save-btn {
            position: absolute;
            top: -8px;
            left: -10px;
            width: 22px;
            height: 22px;
            background: white;
            border: 1px solid var(--gemini-border-light);
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            font-size: 12px;
            color: var(--gemini-text-secondary);
            box-shadow: 0 2px 4px rgba(0,0,0,0.08);
            opacity: 0;
            transform: scale(0.8);
            transition: all 0.2s;
            z-index: 5;
          }
          .gemini-chat-bubble:hover .gemini-chat-save-btn {
            opacity: 1;
            transform: scale(1);
          }
          .gemini-chat-save-btn:hover {
            color: #007AFF;
            border-color: #007AFF;
          }

          /* Input Area */
          .gemini-chat-input-area {
            padding: 16px;
            background: var(--gemini-bg-header);
            border-top: 1px solid var(--gemini-border-light);
            display: flex;
            flex-direction: column;
            gap: 8px;
          }
          .gemini-chat-input-row {
            display: flex;
            gap: 8px;
            align-items: flex-end;
            background: white;
            border: 1px solid var(--gemini-border-light);
            border-radius: 20px;
            padding: 6px 8px 6px 12px;
            transition: border-color 0.2s;
            box-shadow: var(--gemini-shadow-sm);
          }
          .gemini-chat-input-row:focus-within {
            border-color: #007AFF;
            box-shadow: 0 0 0 3px rgba(0,122,255,0.1);
          }

          .gemini-chat-textarea {
            flex: 1;
            border: none;
            padding: 4px 0;
            font-family: inherit;
            font-size: 14px;
            resize: none;
            min-height: 24px;
            max-height: 120px;
            outline: none;
            background: transparent;
            color: var(--gemini-text-primary);
          }
          
          /* Buttons */
          .gemini-chat-send-btn {
            background: transparent;
            color: #007AFF;
            border: none;
            width: 32px;
            height: 32px;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            font-size: 18px;
            transition: all 0.2s;
            border-radius: 50%;
          }
          .gemini-chat-send-btn:hover {
            background-color: rgba(0,122,255,0.1);
          }
          .gemini-chat-send-btn:disabled {
            color: #ccc;
            cursor: default;
            background-color: transparent;
          }
          .gemini-chat-send-btn.gemini-chat-stop-mode {
            width: auto;
            min-width: 32px;
            padding: 0 8px;
            border-radius: 8px;
            font-size: 12px;
            font-weight: 600;
            color: #c62828;
            background: rgba(198, 40, 40, 0.08);
          }
          .gemini-chat-send-btn.gemini-chat-stop-mode:hover {
            background: rgba(198, 40, 40, 0.15);
          }

          .gemini-chat-spinner {
            width: 16px;
            height: 16px;
            border: 2px solid rgba(0,122,255,0.3);
            border-top-color: #007AFF;
            border-radius: 50%;
            animation: gemini-chat-spin 0.8s linear infinite;
          }
          @keyframes gemini-chat-spin { to { transform: rotate(360deg); } }

          .gemini-chat-hint {
            font-size: 10px;
            color: var(--gemini-text-secondary);
            text-align: center;
            opacity: 0.7;
          }

          /* Loading Dots */
          .gemini-chat-bubble.loading {
             padding: 12px 18px;
             flex-direction: row;
             gap: 5px;
             align-items: center;
          }
          .gemini-chat-dot {
            width: 6px;
            height: 6px;
            background-color: #b0b0b5;
            border-radius: 50%;
            animation: gemini-chat-bounce 1.4s infinite ease-in-out both;
          }
           .gemini-chat-dot:nth-child(1) { animation-delay: -0.32s; }
           .gemini-chat-dot:nth-child(2) { animation-delay: -0.16s; }
           @keyframes gemini-chat-bounce {
             0%, 80%, 100% { transform: scale(0); }
             40% { transform: scale(1); }
           }
           .rc-loading-dots {
             display: flex;
             gap: 5px;
             align-items: center;
             padding: 4px 0;
           }
           .rc-loading-dot {
             width: 6px;
             height: 6px;
             background-color: #b0b0b5;
             border-radius: 50%;
             animation: gemini-chat-bounce 1.4s infinite ease-in-out both;
           }
           .rc-loading-dot:nth-child(1) { animation-delay: -0.32s; }
           .rc-loading-dot:nth-child(2) { animation-delay: -0.16s; }
           .gemini-chat-meta {
             font-size: 10px;
             color: rgba(255,255,255,0.7); /* Light on blue bubble? No, usually handles both */
             margin-top: 4px;
             text-align: right;
           }
           .gemini-chat-bubble.model .gemini-chat-meta { color: #999; }
           .gemini-chat-bubble.user .gemini-chat-meta { color: rgba(255,255,255,0.8); }

          /* Selection Toolbar */
          .gemini-chat-selection-toolbar {
            position: fixed;
            z-index: 1000;
            background: #333;
            border-radius: 4px;
            padding: 4px;
            display: flex;
            gap: 4px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.2);
            animation: gemini-chat-fade-in 0.2s ease-out;
          }
          .gemini-chat-format-btn {
            background: transparent;
            border: none;
            color: white;
            padding: 4px 8px;
            cursor: pointer;
            border-radius: 2px;
            font-size: 12px;
            font-weight: 500;
          }
          .gemini-chat-format-btn:hover {
            background: rgba(255,255,255,0.2);
          }

          /* Bubble Context Menu */
          .gemini-chat-context-menu {
            position: fixed;
            z-index: 10000;
            background: #ffffff;
            border: 1px solid var(--gemini-border-light);
            border-radius: 10px;
            box-shadow: 0 8px 32px rgba(0, 0, 0, 0.14);
            padding: 4px 0;
            min-width: 200px;
          }
          .gemini-chat-context-menu-item {
            display: block;
            width: 100%;
            text-align: left;
            padding: 8px 14px;
            border: none;
            background: transparent;
            font-size: 12px;
            color: var(--gemini-text-primary);
            cursor: pointer;
            font-family: inherit;
          }
          .gemini-chat-context-menu-item:hover:not(:disabled) {
            background: #f5f5f7;
          }
          .gemini-chat-context-menu-item:disabled {
            opacity: 0.45;
            cursor: not-allowed;
          }
          .gemini-chat-context-menu-item.danger {
            color: #d93025;
          }
          .gemini-chat-context-menu-item.danger:hover:not(:disabled) {
            background: #fff0f0;
          }
          .gemini-chat-context-menu-sep {
            height: 1px;
            background: #ebebeb;
            margin: 4px 0;
          }
          
          /* Context Chips */
          .gemini-chat-context-chips {
            display: flex;
            gap: 6px;
            flex-wrap: wrap;
            padding: 0 16px 8px 16px;
          }
          .gemini-chat-context-chip {
            font-size: 11px;
            background: #e1e1e6;
            color: var(--gemini-text-primary);
            padding: 4px 8px;
            border-radius: 12px;
            display: flex;
            align-items: center;
            gap: 4px;
            max-width: 100%;
          }
          .gemini-chat-context-chip-text {
             overflow: hidden;
             text-overflow: ellipsis;
             white-space: nowrap;
             max-width: 120px;
          }
          .gemini-chat-context-remove {
            cursor: pointer;
            width: 14px;
            height: 14px;
            display: flex;
            align-items: center;
            justify-content: center;
            border-radius: 50%;
            background: rgba(0,0,0,0.1);
            font-size: 9px;
            line-height: 1;
          }
          .gemini-chat-context-remove:hover {
            background: rgba(0,0,0,0.2);
            color: white;
          }

          /* Input Add Button */
          .gemini-chat-add-btn {
            background: transparent;
            color: var(--gemini-text-secondary);
            border: none;
            width: 24px;
            height: 24px;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            font-size: 20px;
            border-radius: 50%;
            margin-bottom: 4px; /* Align with textarea bottom */
          }
          .gemini-chat-add-btn:hover {
             color: #007AFF;
             background-color: rgba(0,122,255,0.05);
          }

          @keyframes gemini-chat-fade-in { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }
        `;
        if (isNewStyle) head.appendChild(style);
      }

      // Inject Katex CSS if missing
      if (!doc.getElementById("katex-css")) {
        const link = createElement("link") as HTMLLinkElement;
        link.id = "katex-css";
        link.setAttribute("rel", "stylesheet");
        link.setAttribute("href", `chrome://${config.addonRef}/content/style/katex.min.css`);
        head.appendChild(link);
      }
    } catch (e) {
      Zotero.debug(`[ResearchCopilot] CSS Inject Error: ${e}`);
    }

    // Skip destructive DOM teardown when Zotero's ItemPaneManager fires spurious re-renders
    // (e.g. note auto-save, PDF highlight changes, sync) on an already-mounted live chat body.
    const mountedKey = `${pkgVersion}|${itemKey}|${currentSettings.provider || ""}|${currentSettings.model || ""}|${currentSettings.customPrompts || ""}`;
    const existingLive = _livePane.get(itemKey);
    if (
      existingLive &&
      existingLive.body === body &&
      body.getAttribute("data-rc-mounted-key") === mountedKey &&
      body.querySelector(".gemini-chat-wrapper")
    ) {
      return;
    }
    body.setAttribute("data-rc-mounted-key", mountedKey);

    body.innerHTML = "";
    body.style.overflow = "hidden";
    body.style.width = "100%";
    body.style.minWidth = "0";
    body.style.maxWidth = "100%";
    body.style.boxSizing = "border-box";
    body.style.contain = "inline-size";

    const wrapper = createElement("div");
    wrapper.setAttribute("class", "gemini-chat-wrapper");

    // --- Header ---
    const header = createElement("div");
    header.setAttribute("class", "gemini-chat-header");

    const titleRow = createElement("div");
    titleRow.setAttribute("class", "gemini-chat-title-row");

    const titleGroup = createElement("div");
    titleGroup.setAttribute("class", "gemini-chat-title-group");

    // Get provider display name
    const providerConfig = getProviderConfig(currentSettings.provider);
    const providerName = providerConfig?.name || "AI Chat";

    const title = createElement("div");
    title.textContent = providerName;
    title.setAttribute("class", "gemini-chat-title");

    titleGroup.appendChild(title);

    // Show model selector dropdown for providers with dropdown support
    if (providerConfig?.usesDropdown) {
      const modelSelect = createElement("select") as HTMLSelectElement;
      modelSelect.setAttribute("class", "gemini-chat-model-select");

      // Get models based on provider
      let models: string[] = [];
      if (currentSettings.provider === "gemini") {
        models = GEMINI_MODELS;
      } else if (currentSettings.provider === "deepseek") {
        models = DEEPSEEK_MODELS;
      } else if (currentSettings.provider === "doubao") {
        models = DOUBAO_MODELS;
      }

      models.forEach(m => {
        const opt = createElement("option") as HTMLOptionElement;
        opt.value = m;
        // Simplify display name for better readability
        if (currentSettings.provider === "gemini") {
          opt.textContent = m.replace("gemini-", "");
        } else {
          opt.textContent = m;
        }
        if (m === currentSettings.model) {
          opt.selected = true;
        }
        modelSelect.appendChild(opt);
      });

      modelSelect.addEventListener("change", () => {
        const val = modelSelect.value;
        Zotero.Prefs.set(config.prefsPrefix + ".model", val, true);
      });

      titleGroup.appendChild(modelSelect);
    } else {
      // For providers without dropdown, show model name as text
      const modelName = createElement("div");
      modelName.setAttribute("class", "gemini-chat-subtitle");
      modelName.textContent = currentSettings.model || "No model specified";
      modelName.style.paddingLeft = "8px";
      titleGroup.appendChild(modelName);
    }

    titleRow.appendChild(titleGroup);
    header.appendChild(titleRow);

    const subtitle = createElement("div");
    subtitle.setAttribute("class", "gemini-chat-subtitle");
    subtitle.textContent = item?.getField?.("title")
      ? item.getField("title")
      : "Select a PDF tab to chat";
    header.appendChild(subtitle);

    // --- Prompts ---
    let prompts: Array<{ name: string, prompt: string }> = [];
    try {
      if (currentSettings.customPrompts) {
        prompts = JSON.parse(currentSettings.customPrompts);
      }
    } catch (e) {
      Zotero.debug(`[ResearchCopilot] Error parsing prompts: ${e}`);
    }

    if (prompts.length > 0 && Array.isArray(prompts)) {
      const promptBar = createElement("div");
      promptBar.setAttribute("class", "gemini-chat-prompts");

      prompts.forEach(p => {
        if (!p.name || !p.prompt) return;
        const chip = createElement("button");
        chip.setAttribute("class", "gemini-chat-prompt-chip");
        chip.textContent = p.name;
        chip.title = p.prompt;
        chip.onclick = () => handleSend(p.prompt);
        promptBar.appendChild(chip);
      });
      header.appendChild(promptBar);
    }

    // --- Load History Button (if empty) ---
    if (messages.length === 0) {
      getHistoryNote(item).then(note => {
        if (note) {
          const loadContainer = createElement("div");
          loadContainer.style.padding = "0 16px";
          loadContainer.style.marginBottom = "8px";

          const loadBtn = createElement("button");
          loadBtn.textContent = "📂 Load Chat History from Note";
          loadBtn.className = "gemini-chat-prompt-chip"; // Reuse chip style
          loadBtn.style.width = "100%";
          loadBtn.style.textAlign = "center";
          loadBtn.style.backgroundColor = "#f0f0f0";

          loadBtn.onclick = () => {
            const noteContent = note.getNote();
            const { messages: loadedMsgs, wasHealed } = parseHistoryFromNoteWithHeal(noteContent);
            if (loadedMsgs.length > 0) {
              addon.setNoteID(itemKey, note.id);
              delete addon.data.compactionCache[itemKey];
              loadedMsgs.forEach(m => addon.pushMessage(itemKey, m));
              if (wasHealed) {
                saveFullSessionToNote(item, addon.getSession(itemKey), note.id).catch(
                  e => Zotero.debug(`[ResearchCopilot] Auto-heal note save failed: ${e}`),
                );
              }
              // Force re-render at bottom for freshly loaded session
              _sidebarScrollStates.set(itemKey, { isPinnedToBottom: true, savedScrollTop: 0 });
              body.removeAttribute("data-rc-mounted-key");
              renderChat(body, item, addon);
            }
          };

          loadContainer.appendChild(loadBtn);
          // Insert after header or prompts?
          // Prompts are inside header. Steps:
          // header -> [Title, Subtitle, Prompts]
          // Let's put this inside header at the bottom?
          header.appendChild(loadContainer);
        }
      }).catch(e => Zotero.debug(`[ResearchCopilot] Error loading history note: ${e}`));
    }

    // --- Messages ---
    const messageList = createElement("div");
    messageList.setAttribute("class", "gemini-chat-messages");
    initMathCopyListener(messageList);

    _livePane.get(itemKey)?.scrollCtrl.destroy();
    const hadScrollState = _sidebarScrollStates.has(itemKey);
    let scrollState = _sidebarScrollStates.get(itemKey);
    if (!scrollState) {
      scrollState = { isPinnedToBottom: true, savedScrollTop: 0 };
      _sidebarScrollStates.set(itemKey, scrollState);
    }
    const scrollCtrl = createSmartScrollController(messageList, scrollState);
    wrapper.addEventListener(
      "wheel",
      (ev: WheelEvent) => {
        if (ev.deltaY < 0) scrollCtrl.unpin();
      },
      { capture: true, passive: true },
    );

    // --- Interaction Logic (Selection & Formatting) ---
    let selectionToolbar: HTMLElement | null = null;

    const removeToolbar = () => {
      if (selectionToolbar) {
        selectionToolbar.remove();
        selectionToolbar = null;
      }
    };

    const applyFormat = (format: 'highlight' | 'red' | 'bold') => {
      const selection = doc.getSelection();
      if (!selection || selection.rangeCount === 0) return;

      const range = selection.getRangeAt(0);
      const span = createElement(format === 'bold' ? 'strong' : 'span');

      if (format === 'highlight') {
        span.style.backgroundColor = '#ffeba6'; // Yellow highlight
        span.style.color = 'black';
        span.style.padding = '0 2px';
        span.style.borderRadius = '2px';
      } else if (format === 'red') {
        span.style.color = '#d93025'; // Red text
      }

      try {
        range.surroundContents(span);
        selection.removeAllRanges();
        removeToolbar();

        // Persist changes
        // Find which message bubble was modified
        let current = span.parentElement;
        while (current && !current.classList.contains("gemini-chat-bubble")) {
          current = current.parentElement;
        }

        if (current) {
          const attrIdx = parseInt(current.getAttribute("data-msg-index") || "-1", 10);
          const bubbles = Array.from(messageList.getElementsByClassName("gemini-chat-bubble"));
          const index = attrIdx >= 0 ? attrIdx : bubbles.indexOf(current);
          if (index !== -1 && messages[index]) {
            // Find content node (the generic div wrapping the markdown)
            let contentNode = span.parentElement;
            while (contentNode && contentNode.parentElement !== current) {
              contentNode = contentNode.parentElement;
            }

            if (contentNode) {
              // Keep `messages[index].text` as clean Markdown so model history & exports never get polluted with KaTeX HTML
              messages[index].formattedHtml = contentNode.innerHTML;

              // Auto-save changes
              const currentNoteID = addon.getNoteID(itemKey);
              saveFullSessionToNote(item, messages, currentNoteID).then(id => {
                if (id) addon.setNoteID(itemKey, id);
              }).catch(e => Zotero.debug(`[ResearchCopilot] Auto-save highlight failed: ${e}`));
            }
          }
        }

      } catch (e) {
        Zotero.debug(`[ResearchCopilot] Apply format error: ${e}`);
      }
    };

    let _selectionTimeout: ReturnType<typeof setTimeout> | undefined;

    messageList.addEventListener("mouseup", (e) => {
      // Clear any pending timeout from a previous mouseup
      if (_selectionTimeout !== undefined) {
        clearTimeout(_selectionTimeout);
      }
      // Small delay to let selection settle
      _selectionTimeout = setTimeout(() => {
        const selection = doc.getSelection();
        if (!selection || selection.isCollapsed) {
          removeToolbar();
          return;
        }

        // Check if selection is inside a bubble
        let node = selection.anchorNode;
        let insideBubble = false;
        while (node) {
          if (node.nodeType === 1 && (node as Element).classList.contains("gemini-chat-bubble")) {
            insideBubble = true;
            break;
          }
          node = node.parentNode;
        }

        if (!insideBubble) {
          removeToolbar();
          return;
        }

        // Show toolbar
        removeToolbar();
        selectionToolbar = createElement("div");
        selectionToolbar.className = "gemini-chat-selection-toolbar";

        const btnHighlight = createElement("button");
        btnHighlight.className = "gemini-chat-format-btn";
        btnHighlight.innerHTML = "🖊️ High";
        btnHighlight.onclick = () => applyFormat('highlight');

        const btnRed = createElement("button");
        btnRed.className = "gemini-chat-format-btn";
        btnRed.innerHTML = "🔴 Red";
        btnRed.onclick = () => applyFormat('red');

        const btnBold = createElement("button");
        btnBold.className = "gemini-chat-format-btn";
        btnBold.innerHTML = "<b>B</b>";
        btnBold.onclick = () => applyFormat('bold');

        selectionToolbar.appendChild(btnHighlight);
        selectionToolbar.appendChild(btnRed);
        selectionToolbar.appendChild(btnBold);

        body.appendChild(selectionToolbar); // Append to body to be fixed/absolute

        const range = selection.getRangeAt(0);
        const rect = range.getBoundingClientRect();

        // Position above selection
        const toolbarHeight = 40;
        selectionToolbar.style.top = (rect.top - toolbarHeight) + "px";
        selectionToolbar.style.left = rect.left + "px";
      }, 10);
    });



    // --- Context Chips Area ---
    const contextChips = createElement("div");
    contextChips.setAttribute("class", "gemini-chat-context-chips");

    // --- Input ---
    const inputArea = createElement("div");
    inputArea.setAttribute("class", "gemini-chat-input-area");

    const inputRow = createElement("div");
    inputRow.setAttribute("class", "gemini-chat-input-row");

    const addBtn = createElement("button");
    addBtn.setAttribute("class", "gemini-chat-add-btn");
    addBtn.textContent = "+";
    addBtn.title = "Add context files";

    // We'll define handleContextPicker later
    addBtn.onclick = () => handleContextPicker();

    const input = createElement("textarea") as HTMLTextAreaElement;
    input.setAttribute("class", "gemini-chat-textarea");
    input.placeholder = "Ask a question...";
    input.rows = 1;

    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = (input.scrollHeight) + "px";
    });

    const sendBtn = createElement("button") as HTMLButtonElement;
    sendBtn.setAttribute("class", "gemini-chat-send-btn");
    sendBtn.textContent = "➤";
    sendBtn.title = "Send";

    const hint = createElement("div");
    hint.setAttribute("class", "gemini-chat-hint");
    hint.textContent = "Enter to send, Shift+Enter for new line";

    inputRow.appendChild(addBtn);
    inputRow.appendChild(input);
    inputRow.appendChild(sendBtn);
    inputArea.appendChild(contextChips); // Chips inside input area, at top
    inputArea.appendChild(inputRow);
    inputArea.appendChild(hint);

    const resizeHandle = createElement("div");
    resizeHandle.setAttribute("class", "gemini-chat-resize-handle");
    resizeHandle.title = "Drag to resize";

    wrapper.appendChild(header);
    wrapper.appendChild(messageList);
    wrapper.appendChild(inputArea);
    wrapper.appendChild(resizeHandle);
    body.appendChild(wrapper);

    // --- Drag-to-resize logic ---
    let dragStartY = 0;
    let dragStartH = 0;
    const onMouseMove = (e: MouseEvent) => {
      const delta = e.clientY - dragStartY;
      const newH = Math.max(200, Math.min(2000, dragStartH + delta));
      wrapper.style.height = newH + "px";
    };
    const onMouseUp = (e: MouseEvent) => {
      doc.removeEventListener("mousemove", onMouseMove);
      doc.removeEventListener("mouseup", onMouseUp);
      const finalH = parseInt(wrapper.style.height, 10) || 500;
      try {
        Zotero.Prefs.set(config.prefsPrefix + ".chatHeight", String(finalH), true);
      } catch (err) {
        Zotero.debug(`[ResearchCopilot] Failed to save chatHeight: ${err}`);
      }
    };
    resizeHandle.addEventListener("mousedown", (e: MouseEvent) => {
      e.preventDefault();
      dragStartY = e.clientY;
      dragStartH = wrapper.getBoundingClientRect().height;
      doc.addEventListener("mousemove", onMouseMove);
      doc.addEventListener("mouseup", onMouseUp);
    });

    const buildSidebarBubble = (m: ChatMessage, index: number): HTMLElement | null => {
      // Don't render the empty model placeholder — the loading dots handle that state
      if (m.role === "model" && !m.text.trim()) return null;

      const bubble = createElement("div");
      bubble.setAttribute("class", `gemini-chat-bubble ${m.role}`);
      bubble.setAttribute("data-msg-index", String(index));

      if (m.role === "user") {
        const saveBtn = createElement("button");
        saveBtn.textContent = "+";
        saveBtn.title = "Save this request to note";
        saveBtn.setAttribute("class", "gemini-chat-save-btn");

        saveBtn.onclick = async (e) => {
          e.stopPropagation();
          const nextMsg = messages[index + 1];
          const answer = nextMsg?.role === "model" ? nextMsg.text : "";
          saveBtn.textContent = "...";
          await saveToNote(item, m.text, answer);
          saveBtn.textContent = "✔";
          setTimeout(() => (saveBtn.textContent = "+"), 2000);
        };
        bubble.appendChild(saveBtn);
      }

      try {
        const content = createElement("div");
        content.className = "rc-bubble-body";
        if (m.formattedHtml) {
          setSafeInnerHTML(content, m.formattedHtml, doc.defaultView);
        } else {
          const mdInstance = getMarkdown();
          const normalized = normalizeMarkdownForExport(normalizeMermaidBlock(m.text));
          setSafeInnerHTML(content, mdInstance.render(normalized), doc.defaultView);
        }
        void renderMermaidInElement(content);
        bubble.appendChild(content);
      } catch (e) {
        bubble.textContent = cleanToolLeakage(unwrapKatexHtml(m.text));
      }

      if ((m.meta && m.meta.duration) || m.usage) {
        const meta = createElement("div");
        meta.setAttribute("class", "gemini-chat-meta");

        let metaText = "";

        // Always show duration if available
        if (m.meta && m.meta.duration) {
          metaText += `${(m.meta.duration / 1000).toFixed(1)}s`;
        }

        // Show token usage when data is valid
        if (m.usage) {
          if (m.usage.promptTokens !== undefined && m.usage.completionTokens !== undefined) {
            if (metaText) metaText += " | ";
            metaText += `${m.usage.promptTokens} / ${m.usage.completionTokens} tks`;
            const tooltip = `Total: ${m.usage.totalTokens}\nPrompt: ${m.usage.promptTokens}\nOutput: ${m.usage.completionTokens}`;
            meta.setAttribute("title", tooltip);
            meta.style.cursor = "help";
          }
        }

        meta.textContent = metaText;
        bubble.appendChild(meta);
      }

      if (m.role === "model" && m.text.trim() && m.text !== EMPTY_CLEANED_MODEL_PLACEHOLDER) {
        const copyFooter = createElement("div");
        copyFooter.className = "gemini-chat-copy-md-footer";
        const copyBtn = createElement("button") as HTMLButtonElement;
        copyBtn.type = "button";
        copyBtn.className = "gemini-chat-copy-md-btn";
        copyBtn.textContent = "Copy Markdown";
        copyBtn.title = "Copy this reply as Markdown (for other editors)";
        copyBtn.onclick = async (e) => {
          e.stopPropagation();
          try {
            await copyMarkdownToClipboard(m.text);
            const orig = copyBtn.textContent;
            copyBtn.textContent = "Copied";
            setTimeout(() => { copyBtn.textContent = orig || "Copy Markdown"; }, 1500);
          } catch (_) {}
        };
        copyFooter.appendChild(copyBtn);
        bubble.appendChild(copyFooter);
      }

      return bubble;
    };

    const renderMessages = (forceScroll = false) => {
      const prevScrollTop = messageList.clientHeight > 0 ? messageList.scrollTop : scrollState.savedScrollTop;
      messageList.innerHTML = "";
      messages.forEach((m, index) => {
        const bubble = buildSidebarBubble(m, index);
        if (bubble) messageList.appendChild(bubble);
      });

      // Show loading dots only while waiting for the first token
      const lastMsg = messages[messages.length - 1];
      const awaitingResponse = addon.isBusy(itemKey) && (!lastMsg || lastMsg.role !== "model" || !lastMsg.text.trim());
      if (awaitingResponse) {
        const loadingBubble = createElement("div");
        loadingBubble.setAttribute("class", "gemini-chat-bubble model loading");
        loadingBubble.innerHTML = `
          <div class="gemini-chat-dot"></div>
          <div class="gemini-chat-dot"></div>
          <div class="gemini-chat-dot"></div>
        `;
        messageList.appendChild(loadingBubble);
      }

      scrollCtrl.syncAfterRender(prevScrollTop, forceScroll);
    };

    /**
     * Incrementally updates ONLY the active streaming model bubble in place, preserving all
     * earlier historical message DOM nodes (text selection, hover state, scroll position).
     */
    const updateStreamingBubble = () => {
      const lastIdx = messages.length - 1;
      if (lastIdx < 0) return;
      const m = messages[lastIdx];
      if (!m || m.role !== "model") {
        renderMessages(false);
        return;
      }
      if (!m.text.trim()) return;

      scrollCtrl.mutatePreservingScroll(() => {
        const loadingEl = messageList.querySelector(".gemini-chat-bubble.model.loading");
        if (loadingEl) loadingEl.remove();

        let bubble = messageList.querySelector(`.gemini-chat-bubble.model[data-msg-index="${lastIdx}"]`) as HTMLElement | null;
        let content: HTMLElement | null = null;
        if (!bubble) {
          bubble = createElement("div");
          bubble.setAttribute("class", "gemini-chat-bubble model");
          bubble.setAttribute("data-msg-index", String(lastIdx));
          content = createElement("div");
          content.className = "rc-bubble-body";
          bubble.appendChild(content);
          messageList.appendChild(bubble);
        } else {
          content = (bubble.querySelector(".rc-bubble-body") as HTMLElement | null) || (bubble.firstElementChild as HTMLElement | null);
          if (!content) {
            content = createElement("div");
            content.className = "rc-bubble-body";
            bubble.appendChild(content);
          }
        }

        try {
          const mdInstance = getMarkdown();
          const normalized = normalizeMarkdownForExport(normalizeMermaidBlock(m.text));
          setSafeInnerHTML(content, mdInstance.render(normalized), doc.defaultView);
        } catch {
          content.textContent = cleanToolLeakage(unwrapKatexHtml(m.text));
        }
      });
    };

    /**
     * Finalizes the streaming turn (adds duration/token meta, Copy Markdown footer, Mermaid diagrams,
     * or trailing abort/error system bubble) without destroying earlier historical bubbles or yanking scroll.
     */
    const finalizeStreamingTurn = (fromIdx: number) => {
      if (fromIdx > 0 && !messageList.querySelector(`[data-msg-index="${fromIdx - 1}"]`)) {
        renderMessages(false);
        return;
      }
      scrollCtrl.mutatePreservingScroll(() => {
        const loadingEl = messageList.querySelector(".gemini-chat-bubble.model.loading");
        if (loadingEl) loadingEl.remove();

        const existingBubbles = Array.from(messageList.querySelectorAll("[data-msg-index]")) as HTMLElement[];
        for (const el of existingBubbles) {
          const idx = parseInt(el.getAttribute("data-msg-index") || "-1", 10);
          if (idx >= fromIdx) el.remove();
        }

        for (let i = Math.max(0, fromIdx); i < messages.length; i++) {
          const built = buildSidebarBubble(messages[i], i);
          if (built) messageList.appendChild(built);
        }
      });
    };

    renderMessages(!hadScrollState);

    let readerStreamAbort: AbortController | null = null;
    let bubbleContextMenuEl: HTMLElement | null = null;
    let bubbleContextMenuCleanup: (() => void) | null = null;

    const closeBubbleContextMenu = () => {
      bubbleContextMenuCleanup?.();
      bubbleContextMenuCleanup = null;
      if (bubbleContextMenuEl) {
        bubbleContextMenuEl.remove();
        bubbleContextMenuEl = null;
      }
    };

    const copyPlainTextInSidebar = (txt: string) => {
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(txt);
          return;
        }
      } catch { /* ignore */ }
      try {
        if (typeof Components !== "undefined") {
          const cb = Components.classes["@mozilla.org/widget/clipboardhelper;1"].getService(Components.interfaces.nsIClipboardHelper);
          cb.copyString(txt);
        }
      } catch { /* ignore */ }
    };

    const extractPlainQuestionText = (raw: string): string => {
      if (!raw) return "";
      if (/^\s*<(?:p|div|blockquote|ul|ol|span)\b/i.test(raw)) {
        const stripped = raw
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
          .replace(/<[^>]+>/g, "");
        return decodeBasicHtmlEntities(stripped).trim();
      }
      return raw;
    };

    const resolveSidebarTurnRange = (targetIdx: number): { startIdx: number; endIdx: number; userQuestion: string } => {
      if (targetIdx < 0 || targetIdx >= messages.length) {
        return { startIdx: -1, endIdx: -1, userQuestion: "" };
      }
      let startIdx = targetIdx;
      while (startIdx > 0 && messages[startIdx].role !== "user") {
        startIdx--;
      }
      if (messages[startIdx].role !== "user") {
        return { startIdx: targetIdx, endIdx: targetIdx, userQuestion: "" };
      }
      let endIdx = startIdx;
      while (endIdx + 1 < messages.length && messages[endIdx + 1].role !== "user") {
        endIdx++;
      }
      return {
        startIdx,
        endIdx,
        userQuestion: extractPlainQuestionText(messages[startIdx].text),
      };
    };

    const deleteSidebarTurnRange = (startIdx: number, endIdx: number) => {
      if (startIdx < 0 || endIdx < startIdx || startIdx >= messages.length) return;
      messages.splice(startIdx, endIdx - startIdx + 1);
      delete addon.data.compactionCache[itemKey];
      renderMessages(false);
      const currentNoteID = addon.getNoteID(itemKey);
      saveFullSessionToNote(item, messages, currentNoteID).then(id => {
        if (id) addon.setNoteID(itemKey, id);
      }).catch(e => Zotero.debug(`[ResearchCopilot] Save after turn delete failed: ${e}`));
    };

    messageList.addEventListener("contextmenu", (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      const bubble = target?.closest?.(".gemini-chat-bubble[data-msg-index]") as HTMLElement | null;
      if (!bubble) return;
      const msgIdx = parseInt(bubble.getAttribute("data-msg-index") || "-1", 10);
      if (msgIdx < 0 || !messages[msgIdx]) return;

      ev.preventDefault();
      ev.stopPropagation();
      closeBubbleContextMenu();
      removeToolbar();

      const { startIdx, endIdx, userQuestion } = resolveSidebarTurnRange(msgIdx);
      if (startIdx < 0) return;

      const isStreamingThisTurn = addon.isBusy(itemKey) && endIdx >= messages.length - 1;
      const selText = doc.getSelection()?.toString() || "";
      const clickedMsg = messages[msgIdx];
      const hasModelMd = clickedMsg.role === "model" && Boolean(clickedMsg.text.trim()) && clickedMsg.text !== EMPTY_CLEANED_MODEL_PLACEHOLDER;

      const menu = createElement("div");
      menu.className = "gemini-chat-context-menu";
      bubbleContextMenuEl = menu;

      let hasCopyItems = false;
      const addAction = (label: string, onClick: () => void, opts?: { danger?: boolean; disabled?: boolean }) => {
        const btn = createElement("button") as HTMLButtonElement;
        btn.type = "button";
        btn.className = `gemini-chat-context-menu-item${opts?.danger ? " danger" : ""}`;
        btn.textContent = label;
        if (opts?.disabled) btn.disabled = true;
        btn.onclick = (e) => {
          e.stopPropagation();
          if (btn.disabled) return;
          closeBubbleContextMenu();
          onClick();
        };
        menu.appendChild(btn);
      };

      if (selText.trim()) {
        hasCopyItems = true;
        addAction("📋 复制选中文本", () => copyPlainTextInSidebar(selText));
      }

      if (hasModelMd) {
        hasCopyItems = true;
        addAction("📄 复制本条 Markdown", () => {
          void copyMarkdownToClipboard(clickedMsg.text).catch(() => {});
        });
      }

      if (hasCopyItems) {
        const sep = createElement("div");
        sep.className = "gemini-chat-context-menu-sep";
        menu.appendChild(sep);
      }

      if (userQuestion.trim()) {
        addAction(
          isStreamingThisTurn ? "✏️ 撤回本轮并编辑重问 (请先 Stop)" : "✏️ 撤回本轮并编辑重问",
          () => {
            deleteSidebarTurnRange(startIdx, endIdx);
            input.value = userQuestion;
            input.style.height = "auto";
            input.style.height = input.scrollHeight + "px";
            input.focus();
            input.selectionStart = input.selectionEnd = input.value.length;
          },
          { disabled: isStreamingThisTurn },
        );
      }

      addAction(
        isStreamingThisTurn ? "🗑️ 删除本轮对话 (请先 Stop)" : "🗑️ 删除本轮对话",
        () => deleteSidebarTurnRange(startIdx, endIdx),
        { danger: true, disabled: isStreamingThisTurn },
      );

      body.appendChild(menu);
      const vw = doc.defaultView?.innerWidth || 400;
      const vh = doc.defaultView?.innerHeight || 600;
      const rect = menu.getBoundingClientRect();
      const menuW = rect.width || 210;
      const menuH = rect.height || 110;
      menu.style.left = `${Math.max(8, Math.min(ev.clientX, vw - menuW - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(ev.clientY, vh - menuH - 8))}px`;

      const onDocClick = (e: MouseEvent) => {
        if (bubbleContextMenuEl && !bubbleContextMenuEl.contains(e.target as Node)) {
          closeBubbleContextMenu();
        }
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") closeBubbleContextMenu();
      };
      const onScroll = () => closeBubbleContextMenu();

      setTimeout(() => doc.addEventListener("click", onDocClick, true), 0);
      doc.addEventListener("keydown", onKey, true);
      messageList.addEventListener("scroll", onScroll, { passive: true });
      bubbleContextMenuCleanup = () => {
        doc.removeEventListener("click", onDocClick, true);
        doc.removeEventListener("keydown", onKey, true);
        messageList.removeEventListener("scroll", onScroll);
      };
    });

    const setBusy = (busy: boolean) => {
      addon.setBusy(itemKey, busy);
      sendBtn.disabled = false;

      if (busy) {
        readerStreamAbort = createAbortController();
        sendBtn.textContent = "Stop";
        sendBtn.classList.add("gemini-chat-stop-mode");
        sendBtn.title = "Stop generation";
      } else {
        readerStreamAbort = null;
        sendBtn.classList.remove("gemini-chat-stop-mode");
        sendBtn.textContent = "➤";
        sendBtn.title = "Send";
      }
    };

    // Initial sync
    setBusy(addon.isBusy(itemKey));

    _livePane.set(itemKey, {
      body,
      renderMessages,
      updateStreamingBubble,
      finalizeStreamingTurn,
      setBusy,
      scrollCtrl,
    });

    const renderChips = () => {
      contextChips.innerHTML = "";
      const items = addon.getContextItems(itemKey);

      items.forEach(ctxItem => {
        const chip = createElement("div");
        chip.className = "gemini-chat-context-chip";

        let title = ctxItem.getField("title");
        if (ctxItem.isAttachment() && ctxItem.parentItem) {
          title = ctxItem.parentItem.getField("title");
        }
        if (!title) title = "Untitled";

        const text = createElement("span");
        text.className = "gemini-chat-context-chip-text";

        // Truncate to 3 words
        const words = title.split(/\s+/);
        if (words.length > 3) {
          text.textContent = words.slice(0, 3).join(" ") + "...";
        } else {
          text.textContent = title;
        }

        chip.title = title; // Full title in tooltip for the whole chip

        const remove = createElement("span");
        remove.className = "gemini-chat-context-remove";
        remove.textContent = "✕";
        remove.onclick = (e) => {
          e.stopPropagation();
          addon.removeContextItem(itemKey, ctxItem.id);
          renderChips();
        };

        chip.appendChild(text);
        chip.appendChild(remove);
        contextChips.appendChild(chip);
      });
    };

    // Initial render of chips
    renderChips();

    const handleContextPicker = async () => {
      Zotero.debug("[ResearchCopilot] handleContextPicker (Native) triggered");
      try {
        const mainWindow = Zotero.getMainWindow();
        if (!mainWindow) return;

        // Native 'Select Items' dialog
        // Usage: openDialog(url, name, options, io)
        // standard Zotero select dialog uses io.dataOut to return items.
        // io.dataIn can be used to set mode.

        const io = {
          dataIn: {}, // Empty dataIn often implies default selection mode? 
          dataOut: null as (string[] | Zotero.Item[] | null),
          singleSelection: false
        };

        // Based on Zotero source code inspection patterns or common knowledge:
        // chrome://zotero/content/selectItemsDialog.xhtml is the list picker.
        // However, for "Related" items, Zotero uses a specialized picker or configuring this one.
        // If we pass 'dataIn' as null, does it default to library? We'll see.

        mainWindow.openDialog(
          "chrome://zotero/content/selectItemsDialog.xhtml",
          "selectItems",
          "chrome,modal,centerscreen,resizable=yes",
          io
        );

        if (io.dataOut) {
          const selection = io.dataOut;
          Zotero.debug(`[ResearchCopilot] Native picker returned: ${Array.isArray(selection) ? selection.length : 'non-array'}`);

          if (Array.isArray(selection)) {
            let addedCount = 0;
            selection.forEach((idOrItem: any) => {
              const zItem = coercePickerSelectionToItem(idOrItem);
              if (!zItem) return;

              let pdfItem: Zotero.Item | null = null;
              if (zItem.isAttachment() && zItem.attachmentContentType === "application/pdf") {
                pdfItem = zItem;
              } else if (zItem.isRegularItem()) {
                const attachmentIDs = zItem.getAttachments();
                for (const id of attachmentIDs) {
                  const att = Zotero.Items.get(id);
                  if (att && !att.isNote() && att.attachmentContentType === "application/pdf") {
                    pdfItem = att;
                    break;
                  }
                }
              }

              if (pdfItem) {
                addon.addContextItem(itemKey, pdfItem);
                addedCount++;
              }
            });

            if (addedCount > 0) renderChips();
            else mainWindow.alert("No PDF attachments found in selection.");
          }
        }
      } catch (e) {
        Zotero.debug(`[ResearchCopilot] Context Picker Error: ${e}`);
        // Fallback to manual selection if native fails completely?
        // confirm("Native picker failed. Use manual selection?") ... 
        // For now just log.
        const mw = Zotero.getMainWindow();
        if (mw) mw.alert("Error opening picker: " + e);
      }
    };

    // Drop Handler for Drag & Drop
    const handleDrop = (evt: DragEvent) => {
      evt.preventDefault();
      evt.stopPropagation();

      const xfer = evt.dataTransfer;
      if (!xfer) return;

      const zoteroItems = xfer.getData("zotero/item");
      if (zoteroItems) {
        try {
          // Fallback to calling the picker if drag detected but parsing is hard
          handleContextPicker();
        } catch (e) { }
      }
    };

    contextChips.ondragover = (e) => {
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
    };
    contextChips.ondrop = handleDrop;

    const handleSend = async (overrideText?: string) => {
      if (addon.isBusy(itemKey)) {
        readerStreamAbort?.abort();
        return;
      }
      const text = (typeof overrideText === "string" ? overrideText : input.value).trim();
      if (!text) return;

      const contextItems = addon.getContextItems(itemKey);
      /** First user message in this session → full text of primary (reader) PDF; later turns use RAG for all. */
      const isFirstUserQuestion = addon.getSession(itemKey).length === 0;

      addon.pushMessage(itemKey, {
        role: "user",
        text,
        at: Date.now(),
      });

      if (!overrideText) {
        input.value = "";
        input.style.height = "auto";
      }
      (_livePane.get(itemKey)?.renderMessages ?? renderMessages)(true);

      const settings = getSettings();
      if (!settings.apiKey) {
        addon.pushMessage(itemKey, {
          role: "system",
          text: `Missing API key. Set it in Preferences → ${config.uiName}.`,
          at: Date.now(),
        });
        (_livePane.get(itemKey)?.renderMessages ?? renderMessages)(true);
        return;
      }

      setBusy(true);
      const startTime = Date.now();

      // Create a placeholder message for the model response
      addon.pushMessage(itemKey, {
        role: "model",
        text: "",
        at: startTime,
        meta: { duration: 0 }
      });
      const modelMsgIndex = addon.getSession(itemKey).length - 1;
      (_livePane.get(itemKey)?.renderMessages ?? renderMessages)(true);

      try {
        const history = addon.getSession(itemKey);

        // --- Multi-file Context Gathering ---
        const currentAttachment = item.isAttachment() ? item : getBestAttachment(item);

        const allContextFiles: Zotero.Item[] = [];
        if (currentAttachment && (currentAttachment.attachmentContentType === 'application/pdf')) {
          allContextFiles.push(currentAttachment);
        }

        contextItems.forEach(ci => {
          // Dedupe
          if (!allContextFiles.find(existing => existing.id === ci.id)) {
            allContextFiles.push(ci);
          }
        });

        const contextParts = await buildReaderSidebarRagContextParts(settings, text, allContextFiles, {
          isFirstUserQuestion,
        });

        Zotero.debug(
          `[ResearchCopilot] Sidebar send: key=${itemKey} chips=${contextItems.length} pdfs=${allContextFiles.length} firstFull=${isFirstUserQuestion} parts=${contextParts.length}`,
        );

        const paperTitles = allContextFiles.map(
          (pdf) =>
            pdf.getField("title") ||
            (pdf.parentItem && pdf.parentItem.getField("title")) ||
            "Untitled",
        );
        const toolBlock = buildSidebarToolContextPrompt(paperTitles);

        const head = history.slice(0, -1).filter((m) => m.role === "system");
        const dialogRaw: DialogMessage[] = buildCleanDialogHistoryForApi(history.slice(0, -1), true);

        const extraPromptTokens =
          estimateTokens(toolBlock) +
          estimateUserPartsArrayTokens(contextParts) +
          estimateTokens(text);

        let compactedDialog = dialogRaw;
        try {
          compactedDialog = await compactDialogMessagesForRequest(dialogRaw, {
            recentTurns: settings.contextRecentTurns,
            maxPromptTokens: settings.contextMaxPromptTokens,
            extraPromptTokens,
            getCache: () => addon.data.compactionCache[itemKey],
            setCache: (summary, sourceHash, olderCount) => {
              addon.data.compactionCache[itemKey] = { summary, sourceHash, olderCount };
            },
            summarizeConversation: async (transcript) => {
              const sumContents = [{ role: "user" as const, parts: [{ text: transcript }] }];
              return callAINonStreamAdapter(settings, sumContents, settings.model);
            },
            logDebug: (m) => Zotero.debug(m),
          });
        } catch (e) {
          Zotero.debug(`[ResearchCopilot] Context compaction failed, falling back to recent turns only: ${e}`);
          // Fallback: keep only recent turns (don't send full uncompressed history)
          const { recent } = sliceRecentDialogMessages(dialogRaw, settings.contextRecentTurns);
          compactedDialog = recent;
        }

        // ── Debug: show compaction status in chat ──
        {
          const rawMsgCount = dialogRaw.length;
          const rawTokens = estimateDialogMessagesTokens(dialogRaw);
          const compactedMsgCount = compactedDialog.length;
          const compactedTokens = estimateDialogMessagesTokens(compactedDialog);
          const histBudget = Math.max(0, settings.contextMaxPromptTokens - extraPromptTokens);
          const didCompact = compactedMsgCount < rawMsgCount;
          const hasSummary = compactedDialog.length > 0 && compactedDialog[0].text.includes(COMPACTION_SUMMARY_MARKER);

          let debugText = `📊 Context compaction debug:\n`;
          debugText += `  maxPromptTokens=${settings.contextMaxPromptTokens}, recentTurns=${settings.contextRecentTurns}\n`;
          debugText += `  extraTokens=${extraPromptTokens} (tools=${estimateTokens(toolBlock)}, context=${estimateUserPartsArrayTokens(contextParts)}, question=${estimateTokens(text)})\n`;
          debugText += `  historyBudget=${histBudget} (= maxPrompt ${settings.contextMaxPromptTokens} − extra ${extraPromptTokens})\n`;
          debugText += `  rawHistory: ${rawMsgCount} msgs, ≈${rawTokens} tokens\n`;
          debugText += `  trigger: rawTokens(${rawTokens}) ${rawTokens > histBudget ? '>' : '≤'} budget(${histBudget}) → ${rawTokens > histBudget ? 'COMPACTION TRIGGERED' : 'no compaction needed'}\n`;
          if (didCompact) {
            debugText += `  result: ${rawMsgCount} msgs → ${compactedMsgCount} msgs (≈${compactedTokens} tokens)\n`;
            debugText += `  hasSummary: ${hasSummary ? 'YES (older turns summarized)' : 'NO (summary failed, recent turns only)'}\n`;
          } else {
            debugText += `  result: no change (all ${rawMsgCount} msgs kept)\n`;
          }

          Zotero.debug(`[ResearchCopilot] ${debugText}`);
        }

        const contents: any[] = [
          ...head.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
          ...compactedDialog.map((msg) => ({ role: msg.role, parts: [{ text: msg.text }] })),
        ];

        // Last user turn: tool descriptions (same prefs as analysis window) + PDF/context parts + question.
        // No 4-phase pipeline — plain multimodal/text request like the reader always did.
        if (contents.length > 0) {
          let lastUserMsg: { role: string; parts: any[] } | null = null;
          for (let i = contents.length - 1; i >= 0; i--) {
            if (contents[i].role === "user") {
              lastUserMsg = contents[i];
              break;
            }
          }
          if (lastUserMsg) {
            if (contextParts.length > 0) {
              lastUserMsg.parts.unshift(...contextParts);
            }
            lastUserMsg.parts.unshift({ text: `${toolBlock}\n\n---\n\n` });
          }
        }

        const sessions = addon.getSession(itemKey);
        const modelMsg = sessions[sessions.length - 1];

        let rawAccumulatedText = "";
        let lastSidebarRender = 0;
        const SIDEBAR_RENDER_MS = 120;

        for await (const chunk of callAIStream(settings, contents, { signal: readerStreamAbort?.signal })) {
          if (typeof chunk === "string") {
            rawAccumulatedText += chunk;
            modelMsg.text = cleanToolLeakage(rawAccumulatedText, false);
          } else if (typeof chunk === "object" && chunk.usage) {
            modelMsg.usage = chunk.usage;
          }
          const now = Date.now();
          if (now - lastSidebarRender >= SIDEBAR_RENDER_MS) {
            lastSidebarRender = now;
            (_livePane.get(itemKey)?.updateStreamingBubble ?? updateStreamingBubble)();
          }
        }
        modelMsg.text = cleanToolLeakage(rawAccumulatedText, true);

        const duration = Date.now() - startTime;
        if (modelMsg.meta) {
          modelMsg.meta.duration = duration;
        }

      } catch (e: any) {
        const sessions = addon.getSession(itemKey);
        if (e?.name === "AbortError") {
          const modelMsg = sessions[sessions.length - 1];
          if (modelMsg?.role === "model" && !String(modelMsg.text || "").trim()) {
            sessions.pop();
          }
          addon.pushMessage(itemKey, {
            role: "system",
            text: "Generation stopped.",
            at: Date.now(),
          });
        } else {
          sessions.pop();

          addon.pushMessage(itemKey, {
            role: "system",
            text: `AI error: ${e?.message || e}`,
            at: Date.now(),
          });
        }
      } finally {
        const live = _livePane.get(itemKey);
        (live?.setBusy ?? setBusy)(false);
        (live?.finalizeStreamingTurn ?? finalizeStreamingTurn)(modelMsgIndex);

        // Auto-save chat history
        try {
          const currentNoteID = addon.getNoteID(itemKey);
          const savedID = await saveFullSessionToNote(item, messages, currentNoteID);
          if (savedID) {
            addon.setNoteID(itemKey, savedID);
          }
        } catch (e) {
          Zotero.debug(`[ResearchCopilot] Auto-save failed: ${e}`);
        }
      }
    };

    sendBtn.onclick = () => handleSend();
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        handleSend();
      }
    });

  } catch (error: any) {
    Zotero.debug(`[ResearchCopilot] Render error: ${error}\n${error?.stack}`);
    body.textContent = `Error rendering chat pane: ${error?.message || error}`;
  }
}

async function saveFullSessionToNote(item: Zotero.Item, messages: ChatMessage[], existingNoteID?: number): Promise<number | null> {
  const parentID = item.isAttachment() ? item.parentID : item.id;
  if (!parentID) return null;

  let note: any;

  // 1. Try to find existing history note by name first if no ID provided or valid
  // This ensures singleton behavior per item
  if (!note) {
    const historyNote = await getHistoryNote(item);
    if (historyNote) {
      note = historyNote;
    }
  }

  // 2. If existingNoteID was explicitly passed and valid, use it (though step 1 mostly covers it)
  if (!note && existingNoteID) {
    try {
      const existing = Zotero.Items.get(existingNoteID);
      if (existing && !existing.deleted && existing.isNote()) {
        note = existing;
      }
    } catch (e) { }
  }

  // 3. Create new if not found
  if (!note) {
    note = new Zotero.Item("note");
    note.parentID = parentID;
  }

  let html = `<h2>Chat History</h2>`;

  messages.forEach(m => {
    const role = m.role === "user" ? "User" : (m.role === "model" ? "Gemini" : "System");

    let content = "";
    try {
      // If we are repopulating from loaded history which is already HTML, this might double encode?
      // m.text from loaded history is HTML.
      // m.text from fresh input is Markdown.
      // We can heuristic check? Or just trust markdown-it to handle it.
      // If m.text starts with <, assume HTML?

      content = renderMdForNote(m.text);
    } catch (e) {
      content = m.text;
    }

    let timestampHtml = "";
    if (m.role === "user" && m.at) {
      const timeStr = new Date(m.at).toLocaleString();
      timestampHtml = `<p class="gemini-chat-timestamp" style="color:#888; font-size:0.8em; margin-bottom:0;">[${timeStr}]</p>`;
    }

    html += `${timestampHtml}<p><strong>${role}:</strong></p>\n${content}\n<hr/>`;
  });

  note.setNote(html);
  await note.saveTx();

  return note.id;
}

async function saveToNote(item: Zotero.Item, question: string, answer: string) {
  const parentID = item.isAttachment() ? item.parentID : item.id;
  if (!parentID) {
    Zotero.debug("[ResearchCopilot] Cannot save note: No parent item found.");
    return;
  }

  const note = new Zotero.Item("note");
  note.parentID = parentID;

  // Format content
  const qHtml = renderMdForNote(question);
  const aHtml = renderMdForNote(answer);

  note.setNote(`<h2>Chat History</h2>
<p><strong>User:</strong></p>
${qHtml}
<hr/>
<p><strong>Gemini:</strong></p>
${aHtml}`);

  await note.saveTx();
  Zotero.debug(`[ResearchCopilot] Note saved to item ${parentID}`);
}

async function getHistoryNote(item: Zotero.Item): Promise<Zotero.Item | null> {
  const parentID = item.isAttachment() ? item.parentID : item.id;
  if (!parentID) return null;

  const parent = Zotero.Items.get(parentID);
  if (!parent) return null;

  const noteIDs = parent.getNotes();
  for (const id of noteIDs) {
    const note = Zotero.Items.get(id);
    if (note && !note.deleted && note.getNote().includes("<h2>Chat History</h2>")) {
      return note;
    }
  }
  return null;
}

function parseHistoryFromNoteWithHeal(html: string): { messages: ChatMessage[]; wasHealed: boolean } {
  const messages: ChatMessage[] = [];
  let wasHealed = false;
  const chunks = html.split("<hr/>");
  chunks.forEach(chunk => {
    let role: "user" | "model" | "system" | null = null;
    let rawText = "";

    let cleanChunk = chunk.replace(/<!--[\s\S]*?-->/g, "");
    cleanChunk = cleanChunk.replace(/<p class="gemini-chat-timestamp".*?<\/p>/g, "");

    if (cleanChunk.includes("<strong>User:</strong>")) {
      role = "user";
      rawText = cleanChunk.replace(/<p><strong>User:<\/strong><\/p>/, "").trim();
    } else if (cleanChunk.includes("<strong>Gemini:</strong>")) {
      role = "model";
      rawText = cleanChunk.replace(/<p><strong>Gemini:<\/strong><\/p>/, "").trim();
    } else if (cleanChunk.includes("<strong>System:</strong>")) {
      role = "system";
      rawText = cleanChunk.replace(/<p><strong>System:<\/strong><\/p>/, "").trim();
    }

    if (role && rawText) {
      let cleaned =
        rawText === EMPTY_CLEANED_MODEL_PLACEHOLDER
          ? EMPTY_CLEANED_MODEL_PLACEHOLDER
          : sanitizeMessageForModelHistory(rawText);
      // Also check if Zotero wrapped an empty DSML reply inside `<p></p>`
      const plainCheck = cleaned.replace(/<[^>]+>/g, "").trim();
      if (role === "model" && !plainCheck) {
        cleaned = EMPTY_CLEANED_MODEL_PLACEHOLDER;
        wasHealed = true;
      } else if (cleaned !== rawText) {
        wasHealed = true;
      }
      messages.push({
        role,
        text: cleaned,
        at: Date.now()
      });
    }
  });

  return { messages, wasHealed };
}

export async function getPdfContextPart(item: Zotero.Item): Promise<{ mimeType: string; data: string } | null> {
  return getPdfBase64(item);
}

/**
 * Extract text content from PDF for non-Gemini providers
 */
// getPdfText removed — using shared import from pdfHelpers.ts

// getBestAttachment removed — using shared getBestPdfAttachment from pdfHelpers.ts
export const getBestAttachment = getBestPdfAttachment;

/** selectItemsDialog can return IDs or wrapped items; `instanceof Zotero.Item` often fails across compartments. */
function coercePickerSelectionToItem(idOrItem: any): Zotero.Item | null {
  try {
    if (idOrItem == null) return null;
    if (typeof idOrItem === "number" && Number.isFinite(idOrItem)) {
      const z = Zotero.Items.get(idOrItem);
      return z && !z.deleted ? z : null;
    }
    if (typeof idOrItem === "string") {
      const n = parseInt(idOrItem.trim(), 10);
      if (!Number.isNaN(n)) {
        const z = Zotero.Items.get(n);
        return z && !z.deleted ? z : null;
      }
      return null;
    }
    if (typeof idOrItem === "object") {
      const rawId = idOrItem.id ?? idOrItem.itemID ?? idOrItem.itemId;
      if (typeof rawId === "number" && Number.isFinite(rawId)) {
        const z = Zotero.Items.get(rawId);
        if (z && !z.deleted) return z;
      }
      if (idOrItem.itemTypeID != null && idOrItem.id != null && !idOrItem.deleted) {
        return idOrItem as Zotero.Item;
      }
    }
  } catch (e) {
    Zotero.debug(`[ResearchCopilot] coercePickerSelectionToItem: ${e}`);
  }
  return null;
}

function getSidebarRagLimits(): { totalCap: number; maxPerPaper: number } {
  const pfx = config.prefsPrefix;
  const q = parseInt((Zotero.Prefs.get(`${pfx}.ragChunksPerQuery`, true) as string) || "30", 10) || 30;
  const per = parseInt((Zotero.Prefs.get(`${pfx}.ragMaxChunksPerPaper`, true) as string) || "3", 10) || 3;
  return {
    totalCap: Math.max(5, Math.min(60, q)),
    maxPerPaper: Math.max(1, Math.min(10, per)),
  };
}

/** Try parent library item id then attachment id (RAG files may use either). */
async function loadOrBuildRagForSidebarPdf(pdfAttachment: Zotero.Item): Promise<RagIndex | null> {
  const tryIds: number[] = [];
  if (pdfAttachment.parentItemID) tryIds.push(pdfAttachment.parentItemID);
  tryIds.push(pdfAttachment.id);
  const seen = new Set<number>();
  for (const id of tryIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      if (await hasRagIndex(id)) {
        const idx = await loadRagIndex(id);
        if (idx?.chunks?.length) return idx;
      }
    } catch (_) { /* ignore */ }
  }
  try {
    return await buildRagIndexForItem(pdfAttachment);
  } catch (e) {
    Zotero.debug(`[ResearchCopilot] buildRagIndexForItem sidebar: ${e}`);
    return null;
  }
}

async function appendFullPdfParts(
  settings: ReturnType<typeof getSettings>,
  parts: any[],
  pdfItem: Zotero.Item,
  header: string,
): Promise<void> {
  if (settings.provider === "gemini") {
    const blob = await getPdfContextPart(pdfItem);
    if (blob) {
      parts.push({ text: header });
      parts.push({ inlineData: blob });
    }
  } else {
    const pdfText = await getPdfText(pdfItem);
    if (pdfText) {
      parts.push({ text: `${header}\n\n${pdfText}` });
    }
  }
}

// getFileData and arrayBufferToBase64 removed — using shared imports from pdfHelpers.ts


// callAINonStream removed — using shared callAI from multiPaperChatCore.ts
/** Adapter: wraps the shared callAI using sidebar settings format. */
async function callAINonStreamAdapter(
  settings: ReturnType<typeof getSettings>,
  contents: any[],
  modelOverride?: string,
): Promise<string> {
  const analysisSettings = getFullAnalysisSettings();
  return callAI(analysisSettings, contents, modelOverride);
}

// rewriteSidebarQueryForSearch removed — using shared rewriteQueryForSearch from multiPaperChatCore.ts
/** Adapter: wraps shared rewriteQueryForSearch using sidebar settings format. */
async function rewriteSidebarQueryForSearch(userQuery: string): Promise<string> {
  try {
    ensureAnalysisGlobals();
    const analysisSettings = getFullAnalysisSettings();
    return await rewriteQueryForSearch(analysisSettings, userQuery);
  } catch (e) {
    Zotero.debug(`[ResearchCopilot] rewriteSidebarQueryForSearch fallback: ${e}`);
    return userQuery;
  }
}

/**
 * RAG (+ full-PDF fallback) for a given set of PDFs only. Used for sidebar context and for "+ papers" on the first turn.
 */
async function buildReaderSidebarRagContextPartsForPdfs(
  settings: ReturnType<typeof getSettings>,
  userQuery: string,
  pdfs: Zotero.Item[],
): Promise<any[]> {
  if (pdfs.length === 0) return [];

  const { totalCap, maxPerPaper } = getSidebarRagLimits();
  const indices: RagIndex[] = [];
  const seenIndexItemIds = new Set<number>();

  for (const pdf of pdfs) {
    const idx = await loadOrBuildRagForSidebarPdf(pdf);
    if (idx?.chunks?.length && !seenIndexItemIds.has(idx.itemId)) {
      seenIndexItemIds.add(idx.itemId);
      indices.push(idx);
    }
  }

  if (indices.length === 0) {
    Zotero.debug("[ResearchCopilot] Sidebar RAG: no indices — full PDF fallback for subset");
    const parts: any[] = [];
    for (const pdf of pdfs) {
      const title =
        pdf.getField("title") ||
        (pdf.parentItem && pdf.parentItem.getField("title")) ||
        "Untitled";
      await appendFullPdfParts(settings, parts, pdf, `[PDF (no RAG index — full text): ${title}]`);
    }
    return parts;
  }

  const q = userQuery.trim();
  if (!q) {
    const parts: any[] = [];
    for (const pdf of pdfs) {
      const title =
        pdf.getField("title") ||
        (pdf.parentItem && pdf.parentItem.getField("title")) ||
        "Untitled";
      await appendFullPdfParts(settings, parts, pdf, `[PDF (empty question — full text): ${title}]`);
    }
    return parts;
  }

  const totalChunks = indices.reduce((s, idx) => s + idx.chunks.length, 0);
  const searchQuery = await rewriteSidebarQueryForSearch(q);
  // When only 1-2 PDFs are attached in the reader sidebar, allow more chunks per paper up to totalCap (capped at 15)
  const effectiveMaxPerPaper = Math.max(maxPerPaper, Math.min(15, Math.floor(totalCap / Math.max(1, indices.length))));
  const results = searchChunksBalanced(searchQuery, indices, effectiveMaxPerPaper, totalCap);

  if (results.length === 0) {
    Zotero.debug(`[ResearchCopilot] Sidebar RAG: 0 hits over ${totalChunks} chunks — full PDF fallback (subset)`);
    const parts: any[] = [
      {
        text:
          `[RAG] No matching passages (indexed ${totalChunks} chunk(s) across ${indices.length} PDF(s)). Sending full text of these PDFs.`,
      },
    ];
    for (const pdf of pdfs) {
      const title =
        pdf.getField("title") ||
        (pdf.parentItem && pdf.parentItem.getField("title")) ||
        "Untitled";
      await appendFullPdfParts(settings, parts, pdf, `[Full text: ${title}]`);
    }
    return parts;
  }

  const grouped: Record<string, { section: string; text: string; score: number }[]> = {};
  for (const r of results) {
    if (!grouped[r.paperTitle]) grouped[r.paperTitle] = [];
    grouped[r.paperTitle].push({ section: r.section, text: r.text, score: r.score });
  }

  const paperCount = Object.keys(grouped).length;
  let contextText = `[RAG Context — ${results.length} passages balanced across ${paperCount} PDF(s), max ${maxPerPaper}/paper]\n`;
  contextText +=
    "Passages from the PDF open in the reader and any PDFs added with +; retrieved like multi-paper analysis (per-paper balanced keyword search on your question).\n\n";

  let passageNum = 0;
  for (const [title, passages] of Object.entries(grouped)) {
    contextText += `=== Paper: ${title} (${passages.length} passage(s)) ===\n\n`;
    for (const p of passages) {
      passageNum++;
      const sectionLabel = p.section ? ` | Section: ${p.section}` : "";
      contextText += `--- Passage ${passageNum}${sectionLabel} ---\n${p.text}\n\n`;
    }
  }

  const queryNote = searchQuery !== q ? `\n[Search query expanded for RAG: ${searchQuery.slice(0, 120)}${searchQuery.length > 120 ? "…" : ""}]\n` : "";
  contextText += queryNote;

  Zotero.debug(
    `[ResearchCopilot] Sidebar RAG: ${results.length} passages, ${paperCount} papers, ${indices.length} indices, ${totalChunks} chunks`,
  );

  return [{ text: contextText }];
}

/**
 * Aligns with multiPaperChatCore.buildContextParts: load RAG for every PDF (current tab + +), rewrite query, balanced BM25.
 * Full PDFs only as fallback when there is no index or no hits.
 * On the **first** user message in a session, the **primary** PDF (reader tab, first in list) is sent in full; all other PDFs still use RAG.
 */
async function buildReaderSidebarRagContextParts(
  settings: ReturnType<typeof getSettings>,
  userQuery: string,
  allPdfAttachments: Zotero.Item[],
  options?: { isFirstUserQuestion?: boolean },
): Promise<any[]> {
  const pdfs = allPdfAttachments.filter((p) => p.attachmentContentType === "application/pdf");
  if (pdfs.length === 0) return [];

  if (options?.isFirstUserQuestion) {
    const primaryPdf = pdfs[0];
    const otherPdfs = pdfs.slice(1);
    const parts: any[] = [];
    const primaryTitle =
      primaryPdf.getField("title") ||
      (primaryPdf.parentItem && primaryPdf.parentItem.getField("title")) ||
      "Untitled";
    await appendFullPdfParts(
      settings,
      parts,
      primaryPdf,
      `[Current PDF — full text (first question in this chat): ${primaryTitle}]`,
    );
    if (otherPdfs.length > 0) {
      const ragForOthers = await buildReaderSidebarRagContextPartsForPdfs(settings, userQuery, otherPdfs);
      parts.push(...ragForOthers);
    }
    Zotero.debug(
      `[ResearchCopilot] Sidebar context: first turn — full primary PDF + RAG for ${otherPdfs.length} other PDF(s)`,
    );
    return parts;
  }

  return buildReaderSidebarRagContextPartsForPdfs(settings, userQuery, pdfs);
}

// mergeReaderStreamSignals removed — using shared mergeUserAndTimeout from multiPaperChatCore.ts

export async function* callAIStream(
  settings: ReturnType<typeof getSettings>,
  contents: any[],
  opts?: { signal?: AbortSignal },
): AsyncGenerator<string | { usage: any }, void, unknown> {
  const provider = getProvider(settings.provider);

  // Build endpoint using provider
  const endpoint = provider.buildEndpoint({
    apiBase: settings.apiBase,
    model: settings.model,
    apiKey: settings.apiKey,
  }, true);

  // Format request using provider
  const payload = provider.formatRequest(contents, settings.model);

  const userSignal = opts?.signal;
  // Covers fetch + full body read. Do NOT dispose after fetch alone — that cleared the timer and
  // left reader.read() with no deadline, so stalled streams hung forever with no error.
  const { signal, dispose } = mergeUserAndTimeout(userSignal, 1800000); // 30 min — preview models can be slow

  // Prepare headers
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  // OpenAI-compatible providers use Authorization header
  if (settings.provider !== "gemini") {
    headers["Authorization"] = `Bearer ${settings.apiKey}`;
  }

  let res: Response;
  try {
    res = await fetchWithAbort(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${res.status} ${res.statusText}: ${text}`);
    }

    if (!res.body) throw new Error("No response body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    try {
      while (true) {
        if (signal.aborted) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw makeAbortError();
        }
        if (userSignal?.aborted) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw makeAbortError();
        }
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        buffer += chunk;

        // Gemini returns a JSON array: [ { ... }, { ... } ]
        // But acts as a stream. We simply regex for "text" fields to be safe and simple.
        // A more robust way is to finding matching brackets, but regex is surprisingly effective for this specific API shape 
        // if we are just extracting the text parts.
        // However, to be cleaner, let's try to parse complete JSON objects from the buffer.
        // The stream format is essentially:
        // [
        // { ... },
        // { ... }
        // ]

        // We'll treat the buffer as text and extract content using regex to avoid complex JSON stream parsing logic
        // Regex to find: "text": "..." 
        // Note: This is a simplification. For production usage, a real JSON stream parser is better.
        // But given we want "minimal new problems", regex on the JSON string is often safer than writing a fragile parser.

        // Actually, let's try a split approach. The API usually sends one JSON object per 'data' chunk or comma separated.
        // Let's match valid JSON objects.

        let scannerIdx = 0;
        while (scannerIdx < buffer.length) {
          const start = buffer.indexOf('{', scannerIdx);
          if (start === -1) break;

          // Minimal bracket balancing
          let depth = 0;
          let end = -1;
          let inString = false;
          let escape = false;

          for (let i = start; i < buffer.length; i++) {
            const char = buffer[i];
            if (escape) {
              escape = false;
              continue;
            }
            if (char === '\\') {
              escape = true;
              continue;
            }
            if (char === '"') {
              inString = !inString;
              continue;
            }
            if (!inString) {
              if (char === '{') depth++;
              if (char === '}') {
                depth--;
                if (depth === 0) {
                  end = i;
                  break;
                }
              }
            }
          }

          if (end !== -1) {
            const jsonStr = buffer.substring(start, end + 1);
            try {
              const parsed = JSON.parse(jsonStr);
              const parsedChunk = provider.parseStreamChunk(parsed);
              if (parsedChunk) {
                if (parsedChunk.type === "text" && parsedChunk.text) {
                  yield parsedChunk.text;
                } else if (parsedChunk.type === "usage" && parsedChunk.usage) {
                  yield { usage: parsedChunk.usage };
                }
              }
            } catch (e) {
              // ignore parse error
            }

            // Move buffer forward
            buffer = buffer.substring(end + 1);
            scannerIdx = 0; // Reset scanner since buffer shifted
          } else {
            // Not enough data for a full object, wait for next chunk
            scannerIdx = start + 1; // avoid infinite loop if malformed
            break;
          }
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
  } finally {
    dispose();
  }
}
