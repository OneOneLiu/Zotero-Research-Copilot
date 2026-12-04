/* eslint-disable no-undef */

var chromeHandle;
var loadedScriptURL = null;

function flushStartupCache() {
    try {
        Services.obs.notifyObservers(null, "startupcache-invalidate");
    } catch (e) { }
}

function install(data, reason) {
    flushStartupCache();
}

async function startup({ id, version, resourceURI, rootURI }, reason) {
    await Zotero.initializationPromise;

    if (!rootURI) {
        rootURI = resourceURI.spec;
    }
    const baseURI = rootURI.endsWith("/") ? rootURI : rootURI + "/";

    flushStartupCache();

    var aomStartup = Components.classes[
        "@mozilla.org/addons/addon-manager-startup;1"
    ].getService(Components.interfaces.amIAddonManagerStartup);
    var manifestURI = Services.io.newURI(baseURI + "manifest.json");
    chromeHandle = aomStartup.registerChrome(manifestURI, [
        ["content", "__addonRef__", baseURI + "content/"],
    ]);

    const ctx = {
        rootURI: baseURI,
    };
    ctx._globalThis = ctx;

    loadedScriptURL = `${baseURI}content/scripts/__addonRef__.js?v=${encodeURIComponent(version || "__buildVersion__")}_${Date.now()}`;
    Services.scriptloader.loadSubScript(loadedScriptURL, ctx);
}

async function onMainWindowLoad({ window }, reason) {
    try {
        if (typeof Zotero !== "undefined" && Zotero.__addonInstance__?.onMainWindowLoad) {
            Zotero.__addonInstance__.onMainWindowLoad(window);
        }
    } catch (e) { }
}

async function onMainWindowUnload({ window }, reason) {
    try {
        if (typeof Zotero !== "undefined" && Zotero.__addonInstance__?.onMainWindowUnload) {
            Zotero.__addonInstance__.onMainWindowUnload(window);
        }
    } catch (e) { }
}

function shutdown({ id, version, resourceURI, rootURI }, reason) {
    if (reason === APP_SHUTDOWN) {
        return;
    }

    if (typeof Zotero === "undefined") {
        Zotero = Components.classes["@zotero.org/Zotero;1"].getService(
            Components.interfaces.nsISupports,
        ).wrappedJSObject;
    }

    try {
        if (Zotero && Zotero.__addonInstance__) {
            if (typeof Zotero.__addonInstance__.onunload === "function") {
                Zotero.__addonInstance__.onunload();
            }
            delete Zotero.__addonInstance__;
        }
    } catch (e) { }

    try {
        Cc["@mozilla.org/intl/stringbundle;1"]
            .getService(Components.interfaces.nsIStringBundleService)
            .flushBundles();
    } catch (e) { }

    if (!rootURI && resourceURI) {
        rootURI = resourceURI.spec;
    }
    const baseURI = rootURI ? (rootURI.endsWith("/") ? rootURI : rootURI + "/") : "";
    if (loadedScriptURL) {
        try { Cu.unload(loadedScriptURL); } catch (e) { }
        loadedScriptURL = null;
    }
    if (baseURI) {
        try { Cu.unload(`${baseURI}content/scripts/__addonRef__.js`); } catch (e) { }
    }

    flushStartupCache();

    if (chromeHandle) {
        chromeHandle.destruct();
        chromeHandle = null;
    }
}

function uninstall(data, reason) {
    flushStartupCache();
}
