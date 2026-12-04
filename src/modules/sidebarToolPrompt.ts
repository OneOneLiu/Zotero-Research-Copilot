/**
 * Sidebar chat context header.
 * IMPORTANT: Do NOT list function-call signatures like `rag_deep_search(query, paper_index?)` here.
 * Models such as DeepSeek R1/V3/V4 are RL-trained to emit raw `<｜DSML｜...>` / `<｜｜DSML｜｜tool_calls>`
 * markup whenever tool signatures appear in the prompt, even when no tool runtime exists in the reader sidebar.
 */

import { config } from "../../package.json";
import { MATH_FORMAT_INSTRUCTION } from "../prompts";

const PFX = config.prefsPrefix;

interface SidebarUserPref {
  id: string;
  name?: string;
  description?: string;
  prompt?: string;
}

function loadUserPreferencesForSidebar(): SidebarUserPref[] {
  try {
    const raw = Zotero.Prefs.get(`${PFX}.userPreferences`, true) as string;
    if (!raw) return [];
    const arr = JSON.parse(raw) as SidebarUserPref[];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/** Build reader-sidebar system/context preamble without function-call signatures that trigger DSML leakage. */
export function buildSidebarToolContextPrompt(paperTitles: string[]): string {
  const prefs = loadUserPreferencesForSidebar();

  let ctx = `## Reader Sidebar Context\n`;
  ctx += `You are answering inside Zotero's PDF reader sidebar. `;
  ctx += `Answer directly using the document text and passages provided below. `;
  ctx += `Do NOT output any tool calls, function calls, or XML/DSML tags (such as <DSML>, <tool_call>, <function_call>, or <invoke>) — tools cannot be executed in this sidebar.\n\n`;

  if (paperTitles.length > 0) {
    const paperLines = paperTitles.map((t, i) => `  ${i + 1}. "${t}"`).join("\n");
    ctx += `Attached document(s) in this message:\n${paperLines}\n\n`;
  } else {
    ctx += `No PDF text is attached to this message.\n\n`;
  }

  if (prefs.length > 0) {
    ctx += `## Optional User Style Guides (apply only when relevant to the user's question)\n`;
    for (const p of prefs) {
      if (!p.description && !p.prompt) continue;
      const label = p.name || p.id;
      ctx += `- **${label}** (${p.description || "general"})${p.prompt ? `\n${p.prompt.trim()}` : ""}\n`;
    }
    ctx += `\n`;
  }

  ctx += `${MATH_FORMAT_INSTRUCTION}\n`;

  return ctx.trimEnd();
}
