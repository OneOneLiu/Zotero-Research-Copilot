import type MarkdownIt from "markdown-it";
// @ts-ignore
import tm from "markdown-it-texmath";

export interface EmbeddedToolCall {
  name: string;
  args: Record<string, any>;
  id: string;
}

const PIPE_CHARS = "|｜│┃¦";
const PIPE_CLASS = `[${PIPE_CHARS}]`;
const NUMERIC_TOOL_PARAMS = new Set(["paper_index", "item_id", "collection_id", "limit", "days"]);

export function decodeBasicHtmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&#x0*27;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&");
}

function escapeBasicHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Clean HTML tags (`<br />`, `<p>...</p>`, `<em>...</em>`) that legacy note exports (`breaks: true`)
 * previously injected inside `$...$` or `$$...$$` formulas, without touching math inequalities like `a < b > c`.
 */
function cleanHtmlArtifactsInsideTex(tex: string, isDisplay: boolean): string {
  if (!tex || !tex.includes("<")) return tex;
  return tex
    .replace(/<br\s*\/?>/gi, isDisplay ? "\n" : " ")
    .replace(/<\/(?:p|div)\s*>\s*<(?:p|div)(?:\s[^>]*)?>/gi, "\n")
    .replace(/^\s*<(?:p|div)(?:\s[^>]*)?>|<\/(?:p|div)\s*>\s*$/gi, "")
    .replace(/<\/(?:p|div)\s*>/gi, "\n")
    .replace(/<em>([\s\S]*?)<\/em>/gi, "_$1_")
    .replace(/<strong>([\s\S]*?)<\/strong>/gi, "*$1*")
    .trim();
}

function coerceToolParamValue(key: string, rawVal: string, stringAttr?: string): any {
  const trimmed = rawVal.trim();
  if (stringAttr === "false") {
    try {
      return JSON.parse(trimmed);
    } catch {
      /* fall through */
    }
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  if (stringAttr !== "true" && NUMERIC_TOOL_PARAMS.has(key) && /^-?\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (stringAttr === "true") {
    return decodeBasicHtmlEntities(rawVal);
  }
  return decodeBasicHtmlEntities(trimmed);
}

export function normalizeToolArgs(args: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...args };
  for (const [k, v] of Object.entries(out)) {
    if (typeof v === "string" && NUMERIC_TOOL_PARAMS.has(k) && /^-?\d+$/.test(v.trim())) {
      out[k] = Number(v.trim());
    }
  }
  return out;
}

/**
 * Parse tool calls leaked as text markup (e.g. DeepSeek `<｜｜DSML｜｜tool_calls>`, `<｜DSML｜function_calls>`,
 * `<｜tool▁call▁begin｜>`, or Qwen/Hermes `<tool_call>{...}</tool_call>`) when an API/model streams them in `content`
 * instead of structured `tool_calls`.
 */
export function extractEmbeddedToolCalls(text: string, validToolNames?: Set<string>): EmbeddedToolCall[] {
  if (!text) return [];
  const calls: EmbeddedToolCall[] = [];
  const isAllowed = (name: string) =>
    !validToolNames || validToolNames.has(name) || name.startsWith("pref_");

  // 1. DSML / XML <...invoke name="...">...</...invoke>
  const invokeRe = new RegExp(
    `<\\s*(?:${PIPE_CLASS}+\\s*DSML\\s*${PIPE_CLASS}+\\s*|DSML\\s*${PIPE_CLASS}*\\s*)?invoke\\s+[^>]*?name=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\s*\\/\\s*(?:${PIPE_CLASS}+\\s*DSML\\s*${PIPE_CLASS}+\\s*|DSML\\s*${PIPE_CLASS}*\\s*)?invoke\\s*>`,
    "gi",
  );
  const paramRe = new RegExp(
    `<\\s*(?:${PIPE_CLASS}+\\s*DSML\\s*${PIPE_CLASS}+\\s*|DSML\\s*${PIPE_CLASS}*\\s*)?parameter\\s+([^>]*)>([\\s\\S]*?)<\\s*\\/\\s*(?:${PIPE_CLASS}+\\s*DSML\\s*${PIPE_CLASS}+\\s*|DSML\\s*${PIPE_CLASS}*\\s*)?parameter\\s*>`,
    "gi",
  );

  let m: RegExpExecArray | null;
  while ((m = invokeRe.exec(text)) !== null) {
    const name = m[1].trim();
    if (!name || !isAllowed(name)) continue;
    const body = m[2] || "";
    const args: Record<string, any> = {};
    paramRe.lastIndex = 0;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(body)) !== null) {
      const attrs = pm[1] || "";
      const val = pm[2] ?? "";
      const nameMatch = attrs.match(/\bname=["']([^"']+)["']/i);
      if (!nameMatch) continue;
      const pName = nameMatch[1].trim();
      const strMatch = attrs.match(/\bstring=["'](true|false)["']/i);
      args[pName] = coerceToolParamValue(pName, val, strMatch ? strMatch[1].toLowerCase() : undefined);
    }
    calls.push({ name, args: normalizeToolArgs(args), id: `dsml_${Date.now()}_${calls.length}` });
  }
  if (calls.length > 0) return calls;

  // 2. DeepSeek raw special token style: <｜tool▁call▁begin｜>function<｜tool▁sep｜>name\n```json\n{...}\n```<｜tool▁call▁end｜>
  const dsTokenRe = new RegExp(
    `<\\s*${PIPE_CLASS}+\\s*tool[▁_ ]call[▁_ ]begin\\s*${PIPE_CLASS}+\\s*>\\s*(?:function\\s*<\\s*${PIPE_CLASS}+\\s*tool[▁_ ]sep\\s*${PIPE_CLASS}+\\s*>\\s*)?([a-zA-Z0-9_.-]+)\\s*(?:\`\`\`(?:json)?\\s*)?(\\{[\\s\\S]*?\\})(?:\\s*\`\`\`)?\\s*<\\s*${PIPE_CLASS}+\\s*tool[▁_ ]call[▁_ ]end\\s*${PIPE_CLASS}+\\s*>`,
    "gi",
  );
  while ((m = dsTokenRe.exec(text)) !== null) {
    const name = m[1].trim();
    if (!name || !isAllowed(name)) continue;
    let args: Record<string, any> = {};
    try {
      args = JSON.parse(m[2]);
    } catch {
      args = {};
    }
    calls.push({ name, args: normalizeToolArgs(args), id: `dstk_${Date.now()}_${calls.length}` });
  }
  if (calls.length > 0) return calls;

  // 3. Qwen / Hermes <tool_call>{"name": "...", "arguments": {...}}</tool_call>
  const jsonToolRe = /<\s*(?:tool_call|function_call)\s*>\s*(\{[\s\S]*?\})\s*<\s*\/\s*(?:tool_call|function_call)\s*>/gi;
  while ((m = jsonToolRe.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(m[1]);
      const name = String(parsed?.name || "").trim();
      if (!name || !isAllowed(name)) continue;
      const rawArgs = parsed?.arguments ?? parsed?.parameters ?? parsed?.args ?? {};
      const args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : (rawArgs || {});
      calls.push({ name, args: normalizeToolArgs(args), id: `xmltc_${Date.now()}_${calls.length}` });
    } catch {
      /* ignore */
    }
  }

  return calls;
}

/**
 * Strip leaked tool-call markup (DSML with ASCII/fullwidth single or double pipes, raw special tokens,
 * `<tool_call>` blocks, and trailing partial tags during streaming).
 */
export function cleanToolLeakage(text: string, trimResult = true): string {
  if (!text) return text;
  const out = text
    // Fenced XML/JSON tool calls
    .replace(new RegExp(`\`\`\`(?:xml|json)?\\s*<\\s*${PIPE_CLASS}*\\s*(?:DSML|function_calls?|tool_calls?|invoke)\\b[\\s\\S]*?\`\`\``, "gi"), "")
    // Complete DSML wrapper blocks (<｜｜DSML｜｜tool_calls>...</｜｜DSML｜｜tool_calls>, <｜DSML｜function_calls>, etc.)
    .replace(new RegExp(`<\\s*${PIPE_CLASS}*\\s*DSML\\s*${PIPE_CLASS}*\\s*(?:tool_calls?|function_calls?)\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*${PIPE_CLASS}*\\s*DSML\\s*${PIPE_CLASS}*\\s*(?:tool_calls?|function_calls?)\\s*>`, "gi"), "")
    // Standalone DSML invoke blocks
    .replace(new RegExp(`<\\s*${PIPE_CLASS}*\\s*DSML\\s*${PIPE_CLASS}*\\s*invoke\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*${PIPE_CLASS}*\\s*DSML\\s*${PIPE_CLASS}*\\s*invoke\\s*>`, "gi"), "")
    // DeepSeek special token blocks (<｜tool▁calls▁begin｜>...<｜tool▁calls▁end｜>)
    .replace(new RegExp(`<\\s*${PIPE_CLASS}+\\s*tool[▁_ ]calls?[▁_ ]begin\\s*${PIPE_CLASS}+\\s*>[\\s\\S]*?<\\s*${PIPE_CLASS}+\\s*tool[▁_ ]calls?[▁_ ]end\\s*${PIPE_CLASS}+\\s*>`, "gi"), "")
    // Standard XML <tool_calls> / <function_calls> / <tool_call> / <function_call>
    .replace(/<\s*(?:tool_calls?|function_calls?)\b[^>]*>[\s\S]*?<\s*\/\s*(?:tool_calls?|function_calls?)\s*>/gi, "")
    // Unclosed / in-progress streaming DSML or tool_call tails
    .replace(new RegExp(`<\\s*${PIPE_CLASS}+\\s*DSML\\b[\\s\\S]*$`, "i"), "")
    .replace(new RegExp(`<\\s*DSML\\s*${PIPE_CLASS}+[\\s\\S]*$`, "i"), "")
    .replace(new RegExp(`<\\s*${PIPE_CLASS}+\\s*tool[▁_ ]calls?[▁_ ]begin[\\s\\S]*$`, "i"), "")
    .replace(/<\s*(?:tool_calls?|function_calls?)\b[^>]*>[\s\S]*$/i, "")
    // Partial tag prefix right at end of streaming chunk (e.g. `<｜｜DS`)
    .replace(new RegExp(`<\\s*${PIPE_CLASS}{1,4}\\s*(?:D(?:S(?:M(?:L)?)?)?|t(?:o(?:o(?:l)?)?)?)?$`, "i"), "")
    .replace(/\n{3,}/g, "\n\n");

  return trimResult ? out.trim() : out;
}

/**
 * Recover clean `$...$` / `$$...$$` LaTeX from leaked or persisted KaTeX HTML
 * (`<span class="katex">...<annotation encoding="application/x-tex">...</annotation>...</span>`)
 * as well as Zotero Note math wrappers (`<span class="math">...</span>`, `<pre class="math">...</pre>`).
 */
export function unwrapKatexHtml(src: string): string {
  if (!src || !/katex|msupsub|vlist-t|application\/x-tex|class=["'][^"']*\bmath\b/i.test(src)) return src;

  // Protect fenced code blocks first so literal HTML examples in code blocks stay intact
  const codeBlocks: string[] = [];
  let s = src.replace(/(`{3,})[^\r\n`]*\r?\n[\s\S]*?\1/g, (m) => {
    const idx = codeBlocks.length;
    codeBlocks.push(m);
    return `\uE000KCODE${idx}\uE001`;
  });

  // Pass 0: Zotero Note native math tags (<pre class="math">$$...$$</pre>, <span class="math">$...$</span>, or bare <math> with TeX annotation)
  s = s.replace(/<pre\s+[^>]*class=["'][^"']*\bmath\b[^"']*["'][^>]*>([\s\S]*?)<\/pre>/gi, (_full, inner: string) => {
    const clean = decodeBasicHtmlEntities(inner).trim().replace(/^\$\$|\$\$$/g, "").trim();
    return clean ? `\n$$\n${clean}\n$$\n` : "";
  });
  s = s.replace(/<span\s+[^>]*class=["'][^"']*\bmath\b(?![-a-z0-9])[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi, (_full, inner: string) => {
    const clean = decodeBasicHtmlEntities(inner).trim().replace(/^\$|\$$/g, "").trim();
    return clean ? `$${clean}$` : "";
  });

  // Pass 1: <section...><eqn>...</eqn></section> and <eq>...</eq>
  s = s.replace(/<section\b[^>]*>\s*<eqn>([\s\S]*?)<\/eqn>[\s\S]*?<\/section>/gi, (full, inner) => {
    const ann = inner.match(/<annotation\s+encoding=["']application\/x-tex["']\s*>([\s\S]*?)<\/annotation>/i);
    if (!ann) return full;
    return `\n$$\n${decodeBasicHtmlEntities(ann[1]).trim()}\n$$\n`;
  });
  s = s.replace(/<eq>([\s\S]*?)<\/eq>/gi, (full, inner) => {
    const ann = inner.match(/<annotation\s+encoding=["']application\/x-tex["']\s*>([\s\S]*?)<\/annotation>/i);
    if (!ann) return full;
    return `$${decodeBasicHtmlEntities(ann[1]).trim()}$`;
  });

  // Pass 2: Balanced <span> scanner for <span class="katex-display..."> and <span class="katex...">
  const katexStartRe = /<span\s+[^>]*class=["'][^"']*\bkatex(-display)?\b(?![-a-z0-9])[^"']*["'][^>]*>/gi;
  let out = "";
  let cursor = 0;
  let km: RegExpExecArray | null;
  katexStartRe.lastIndex = 0;
  while ((km = katexStartRe.exec(s)) !== null) {
    if (km.index < cursor) continue;
    out += s.slice(cursor, km.index);
    const isDisplay = Boolean(km[1]);
    const spanTagRe = /<\/?span\b[^>]*>/gi;
    spanTagRe.lastIndex = km.index;
    let depth = 0;
    let endIdx = s.length;
    let tmMatch: RegExpExecArray | null;
    while ((tmMatch = spanTagRe.exec(s)) !== null) {
      if (tmMatch[0].startsWith("</")) {
        depth--;
        if (depth === 0) {
          endIdx = spanTagRe.lastIndex;
          break;
        }
      } else if (!tmMatch[0].endsWith("/>")) {
        depth++;
      }
    }
    const block = s.slice(km.index, endIdx);
    const ann = block.match(/<annotation\s+encoding=["']application\/x-tex["']\s*>([\s\S]*?)<\/annotation>/i);
    if (ann) {
      const tex = decodeBasicHtmlEntities(ann[1]).trim();
      out += isDisplay ? `\n$$\n${tex}\n$$\n` : `$${tex}$`;
    } else if (endIdx < s.length) {
      out += block;
    }
    cursor = endIdx;
    katexStartRe.lastIndex = cursor;
  }
  out += s.slice(cursor);
  s = out;

  // Pass 2b: Bare <math ...>...</math> blocks (not wrapped in span.katex) that carry a LaTeX <annotation>
  s = s.replace(/<math\b([^>]*)>([\s\S]*?)<\/math>/gi, (full, attrs: string, inner: string) => {
    const ann = inner.match(/<annotation\s+encoding=["']application\/x-tex["']\s*>([\s\S]*?)<\/annotation>/i);
    if (!ann) return full;
    const tex = decodeBasicHtmlEntities(ann[1]).trim();
    const isBlock = /\bdisplay\s*=\s*["']block["']/i.test(attrs);
    return isBlock ? `\n$$\n${tex}\n$$\n` : `$${tex}$`;
  });

  // Pass 3: Clean orphaned KaTeX internal layout spans (e.g. broken leading `<span class="msupsub">...</span>` or trailing `<span class="mord...`)
  if (/\b(?:msupsub|vlist-t|vlist-r|vlist-s|pstrut|katex-mathml|katex-html|mtight|reset-size\d)\b/.test(s)) {
    s = s.replace(/<span\s+[^>]*class=["'][^"']*\bkatex-mathml\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi, (_f, inner) => {
      const ann = inner.match(/<annotation\s+encoding=["']application\/x-tex["']\s*>([\s\S]*?)<\/annotation>/i);
      return ann ? `$${decodeBasicHtmlEntities(ann[1]).trim()}$` : "";
    });
    s = s.replace(/<span\s+[^>]*class=["'][^"']*\b(?:katex|msupsub|vlist|pstrut|strut|sizing|mord|mbin|mrel|mopen|mclose|mpunct|minner|mop|base)\b[^>\r\n]*$/gi, "");
    let prev = "";
    for (let i = 0; i < 16 && prev !== s; i++) {
      prev = s;
      s = s.replace(/<span\s+[^>]*class=["'][^"']*\b(?:katex(?:-[a-z0-9-]+)?|msupsub|vlist(?:-[a-z0-9-]+)?|pstrut|strut|sizing|reset-size\d+|size\d+|mtight|mord|mbin|mrel|mopen|mclose|mpunct|minner|mop|base|delimsizing|nulldelimiter|msubsup)\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi, "$1");
      s = s.replace(/<span\s+style=["'](?:top|height):[^"']*["']\s*>([\s\S]*?)<\/span>/gi, "$1");
      s = s.replace(/<span>\s*<\/span>/gi, "");
    }
    s = s.replace(/<\/?span(?:\s+[^>]*class=["'][^"']*\b(?:katex|msupsub|vlist|pstrut|strut|sizing|mord|mtight|base)\b[^"']*["'][^>]*)?>/gi, "");
    s = s.replace(/(?:<\/span>){2,}/gi, "");
    s = s.replace(/\u200B/g, "");
  }

  s = s.replace(/\uE000KCODE(\d+)\uE001/g, (_m, i) => codeBlocks[Number(i)]);
  return s;
}

/**
 * Sanitize chat history messages before sending back to AI APIs so leaked tool calls
 * or persisted HTML/KaTeX from notes never contaminate model context.
 */
export function sanitizeMessageForModelHistory(text: string): string {
  if (!text) return "";
  let s = cleanToolLeakage(text);
  s = unwrapKatexHtml(s);
  if (s.includes("$$") && s.includes("<")) {
    s = s.replace(/(?<!\\)\$\$([\s\S]*?)(?<!\\)\$\$/g, (full, inner: string) => {
      if (!inner.includes("<")) return full;
      const cleaned = cleanHtmlArtifactsInsideTex(inner, true);
      if (cleaned === inner.trim()) return full;
      return cleaned.includes("\n") ? `\n$$\n${cleaned}\n$$\n` : `$$${cleaned}$$`;
    });
    s = s.replace(/<br\s*\/?>[ \t]*(?=\r?\n?\$\$)/gi, "\n").replace(/(?<=\$\$)[ \t]*<br\s*\/?>/gi, "\n");
  }
  return s;
}

export const EMPTY_CLEANED_MODEL_PLACEHOLDER =
  "*(本轮回复仅包含未执行的工具调用或无效源码，已自动清理。可右键此气泡选择「撤回本轮并编辑重问」或「删除本轮对话」。)*";

/**
 * Build a clean, strictly alternating `user` / `model` history array for AI APIs:
 * - Sanitizes DSML / KaTeX HTML from each message
 * - Drops incomplete/aborted `(user)` turns or `(user, empty-model)` pairs (e.g. turns that only leaked DSML)
 *   so providers like Gemini and DeepSeek Reasoner never fail with 400 alternation/empty-content errors.
 * - When `keepTrailingUser` is true (reader sidebar where the current user turn is already at the end of `history`),
 *   preserves the final `user` message.
 */
export function buildCleanDialogHistoryForApi(
  messages: ReadonlyArray<{ role: string; text: string }>,
  keepTrailingUser = false,
): Array<{ role: "user" | "model"; text: string }> {
  const filtered = messages
    .filter((m) => m.role === "user" || m.role === "model")
    .map((m) => ({
      role: m.role as "user" | "model",
      text: m.text === EMPTY_CLEANED_MODEL_PLACEHOLDER ? "" : sanitizeMessageForModelHistory(m.text),
    }));

  let trailingUser: { role: "user"; text: string } | null = null;
  let body = filtered;
  if (keepTrailingUser && body.length > 0 && body[body.length - 1].role === "user") {
    const last = body[body.length - 1];
    body = body.slice(0, -1);
    if (last.text.trim()) {
      trailingUser = { role: "user", text: last.text };
    }
  }

  const pairs: Array<{ role: "user" | "model"; text: string }> = [];
  let i = 0;
  while (i < body.length) {
    const cur = body[i];
    if (cur.role !== "user") {
      i++;
      continue;
    }
    // Look ahead for the matching model response before the next user message
    let j = i + 1;
    let modelTexts: string[] = [];
    while (j < body.length && body[j].role === "model") {
      if (body[j].text.trim()) modelTexts.push(body[j].text.trim());
      j++;
    }
    if (cur.text.trim() && modelTexts.length > 0) {
      pairs.push({ role: "user", text: cur.text });
      pairs.push({ role: "model", text: modelTexts.join("\n\n") });
    }
    i = j;
  }

  if (trailingUser) {
    pairs.push(trailingUser);
  }
  return pairs;
}

/**
 * Some model outputs use $$...$$ for flowcharts / Chinese explanations (not LaTeX). texmath then
 * treats them as display math and KaTeX breaks. Turn those into a plain text code fence instead.
 */
function sanitizeMisusedDoubleDollarBlocks(src: string): string {
  return src.replace(/\$\$([\s\S]*?)\$\$/g, (full, inner: string) => {
    const t = inner.trim();
    if (!t) return full;
    if (/\\[a-zA-Z]+/.test(t)) return full;

    const lines = t.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const lineCount = lines.length;
    const hasArrow = /[↓↑→←⇒⇔┌─┐└┘│╱╲]/.test(t);
    const cjkCount = (t.match(/[\u4e00-\u9fff]/g) || []).length;
    const longCjk = cjkCount >= 8 && cjkCount / Math.max(t.length, 1) > 0.12;

    const looksLikeFlowchart =
      (lineCount >= 2 && (hasArrow || longCjk)) || (hasArrow && cjkCount >= 4);

    if (!looksLikeFlowchart) return full;

    const body = inner.replace(/^\s*\n+|\n+\s*$/g, "");
    return "\n```text\n" + body + "\n```\n";
  });
}

function normalizeCodeFences(src: string): string {
  src = src.replace(/^([ \t]{0,3}`{3,})(?=[^\s\n`a-zA-Z0-9\-_])/gm, "$1\n");
  src = src.replace(/([^\n\s`])(`{3,})[ \t]*$/gm, "$1\n$2");
  return src;
}

function normalizeMarkdownBoldMarkers(src: string): string {
  let s = src;
  s = s.replace(/\*\*\s+(?=[\u201C\u2018\u201A\u300C"'「『])/g, "**");
  let prev = "";
  for (let i = 0; i < 24 && prev !== s; i++) {
    prev = s;
    s = s.replace(/\*\*([^*\r\n]+?)[ \t]+\*\*/g, "**$1**");
  }
  return s;
}

function normalizeAtxHeadingSpace(src: string): string {
  return src.replace(/^(\s{0,3})(#{1,6})([^\s#\r\n])/gm, "$1$2 $3");
}

function normalizeMarkdownBulletMarkers(src: string): string {
  return src
    .replace(/^(\s{0,3}(?:> ?)+)([\u2212\uFF0D\u2010])(?=\S)/gm, "$1- ")
    .replace(/^(\s{0,3}(?:> ?)+)(-)(?=[^\s\r\n-])/gm, "$1$2 ")
    .replace(/^(\s{0,3})[\u2212\uFF0D\u2010](?=\S)/gm, "$1- ")
    .replace(/^(\s{0,3})(-)(?=[^\s\r\n-])/gm, "$1$2 ");
}

/**
 * Normalize Markdown & LaTeX math delimiters safely while protecting code fences and math blocks
 * from interfering with CommonMark emphasis, headings, lists, Setext `=`, or blank lines.
 */
export function normalizeMathDelimiters(rawSrc: string): string {
  if (!rawSrc) return rawSrc;
  let src = cleanToolLeakage(rawSrc, false);
  src = unwrapKatexHtml(src);
  src = src.replace(/\uFF40/g, "`");
  src = normalizeCodeFences(src);

  // Convert explicit ```latex / math / tex fences to display math BEFORE protecting code fences
  src = src.replace(/```(latex|math|tex)[ \t]*\r?\n([\s\S]*?)```/gi, (_m, _lang, body) => `\n$$\n${body.trim()}\n$$\n`);

  // Protect real fenced code blocks so nothing inside ```...``` is ever modified
  const codeBlocks: string[] = [];
  const protectCode = (s: string) =>
    s.replace(/(`{3,})[^\r\n`]*\r?\n[\s\S]*?\1/g, (m) => {
      const idx = codeBlocks.length;
      codeBlocks.push(m);
      return `\uE000CODE${idx}\uE001`;
    });
  src = protectCode(src);

  // Unwrap inline backticks around `$...$` or `$$...$$`
  let prev = "";
  for (let i = 0; i < 8 && prev !== src; i++) {
    prev = src;
    src = src.replace(/`\s*(\$\$[\s\S]*?\$\$)\s*`/g, "$1");
    src = src.replace(/`\s*(\$[^`\r\n]+\$)\s*`/g, "$1");
  }
  src = src.replace(/`\s*(\$[^`\r\n]+?)\s*`/g, (full, inner: string) => {
    const t = inner.trim();
    if (!t.startsWith("$") || t === "$") return full;
    if (t.endsWith("$")) return t;
    if (/\s/.test(t.slice(1))) return full;
    return `${t}$`;
  });

  // Convert \[...\] and \(...\)
  src = src.replace(/\\\[([\s\S]*?)\\\]/g, (_m, p1: string) =>
    p1.includes("\n") ? `\n$$\n${p1.trim()}\n$$\n` : `$$${p1.trim()}$$`,
  );
  src = src.replace(/\\\((.+?)\\\)/g, (_m, p1: string) => `$${p1.trim()}$`);

  // Convert misused $$ flowcharts into ```text fences, then protect those new fences
  src = sanitizeMisusedDoubleDollarBlocks(src);
  src = protectCode(src);

  // Protect & normalize all display math `$$ ... $$` blocks
  const displayMathBlocks: string[] = [];
  const pushDisplayMath = (
    inner: string,
    linePrefix = "",
    hasLeadingNewline = true,
    hasTrailingNewline = true,
  ) => {
    const cleanedInner = cleanHtmlArtifactsInsideTex(inner, true);
    const hasBq = linePrefix.includes(">");
    const indent = hasBq ? linePrefix.replace(/[ \t]+$/, " ") : linePrefix;
    const lines = cleanedInner
      .split(/\r?\n/)
      .map((l) => (hasBq ? l.replace(/^\s*> ?/, "") : l))
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return "$$$$";
    const isMulti = cleanedInner.includes("\n") || lines.length > 1;
    let formatted: string;
    if (isMulti) {
      const prefixedBody = lines.map((l) => `${indent}${l}`).join("\n");
      const lead = hasLeadingNewline ? "" : `\n${indent}`;
      const tail = hasTrailingNewline ? "" : `\n${indent}`;
      formatted = `${lead}${indent}$$\n${prefixedBody}\n${indent}$$${tail}`;
    } else {
      formatted = `${linePrefix}$$${lines[0]}$$`;
    }
    const idx = displayMathBlocks.length;
    displayMathBlocks.push(formatted);
    return `\uE000DMATH${idx}\uE001`;
  };

  // Match `$$ ... $$` both at start of line (preserving list/blockquote indentation) and inline
  src = src.replace(
    /(^[ \t]*(?:>[ \t]*)?)?(?<!\\)\$\$([\s\S]*?)(?<!\\)\$\$/gm,
    (full, prefix: string | undefined, inner: string, offset: number, whole: string) => {
      const atLineStart = prefix !== undefined && (offset === 0 || whole[offset - 1] === "\n" || whole[offset - 1] === "\r");
      const afterSlice = whole.slice(offset + full.length);
      const atLineEnd = /^[ \t]*(?:\([^)\r\n]+\)[ \t]*)?(?:\r?\n|$)/.test(afterSlice);
      return pushDisplayMath(inner, atLineStart ? (prefix || "") : "", atLineStart, atLineEnd);
    },
  );

  // Wrap standalone LaTeX display environments (\begin{align}...\end{align}, etc.) not already inside $$...$$
  src = src.replace(
    /(^[ \t]*)?\\begin\{(equation|align|aligned|gather|gathered|multline|eqnarray)(\*?)\}([\s\S]*?)\\end\{\2\3\}/gm,
    (full, indent: string | undefined, _env, _star, _body, offset: number, whole: string) => {
      const atLineStart = indent !== undefined && (offset === 0 || whole[offset - 1] === "\n" || whole[offset - 1] === "\r");
      const cleanBlock = atLineStart && indent ? full.slice(indent.length) : full;
      return pushDisplayMath(cleanBlock, atLineStart ? (indent || "") : "", atLineStart);
    },
  );

  // Protect & normalize paired inline `$ ... $` on each line
  const inlineMathBlocks: string[] = [];
  src = src
    .split(/\r?\n/)
    .map((line) => {
      const looksLikeTableRow = /^\s*\|.*\|\s*$/.test(line);
      return line.replace(/(?<!\\|\$)\$(?!\$)([^\r\n$]+?)(?<!\\|\$)\$(?!\$)/g, (full, inner: string) => {
        if (/^\d[\d,.]*\s+[A-Za-z]{2,}/.test(inner)) return full;
        let cleaned = cleanHtmlArtifactsInsideTex(inner, false);
        if (!cleaned) return full;
        if (looksLikeTableRow) {
          cleaned = cleaned.replace(/(?<!\\)\|/g, "\\vert ");
        }
        const idx = inlineMathBlocks.length;
        inlineMathBlocks.push(`$${cleaned}$`);
        return `\uE000IMATH${idx}\uE001`;
      });
    })
    .join("\n");

  // Run Markdown normalizers safely on plain text only
  src = normalizeMarkdownBoldMarkers(src);
  src = normalizeAtxHeadingSpace(src);
  src = normalizeMarkdownBulletMarkers(src);

  // Restore inline math, display math, and code blocks
  src = src.replace(/\uE000IMATH(\d+)\uE001/g, (_m, i) => inlineMathBlocks[Number(i)]);
  src = src.replace(/\uE000DMATH(\d+)\uE001/g, (_m, i) => displayMathBlocks[Number(i)]);
  src = src.replace(/\uE000CODE(\d+)\uE001/g, (_m, i) => codeBlocks[Number(i)]);

  return src;
}

function registerRobustDisplayMathBlockRule(md: MarkdownIt) {
  md.block.ruler.before(
    "code",
    "rc_math_block",
    (state: any, startLine: number, endLine: number, silent: boolean) => {
      const startPos = state.bMarks[startLine] + state.tShift[startLine];
      const maxPos = state.eMarks[startLine];
      if (startPos + 2 > maxPos) return false;
      if (state.src.charCodeAt(startPos) !== 0x24 || state.src.charCodeAt(startPos + 1) !== 0x24) {
        return false;
      }

      const firstLineRest: string = state.src.slice(startPos + 2, maxPos);
      // Single-line `$$ ... $$` on its own line (optional `(eqno)` suffix)
      const singleMatch = firstLineRest.match(/^(.*?)(?<!\\)\$\$\s*(?:\(([^)\r\n]+)\))?\s*$/);
      if (singleMatch && !firstLineRest.trim().startsWith("$")) {
        if (silent) return true;
        const token = state.push(singleMatch[2] ? "math_block_eqno" : "math_block", "math", 0);
        token.block = true;
        token.content = singleMatch[1].trim();
        token.info = singleMatch[2] || "";
        token.map = [startLine, startLine + 1];
        state.line = startLine + 1;
        return true;
      }

      // Multi-line `$$ ... $$`
      let nextLine = startLine;
      let found = false;
      let closingBefore = "";
      let eqNo = "";

      while (++nextLine < endLine) {
        const rawLine: string = state.src.slice(state.bMarks[nextLine], state.eMarks[nextLine]);
        const closeMatch = rawLine.match(/^(.*?)(?<!\\)\$\$\s*(?:\(([^)\r\n]+)\))?\s*$/);
        if (closeMatch) {
          found = true;
          closingBefore = closeMatch[1];
          eqNo = closeMatch[2] || "";
          break;
        }
      }

      if (!found) return false;
      if (silent) return true;

      const middleLines: string[] = [];
      if (firstLineRest.trim()) middleLines.push(firstLineRest);
      for (let l = startLine + 1; l < nextLine; l++) {
        middleLines.push(state.src.slice(state.bMarks[l], state.eMarks[l]));
      }
      if (closingBefore.trim()) middleLines.push(closingBefore);

      let content = middleLines.join("\n");
      if (state.parentType === "blockquote") {
        content = content.replace(/^[ \t]*>[ \t]?/gm, "");
      }

      const token = state.push(eqNo ? "math_block_eqno" : "math_block", "math", 0);
      token.block = true;
      token.content = content.trim();
      token.info = eqNo;
      token.map = [startLine, nextLine + 1];
      state.line = nextLine + 1;
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] },
  );
}

function registerRobustInlineMathRule(md: MarkdownIt) {
  md.inline.ruler.before("escape", "rc_math_inline", (state: any, silent: boolean) => {
    const src: string = state.src;
    const pos: number = state.pos;
    const max: number = state.posMax;
    if (src.charCodeAt(pos) !== 0x24 /* $ */) return false;

    // Check if escaped with odd number of preceding backslashes
    let bs = 0;
    for (let k = pos - 1; k >= 0 && src.charCodeAt(k) === 0x5c /* \ */; k--) bs++;
    if (bs % 2 === 1) return false;

    // Inline double `$$ ... $$`
    if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24) {
      if (pos + 2 < max && src.charCodeAt(pos + 2) === 0x24) return false;
      let i = pos + 2;
      let closeIdx = -1;
      while (i + 1 < max) {
        const ch = src.charCodeAt(i);
        if (ch === 0x5c) {
          i += 2;
          continue;
        }
        if (ch === 0x24 && src.charCodeAt(i + 1) === 0x24) {
          closeIdx = i;
          break;
        }
        i++;
      }
      if (closeIdx === -1) return false;
      const content = src.slice(pos + 2, closeIdx).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push("math_inline_double", "math", 0);
        token.content = content;
        token.markup = "$$";
      }
      state.pos = closeIdx + 2;
      return true;
    }

    // Single `$ ... $` on a single line
    let i = pos + 1;
    let closeIdx = -1;
    while (i < max) {
      const ch = src.charCodeAt(i);
      if (ch === 0x0a /* \n */ || ch === 0x0d /* \r */) return false;
      if (ch === 0x5c /* \ */) {
        i += 2;
        continue;
      }
      if (ch === 0x24 /* $ */) {
        if (i + 1 < max && src.charCodeAt(i + 1) === 0x24) return false;
        closeIdx = i;
        break;
      }
      i++;
    }
    if (closeIdx === -1) return false;

    const rawInner = src.slice(pos + 1, closeIdx);
    const trimmed = rawInner.trim();
    if (!trimmed) return false;

    // Guard against currency spans like "$50 and $100"
    if (/^\d[\d,.]*\s+[A-Za-z]{2,}/.test(trimmed)) return false;
    const nextCode = closeIdx + 1 < max ? src.charCodeAt(closeIdx + 1) : 0;
    if (nextCode >= 0x30 && nextCode <= 0x39 && /^\d[\d,.]*\s+/.test(trimmed)) return false;

    if (!silent) {
      const token = state.push("math_inline", "math", 0);
      token.content = trimmed;
      token.markup = "$";
    }
    state.pos = closeIdx + 1;
    return true;
  });
}

function renderMathInsideHtmlBlock(
  rawHtml: string,
  renderInline: (tex: string) => string,
  renderDisplay: (tex: string) => string,
): string {
  if (!rawHtml || !rawHtml.includes("$")) return rawHtml;

  const tagOrCommentRe = /<!--[\s\S]*?-->|<\/?[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/g;
  const SKIP_TAGS = new Set(["pre", "code", "script", "style", "textarea", "math", "annotation", "svg"]);

  let skipDepth = 0;
  const spanIsKatexStack: boolean[] = [];
  let katexSpanDepth = 0;

  const transformTextSegment = (seg: string): string => {
    if (!seg.includes("$")) return seg;
    let out = seg.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (_m, inner: string) => {
      const tex = decodeBasicHtmlEntities(inner).trim();
      return tex ? renderDisplay(tex) : _m;
    });
    out = out.replace(/(?<!\\|\$)\$(?!\$)([^\r\n$]+?)(?<!\\|\$)\$(?!\$)/g, (full, inner: string) => {
      const trimmed = inner.trim();
      if (!trimmed || /^\d[\d,.]*\s+[A-Za-z]{2,}/.test(trimmed)) return full;
      const tex = decodeBasicHtmlEntities(trimmed);
      return tex ? renderInline(tex) : full;
    });
    return out;
  };

  let result = "";
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tagOrCommentRe.exec(rawHtml)) !== null) {
    const textBefore = rawHtml.slice(lastIdx, match.index);
    if (textBefore) {
      result += skipDepth === 0 && katexSpanDepth === 0 ? transformTextSegment(textBefore) : textBefore;
    }

    const tag = match[0];
    if (!tag.startsWith("<!--")) {
      const isClose = tag.startsWith("</");
      const selfClose = tag.endsWith("/>");
      const nameMatch = tag.match(/^<\/?([a-zA-Z0-9:-]+)/);
      const tagName = nameMatch ? nameMatch[1].toLowerCase() : "";

      if (SKIP_TAGS.has(tagName)) {
        if (isClose) {
          skipDepth = Math.max(0, skipDepth - 1);
        } else if (!selfClose) {
          skipDepth++;
        }
      } else if (tagName === "span") {
        if (isClose) {
          const wasKatex = spanIsKatexStack.pop();
          if (wasKatex) katexSpanDepth = Math.max(0, katexSpanDepth - 1);
        } else if (!selfClose) {
          const isKatex = /\bclass\s*=\s*["'][^"']*\bkatex\b/i.test(tag);
          spanIsKatexStack.push(isKatex);
          if (isKatex) katexSpanDepth++;
        }
      }
    }

    result += tag;
    lastIdx = tagOrCommentRe.lastIndex;
  }

  const tail = rawHtml.slice(lastIdx);
  if (tail) {
    result += skipDepth === 0 && katexSpanDepth === 0 ? transformTextSegment(tail) : tail;
  }

  return result;
}

/**
 * Configure MarkdownIt with KaTeX rendering, fixing markdown-it-texmath's `$1` replacement bug,
 * multi-line/indented `$$...$$` blocks, inline `$...$` edge cases, and math inside HTML blocks
 * (such as chat history reloaded from Zotero Notes).
 */
export function configureMarkdownMath(md: MarkdownIt, katexEngine: any): void {
  const katexOptions = {
    macros: { "\\RR": "\\mathbb{R}" },
    output: "htmlAndMathml",
    throwOnError: false,
  };
  md.use(tm, {
    engine: katexEngine,
    delimiters: ["brackets"],
    katexOptions,
  });

  const renderTex = (tex: string, displayMode: boolean) => {
    const cleaned = cleanHtmlArtifactsInsideTex(tex, displayMode);
    try {
      return katexEngine.renderToString(cleaned, { ...katexOptions, displayMode });
    } catch {
      return escapeBasicHtml(cleaned);
    }
  };

  md.renderer.rules.math_inline = (tokens: any[], idx: number) => `<eq>${renderTex(tokens[idx].content, false)}</eq>`;
  md.renderer.rules.math_inline_double = (tokens: any[], idx: number) => `<section><eqn>${renderTex(tokens[idx].content, true)}</eqn></section>`;
  md.renderer.rules.math_block = (tokens: any[], idx: number) => `<section><eqn>${renderTex(tokens[idx].content, true)}</eqn></section>`;
  md.renderer.rules.math_block_eqno = (tokens: any[], idx: number) => {
    const info = escapeBasicHtml(String(tokens[idx].info || ""));
    return `<section class="eqno"><eqn>${renderTex(tokens[idx].content, true)}</eqn><span>(${info})</span></section>`;
  };

  const defaultHtmlBlock = md.renderer.rules.html_block;
  md.renderer.rules.html_block = (tokens: any[], idx: number, options: any, env: any, self: any) => {
    const raw = defaultHtmlBlock ? defaultHtmlBlock(tokens, idx, options, env, self) : tokens[idx].content;
    return renderMathInsideHtmlBlock(
      raw,
      (tex) => `<eq>${renderTex(tex, false)}</eq>`,
      (tex) => `<section><eqn>${renderTex(tex, true)}</eqn></section>`,
    );
  };

  registerRobustInlineMathRule(md);
  registerRobustDisplayMathBlockRule(md);
}

/**
 * Configure MarkdownIt for Zotero Notes: parses math tokens so `_`, `-`, `=`, `*` inside formulas
 * are NOT corrupted by Markdown emphasis/lists/headings, while outputting Zotero 7's native ProseMirror
 * math tags (`<span class="math">$...$</span>` and `<pre class="math">$$...$$</pre>`).
 */
export function configureMarkdownForNote(md: MarkdownIt): void {
  const dummyEngine = {
    renderToString: (tex: string) => escapeBasicHtml(tex),
  };
  md.use(tm, {
    engine: dummyEngine,
    delimiters: ["brackets"],
    katexOptions: { throwOnError: false },
  });

  const renderInlineNote = (tex: string) => `<span class="math">$${escapeBasicHtml(cleanHtmlArtifactsInsideTex(tex, false))}$</span>`;
  const renderBlockNote = (tex: string) => `<pre class="math">$$${escapeBasicHtml(cleanHtmlArtifactsInsideTex(tex, true))}$$</pre>`;

  md.renderer.rules.math_inline = (tokens: any[], idx: number) => renderInlineNote(tokens[idx].content);
  md.renderer.rules.math_inline_double = (tokens: any[], idx: number) => renderBlockNote(tokens[idx].content);
  md.renderer.rules.math_block = (tokens: any[], idx: number) => renderBlockNote(tokens[idx].content);
  md.renderer.rules.math_block_eqno = (tokens: any[], idx: number) => {
    const info = escapeBasicHtml(String(tokens[idx].info || ""));
    return `<pre class="math">$$${escapeBasicHtml(tokens[idx].content)} \\tag{${info}}$$</pre>`;
  };

  const defaultHtmlBlock = md.renderer.rules.html_block;
  md.renderer.rules.html_block = (tokens: any[], idx: number, options: any, env: any, self: any) => {
    const raw = defaultHtmlBlock ? defaultHtmlBlock(tokens, idx, options, env, self) : tokens[idx].content;
    return renderMathInsideHtmlBlock(raw, renderInlineNote, renderBlockNote);
  };

  registerRobustInlineMathRule(md);
  registerRobustDisplayMathBlockRule(md);
}

/**
 * Safely assign HTML in both standard HTML documents and Zotero's strict XML/XHTML reader document.
 */
export function setSafeInnerHTML(el: HTMLElement, html: string, fallbackWin?: any): void {
  if (!html) {
    el.textContent = "";
    return;
  }
  try {
    el.innerHTML = html;
    return;
  } catch {
    /* strict XML document (e.g. Zotero reader.xhtml) rejected non-XML tags/entities */
  }
  try {
    const win = el.ownerDocument?.defaultView || fallbackWin || (typeof globalThis !== "undefined" ? globalThis : undefined);
    const Parser = (win as any)?.DOMParser;
    if (Parser) {
      const parsed = new Parser().parseFromString(html, "text/html");
      const body = parsed.body;
      const targetDoc = el.ownerDocument;
      const frag = targetDoc.createDocumentFragment();
      for (const node of Array.from(body.childNodes) as Node[]) {
        frag.appendChild(targetDoc.importNode(node, true));
      }
      if (typeof el.replaceChildren === "function") {
        el.replaceChildren(frag);
      } else {
        el.textContent = "";
        el.appendChild(frag);
      }
      return;
    }
  } catch {
    /* ignore */
  }
  el.textContent = html.replace(/<[^>]*>/g, " ");
}
