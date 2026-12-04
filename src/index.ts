import "./utils/abortPolyfill";
import { BasicTool } from "zotero-plugin-toolkit";
import Addon from "./addon";
import { config } from "../package.json";
import { unregisterContextMenu } from "./modules/contextMenu";

// @ts-ignore
declare const _globalThis: any;

const basicTool = new BasicTool();
const zoteroGlobal: any = basicTool.getGlobal("Zotero");

// Clean up any stale instance left behind by an older plugin version (e.g. <= 2.4.7) during hot-install
const prevAddon = zoteroGlobal?.[config.addonInstance];
let preservedState: Partial<Addon["data"]> | null = null;

if (prevAddon) {
  try {
    preservedState = {
      sessions: prevAddon.data?.sessions || {},
      noteIDs: prevAddon.data?.noteIDs || {},
      contextItems: prevAddon.data?.contextItems || {},
      analysisChatContexts: prevAddon.data?.analysisChatContexts || {},
      compactionCache: prevAddon.data?.compactionCache || {},
    };
  } catch { /* ignore */ }

  try {
    if (typeof prevAddon.onunload === "function") {
      prevAddon.onunload();
    } else {
      if (prevAddon.data?.paneKey) {
        try { (Zotero.ItemPaneManager as any).unregisterSection?.(prevAddon.data.paneKey); } catch {}
      }
      try { (Zotero.Reader as any)?.unregisterEventListener?.("renderSidebarAnnotationHeader", config.addonID); } catch {}
      try {
        Zotero.getMainWindows().forEach((win) => unregisterContextMenu(win));
      } catch {}
    }
  } catch (e) {
    Zotero.debug(`[${config.addonName}] Cleanup of previous instance warning: ${e}`);
  }

  try {
    delete zoteroGlobal[config.addonInstance];
  } catch { /* ignore */ }
}

const nextAddon = new Addon();
if (preservedState) {
  if (preservedState.sessions) nextAddon.data.sessions = preservedState.sessions;
  if (preservedState.noteIDs) nextAddon.data.noteIDs = preservedState.noteIDs;
  if (preservedState.contextItems) nextAddon.data.contextItems = preservedState.contextItems;
  if (preservedState.analysisChatContexts) nextAddon.data.analysisChatContexts = preservedState.analysisChatContexts;
  if (preservedState.compactionCache) nextAddon.data.compactionCache = preservedState.compactionCache;
}

_globalThis.addon = nextAddon;
Zotero.debug(`[${config.addonName}] Loaded. Instance: ${config.addonInstance}`);
zoteroGlobal[config.addonInstance] = nextAddon;

void nextAddon.onload();
