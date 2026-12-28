import {
  SITENOTE_TAG,
  SiteNoteWidgetElement,
  registerSiteNoteElement,
  type SiteNoteWidgetConfig,
} from "./widget.js";

export { SiteNoteClient, type SiteNoteClientConfig, type UserProvider } from "./client.js";
export { buildElementTarget, findElementForTarget } from "./selector.js";
export {
  SITENOTE_TAG,
  SiteNoteWidgetElement,
  registerSiteNoteElement,
  type SiteNoteWidgetConfig,
};

let activeInstance: SiteNoteWidgetElement | null = null;

/**
 * Mounts (or updates) the `<sitenote-widget>` custom element on `document.body`.
 * Works identically in vanilla HTML, React, Vue, Svelte, Next.js, or any other web app.
 */
export function initSiteNote(config: SiteNoteWidgetConfig): SiteNoteWidgetElement {
  registerSiteNoteElement();

  if (activeInstance && activeInstance.isConnected) {
    activeInstance.configure(config);
    return activeInstance;
  }

  const existing = document.querySelector<SiteNoteWidgetElement>(SITENOTE_TAG);
  const el = existing ?? (document.createElement(SITENOTE_TAG) as SiteNoteWidgetElement);
  if (!el.isConnected) {
    document.body.appendChild(el);
  }
  el.configure(config);
  activeInstance = el;
  return el;
}

export function destroySiteNote(): void {
  if (activeInstance) {
    activeInstance.remove();
    activeInstance = null;
  }
}

// Auto-register custom element and support zero-config `<script data-endpoint="...">` embedding
if (typeof window !== "undefined" && typeof document !== "undefined") {
  registerSiteNoteElement();

  const currentScript = document.currentScript as HTMLScriptElement | null;
  const endpointAttr = currentScript?.dataset.endpoint;
  if (endpointAttr) {
    const boot = () => {
      initSiteNote({
        endpoint: endpointAttr,
        theme: (currentScript.dataset.theme as SiteNoteWidgetConfig["theme"]) || "auto",
        position: (currentScript.dataset.position as SiteNoteWidgetConfig["position"]) || "bottom-right",
        allowAnonymous: currentScript.dataset.allowAnonymous !== "false",
      });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", boot, { once: true });
    } else {
      boot();
    }
  }
}
