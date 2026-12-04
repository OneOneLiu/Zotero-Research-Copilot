import { config } from "../package.json";
import { createEmptyChatContext, type ChatContext } from "./modules/chatContext";
import { registerPreferencePane } from "./modules/prefsPane";
import { registerReaderPane, registerSidebarButton, cleanupReaderPanes } from "./modules/readerPane";
import { registerContextMenu, unregisterContextMenu } from "./modules/contextMenu";

export type ChatMessage = {
  role: "user" | "model" | "system";
  text: string;
  /** Optional user-highlighted HTML in reader sidebar; kept separate so `text` remains clean Markdown. */
  formattedHtml?: string;
  at: number;
  meta?: {
    duration?: number;
  };
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
};

class Addon {
  public data: {
    config: typeof config;
    paneKey: string;
    sessions: Record<string, ChatMessage[]>;
    noteIDs: Record<string, number>;
    contextItems: Record<string, Zotero.Item[]>;
    busy: Record<string, boolean>;
    analysisChatContexts: Record<string, ChatContext>;
    /** Reader sidebar: rolling summary cache per item session key. */
    compactionCache: Record<string, { summary: string; sourceHash: string; olderCount?: number }>;
  };

  constructor() {
    this.data = {
      config,
      paneKey: "",
      sessions: {},
      noteIDs: {},
      contextItems: {},
      busy: {},
      analysisChatContexts: {},
      compactionCache: {},
    };
  }

  public async onload(): Promise<void> {
    Zotero.debug(`[${config.addonName}] Initializing...`);
    await Promise.all([
      Zotero.initializationPromise,
      Zotero.unlockPromise,
      Zotero.uiReadyPromise,
    ]);

    // Load locale for existing windows
    Zotero.getMainWindows().forEach((win) => {
      this.onMainWindowLoad(win);
    });

    try {
      registerPreferencePane();
    } catch (e) {
      Zotero.debug(`[${config.addonName}] Preference pane already registered or warning: ${e}`);
    }
    this.data.paneKey = registerReaderPane(this);
    registerSidebarButton(() => this.data.paneKey);

    Zotero.debug(`[${config.addonName}] Ready`);
  }

  public onMainWindowLoad(win: Window) {
    registerContextMenu(win, this);
  }

  public onMainWindowUnload(win: Window) {
    unregisterContextMenu(win);
  }

  public onunload() {
    try {
      cleanupReaderPanes();
    } catch {}
    if (this.data.paneKey) {
      try {
        (Zotero.ItemPaneManager as any).unregisterSection?.(this.data.paneKey);
      } catch {}
      this.data.paneKey = "";
    }
    try {
      (Zotero.Reader as any)?.unregisterEventListener?.("renderSidebarAnnotationHeader", config.addonID);
    } catch {}
    try {
      Zotero.getMainWindows().forEach((win) => unregisterContextMenu(win));
    } catch {}
  }

  public getSession(key: string): ChatMessage[] {
    if (!this.data.sessions[key]) {
      this.data.sessions[key] = [];
    }
    return this.data.sessions[key];
  }

  public pushMessage(key: string, message: ChatMessage) {
    const session = this.getSession(key);
    session.push(message);
  }

  public setBusy(key: string, value: boolean) {
    this.data.busy[key] = value;
  }

  public getNoteID(key: string): number | undefined {
    return this.data.noteIDs[key];
  }

  public setNoteID(key: string, id: number) {
    this.data.noteIDs[key] = id;
  }

  public isBusy(key: string): boolean {
    return !!this.data.busy[key];
  }

  public getContextItems(key: string): Zotero.Item[] {
    if (!this.data.contextItems[key]) {
      this.data.contextItems[key] = [];
    }
    return this.data.contextItems[key];
  }

  public addContextItem(key: string, item: Zotero.Item) {
    const items = this.getContextItems(key);
    if (!items.find((i) => i.id === item.id)) {
      items.push(item);
    }
  }

  public removeContextItem(key: string, itemID: number) {
    const items = this.getContextItems(key);
    this.data.contextItems[key] = items.filter((i) => i.id !== itemID);
  }

  public clearContextItems(key: string) {
    this.data.contextItems[key] = [];
  }

  public getAnalysisChatContext(key: string): ChatContext {
    if (!this.data.analysisChatContexts[key]) {
      this.data.analysisChatContexts[key] = createEmptyChatContext();
    }
    return this.data.analysisChatContexts[key];
  }
}

export default Addon;

