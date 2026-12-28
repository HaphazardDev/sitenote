import type {
  ClientContext,
  Comment,
  CommentAttachment,
  CommentAuthor,
  CommentStatus,
  CommentTarget,
  DeviceType,
  ElementTarget,
  SiteNoteEvent,
} from "../core/index.js";
import { SiteNoteClient, type SiteNoteClientConfig, type UserProvider } from "./client.js";
import {
  compressImageAttachment,
  ensureDiagnosticsInstalled,
  getRecentDiagnostics,
} from "./diagnostics.js";
import {
  buildElementTarget,
  describeElementCompact,
  findElementForTarget,
} from "./selector.js";
import { WIDGET_STYLES } from "./styles.js";

export interface SiteNoteWidgetConfig extends SiteNoteClientConfig {
  /** Optional host-app user identity (object or async getter). */
  user?: UserProvider;
  /** Allow anonymous / guest name comments when no authenticated user is provided (default: true). */
  allowAnonymous?: boolean;
  /** How page identity is matched across environments (default: "pathname"). */
  pageKey?: "pathname" | "url" | ((location: Location) => string);
  /** Floating launcher position (default: "bottom-right"). */
  position?: "bottom-right" | "bottom-left";
  /** Color scheme (default: "auto"). */
  theme?: "auto" | "light" | "dark";
  /** Show anchored pins on elements by default (default: true). */
  showPinsByDefault?: boolean;
  /** Subscribe to live SSE updates from GET {endpoint}/events (default: true). */
  liveUpdates?: boolean;
  /** Capture recent console.error & unhandled errors for agent context (default: true). */
  captureDiagnostics?: boolean;
  /** Enable Alt+C keyboard shortcut to toggle element picking (default: true). */
  enableShortcut?: boolean;
  /** Optional custom metadata attached to every submitted comment. */
  metadata?: Record<string, unknown> | (() => Record<string, unknown>);
}

type FilterTab = "open" | "resolved" | "all";

const GUEST_NAME_STORAGE_KEY = "sitenote:guestName";
const DEEP_LINK_PARAM = "sitenote";

function detectDeviceType(): DeviceType {
  const w = window.innerWidth;
  if (w < 640) return "mobile";
  if (w < 1024) return "tablet";
  return "desktop";
}

function isTouchPrimary(): boolean {
  return (
    typeof window !== "undefined" &&
    (window.matchMedia?.("(pointer: coarse)").matches || "ontouchstart" in window)
  );
}

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function authorDisplayName(author: CommentAuthor): string {
  if (author.name) return author.name;
  if (author.email) return author.email;
  if (author.kind === "authenticated" && author.id) return author.id;
  return "Anonymous";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

const BaseHTMLElement: typeof HTMLElement =
  typeof HTMLElement !== "undefined"
    ? HTMLElement
    : (class {} as unknown as typeof HTMLElement);

export class SiteNoteWidgetElement extends BaseHTMLElement {
  private readonly root: ShadowRoot;
  private config: SiteNoteWidgetConfig | null = null;
  private client: SiteNoteClient | null = null;

  private comments: Comment[] = [];
  private isOpen = false;
  private isPicking = false;
  private showPins = true;
  private liveConnected = false;
  private filterTab: FilterTab = "open";
  private activeCommentId: string | null = null;
  private composerTarget: CommentTarget | null = null;
  private composerAttachments: CommentAttachment[] = [];
  private composerDraft = "";
  private pickedElementTrail: Element[] = [];
  private pickedElementIndex = -1;
  private replyOpenId: string | null = null;
  private copiedCommentId: string | null = null;
  private loading = false;
  private submitting = false;
  private errorMessage: string | null = null;
  private resolvedUser: Partial<CommentAuthor> | null = null;
  private currentPagePath = "";
  private guestName = "";
  private deepLinkHandled = false;

  private overlayEl!: HTMLDivElement;
  private highlightEl!: HTMLDivElement;
  private highlightLabelEl!: HTMLDivElement;
  private pinsLayerEl!: HTMLDivElement;
  private pickBannerEl!: HTMLDivElement;
  private backdropEl!: HTMLDivElement;
  private panelEl!: HTMLDivElement;
  private launcherEl!: HTMLDivElement;

  private eventSource: EventSource | null = null;
  private rafId: number | null = null;
  private highlightTimer: number | null = null;
  private navIntervalId: number | null = null;
  private touchStartPoint: { x: number; y: number } | null = null;
  private ignoreNextClick = false;

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "open" });
    this.buildShell();
  }

  connectedCallback(): void {
    try {
      this.guestName = window.localStorage.getItem(GUEST_NAME_STORAGE_KEY) ?? "";
    } catch {
      this.guestName = "";
    }

    if (!this.config) {
      const endpoint = this.getAttribute("endpoint");
      if (endpoint) {
        this.configure({
          endpoint,
          theme: (this.getAttribute("theme") as SiteNoteWidgetConfig["theme"]) || "auto",
          position: (this.getAttribute("position") as SiteNoteWidgetConfig["position"]) || "bottom-right",
        });
      }
    }

    window.addEventListener("scroll", this.schedulePinSync, true);
    window.addEventListener("resize", this.schedulePinSync);
    window.addEventListener("popstate", this.handleRouteChange);
    window.addEventListener("hashchange", this.handleRouteChange);
    window.addEventListener("keydown", this.handleKeyDown);
    window.visualViewport?.addEventListener("resize", this.syncVisualViewport);
    window.visualViewport?.addEventListener("scroll", this.syncVisualViewport);
    this.syncVisualViewport();

    this.navIntervalId = window.setInterval(() => {
      const nextKey = this.computePagePath();
      if (nextKey !== this.currentPagePath) {
        this.handleRouteChange();
      }
    }, 1000);
  }

  disconnectedCallback(): void {
    this.stopPicking();
    this.disconnectLiveEvents();
    window.removeEventListener("scroll", this.schedulePinSync, true);
    window.removeEventListener("resize", this.schedulePinSync);
    window.removeEventListener("popstate", this.handleRouteChange);
    window.removeEventListener("hashchange", this.handleRouteChange);
    window.removeEventListener("keydown", this.handleKeyDown);
    window.visualViewport?.removeEventListener("resize", this.syncVisualViewport);
    window.visualViewport?.removeEventListener("scroll", this.syncVisualViewport);
    if (this.navIntervalId !== null) {
      window.clearInterval(this.navIntervalId);
      this.navIntervalId = null;
    }
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  configure(config: SiteNoteWidgetConfig): void {
    this.config = {
      allowAnonymous: true,
      pageKey: "pathname",
      position: "bottom-right",
      theme: "auto",
      showPinsByDefault: true,
      liveUpdates: true,
      captureDiagnostics: true,
      enableShortcut: true,
      ...config,
    };
    if (this.config.captureDiagnostics) {
      ensureDiagnosticsInstalled();
    }
    this.showPins = this.config.showPinsByDefault ?? true;
    this.setAttribute("data-theme", this.config.theme ?? "auto");
    this.setAttribute("data-position", this.config.position ?? "bottom-right");
    this.client = new SiteNoteClient({
      endpoint: this.config.endpoint,
      getAuthHeaders: this.config.getAuthHeaders,
      credentials: this.config.credentials,
    });
    this.currentPagePath = this.computePagePath();
    void this.resolveCurrentUser();
    void this.refresh().then(() => this.applyDeepLinkIfPresent());
    this.connectLiveEvents();
  }

  open(): void {
    this.isOpen = true;
    this.stopPicking();
    void this.resolveCurrentUser();
    this.render();
  }

  close(): void {
    this.isOpen = false;
    this.clearComposer();
    this.replyOpenId = null;
    this.render();
  }

  startPicking(): void {
    if (this.isPicking) return;
    this.isPicking = true;
    this.isOpen = false;
    this.clearComposer();
    this.touchStartPoint = null;

    document.addEventListener("pointermove", this.handlePickPointerMove, true);
    document.addEventListener("touchstart", this.handlePickTouchStart, { capture: true, passive: true });
    document.addEventListener("touchend", this.handlePickTouchEnd, { capture: true, passive: false });
    document.addEventListener("click", this.handlePickClick, true);
    this.render();
  }

  stopPicking(): void {
    if (!this.isPicking) return;
    this.isPicking = false;
    this.hideHighlight();
    document.removeEventListener("pointermove", this.handlePickPointerMove, true);
    document.removeEventListener("touchstart", this.handlePickTouchStart, true);
    document.removeEventListener("touchend", this.handlePickTouchEnd, true);
    document.removeEventListener("click", this.handlePickClick, true);
    this.render();
  }

  async refresh(): Promise<void> {
    if (!this.client) return;
    this.loading = true;
    this.errorMessage = null;
    this.render();
    try {
      this.comments = await this.client.listComments({
        pagePath: this.computePagePath(),
        status: "all",
      });
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : "Failed to load comments";
    } finally {
      this.loading = false;
      this.render();
      this.syncPins();
    }
  }

  private clearComposer(): void {
    this.composerTarget = null;
    this.composerAttachments = [];
    this.composerDraft = "";
    this.pickedElementTrail = [];
    this.pickedElementIndex = -1;
  }

  private syncVisualViewport = (): void => {
    const vv = window.visualViewport;
    if (!vv) return;
    const kbOffset = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
    this.style.setProperty("--sn-kb-offset", `${Math.round(kbOffset)}px`);
    this.style.setProperty("--sn-vv-height", `${Math.max(240, Math.round(vv.height * 0.86))}px`);
  };

  private connectLiveEvents(): void {
    this.disconnectLiveEvents();
    if (!this.config?.liveUpdates || typeof EventSource === "undefined") return;

    const base = this.config.endpoint.replace(/\/+$/, "");
    const qs = new URLSearchParams({ pagePath: this.computePagePath() });
    try {
      const es = new EventSource(`${base}/events?${qs.toString()}`, {
        withCredentials: this.config.credentials === "include",
      });

      es.onopen = () => {
        this.liveConnected = true;
        if (this.isOpen) this.render();
      };

      es.onerror = () => {
        this.liveConnected = false;
        if (this.isOpen) this.render();
      };

      const onEvent = (raw: MessageEvent) => {
        try {
          const ev = JSON.parse(raw.data) as SiteNoteEvent;
          this.applyLiveEvent(ev);
        } catch {
          // Ignore malformed event payloads
        }
      };

      es.addEventListener("comment.created", onEvent);
      es.addEventListener("comment.updated", onEvent);
      es.addEventListener("comment.replied", onEvent);
      es.addEventListener("comment.deleted", onEvent);
      this.eventSource = es;
    } catch {
      this.liveConnected = false;
    }
  }

  private disconnectLiveEvents(): void {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.liveConnected = false;
  }

  private applyLiveEvent(ev: SiteNoteEvent): void {
    if (ev.type === "comment.created") {
      if (this.comments.some((c) => c.id === ev.comment.id)) return;
      this.comments = [ev.comment, ...this.comments];
    } else if (ev.type === "comment.updated" || ev.type === "comment.replied") {
      const exists = this.comments.some((c) => c.id === ev.comment.id);
      this.comments = exists
        ? this.comments.map((c) => (c.id === ev.comment.id ? ev.comment : c))
        : [ev.comment, ...this.comments];
    } else if (ev.type === "comment.deleted") {
      this.comments = this.comments.filter((c) => c.id !== ev.id);
    }
    this.render();
    this.syncPins();
  }

  private applyDeepLinkIfPresent(): void {
    if (this.deepLinkHandled) return;
    const params = new URLSearchParams(window.location.search);
    const linkedId = params.get(DEEP_LINK_PARAM);
    if (!linkedId) return;

    const match = this.comments.find((c) => c.id === linkedId || c.id.startsWith(linkedId));
    if (!match) return;
    this.deepLinkHandled = true;
    if (match.status === "resolved" && this.filterTab === "open") {
      this.filterTab = "all";
    }
    this.isOpen = true;
    this.focusCommentElement(match);
  }

  private buildShell(): void {
    const style = document.createElement("style");
    style.textContent = WIDGET_STYLES;

    this.overlayEl = document.createElement("div");
    this.overlayEl.className = "sn-overlay";

    this.highlightEl = document.createElement("div");
    this.highlightEl.className = "sn-highlight";
    this.highlightLabelEl = document.createElement("div");
    this.highlightLabelEl.className = "sn-highlight-label";
    this.highlightEl.appendChild(this.highlightLabelEl);

    this.pinsLayerEl = document.createElement("div");
    this.overlayEl.append(this.highlightEl, this.pinsLayerEl);

    this.pickBannerEl = document.createElement("div");
    this.pickBannerEl.className = "sn-pick-banner";
    this.pickBannerEl.style.display = "none";

    this.backdropEl = document.createElement("div");
    this.backdropEl.className = "sn-backdrop";
    this.backdropEl.addEventListener("click", () => this.close());

    this.panelEl = document.createElement("div");
    this.panelEl.className = "sn-panel";
    this.panelEl.style.display = "none";

    this.launcherEl = document.createElement("div");
    this.launcherEl.className = "sn-launcher";

    this.root.append(
      style,
      this.overlayEl,
      this.pickBannerEl,
      this.backdropEl,
      this.panelEl,
      this.launcherEl,
    );
  }

  private computePagePath(): string {
    const mode = this.config?.pageKey ?? "pathname";
    if (typeof mode === "function") return mode(window.location);
    if (mode === "url") return window.location.href;
    return window.location.pathname || "/";
  }

  private async resolveCurrentUser(): Promise<Partial<CommentAuthor> | null> {
    if (!this.config?.user) {
      this.resolvedUser = null;
      return null;
    }
    try {
      const value =
        typeof this.config.user === "function" ? await this.config.user() : this.config.user;
      this.resolvedUser = value ?? null;
    } catch {
      this.resolvedUser = null;
    }
    return this.resolvedUser;
  }

  private isOwnElement(node: EventTarget | null): boolean {
    if (!(node instanceof Node)) return false;
    return node === this || this.contains(node) || this.root.contains(node);
  }

  private resolveTargetElementAtPoint(clientX: number, clientY: number): Element | null {
    const el = document.elementFromPoint(clientX, clientY);
    if (!el || this.isOwnElement(el)) return null;
    if (el === document.documentElement || el === document.body) return null;
    return el;
  }

  private showHighlight(el: Element, pulse = false): void {
    const rect = el.getBoundingClientRect();
    this.highlightEl.style.display = "block";
    this.highlightEl.style.left = `${rect.left}px`;
    this.highlightEl.style.top = `${rect.top}px`;
    this.highlightEl.style.width = `${rect.width}px`;
    this.highlightEl.style.height = `${rect.height}px`;
    this.highlightLabelEl.textContent = describeElementCompact(el);

    this.highlightEl.classList.remove("sn-pulse");
    if (pulse) {
      void this.highlightEl.offsetWidth;
      this.highlightEl.classList.add("sn-pulse");
      if (this.highlightTimer !== null) window.clearTimeout(this.highlightTimer);
      this.highlightTimer = window.setTimeout(() => {
        if (!this.isPicking) this.hideHighlight();
      }, 1500);
    }
  }

  private hideHighlight(): void {
    this.highlightEl.style.display = "none";
    this.highlightEl.classList.remove("sn-pulse");
  }

  private handlePickPointerMove = (e: PointerEvent): void => {
    if (!this.isPicking || e.pointerType !== "mouse") return;
    const el = this.resolveTargetElementAtPoint(e.clientX, e.clientY);
    if (el) {
      this.showHighlight(el);
    } else {
      this.hideHighlight();
    }
  };

  private handlePickTouchStart = (e: TouchEvent): void => {
    if (!this.isPicking || e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (this.isOwnElement(e.target)) return;
    this.touchStartPoint = { x: touch.clientX, y: touch.clientY };
  };

  private handlePickTouchEnd = (e: TouchEvent): void => {
    if (!this.isPicking || !this.touchStartPoint) return;
    const touch = e.changedTouches[0];
    const start = this.touchStartPoint;
    this.touchStartPoint = null;
    if (!touch) return;

    const dist = Math.hypot(touch.clientX - start.x, touch.clientY - start.y);
    if (dist > 12) return;

    if (this.isOwnElement(e.target)) return;

    const el = this.resolveTargetElementAtPoint(touch.clientX, touch.clientY);
    if (!el) return;

    e.preventDefault();
    e.stopPropagation();
    this.ignoreNextClick = true;
    window.setTimeout(() => {
      this.ignoreNextClick = false;
    }, 400);

    this.selectPickedElement(el, { clientX: touch.clientX, clientY: touch.clientY });
  };

  private handlePickClick = (e: MouseEvent): void => {
    if (!this.isPicking) return;
    if (this.ignoreNextClick) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (this.isOwnElement(e.target)) return;

    const el = this.resolveTargetElementAtPoint(e.clientX, e.clientY);
    if (!el) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    this.selectPickedElement(el, { clientX: e.clientX, clientY: e.clientY });
  };

  private selectPickedElement(el: Element, point: { clientX: number; clientY: number }): void {
    const target = buildElementTarget(el, point);
    this.stopPicking();
    this.pickedElementTrail = [el];
    this.pickedElementIndex = 0;
    this.showHighlight(el, true);
    this.composerTarget = target;
    this.isOpen = true;
    void this.resolveCurrentUser().then(() => this.render());
    this.render();
  }

  private nudgeToParent(): void {
    const current = this.pickedElementTrail[this.pickedElementIndex];
    const parent = current?.parentElement;
    if (!parent || parent === document.body || parent === document.documentElement) return;
    if (this.isOwnElement(parent)) return;

    this.pickedElementTrail = this.pickedElementTrail.slice(0, this.pickedElementIndex + 1);
    this.pickedElementTrail.push(parent);
    this.pickedElementIndex += 1;
    this.composerTarget = buildElementTarget(parent);
    this.showHighlight(parent, true);
    this.render();
  }

  private nudgeToChild(): void {
    if (this.pickedElementIndex <= 0) return;
    this.pickedElementIndex -= 1;
    const child = this.pickedElementTrail[this.pickedElementIndex];
    if (!child) return;
    this.composerTarget = buildElementTarget(child);
    this.showHighlight(child, true);
    this.render();
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      if (this.isPicking) {
        this.stopPicking();
      } else if (this.isOpen) {
        this.close();
      }
      return;
    }

    if (
      this.config?.enableShortcut !== false &&
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "c" &&
      !isEditableTarget(e.target)
    ) {
      e.preventDefault();
      if (this.isPicking) {
        this.stopPicking();
      } else {
        this.startPicking();
      }
    }
  };

  private handleRouteChange = (): void => {
    this.currentPagePath = this.computePagePath();
    this.activeCommentId = null;
    this.connectLiveEvents();
    void this.refresh();
  };

  private schedulePinSync = (): void => {
    if (this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      this.syncPins();
    });
  };

  private getFilteredComments(): Comment[] {
    if (this.filterTab === "all") return this.comments;
    return this.comments.filter((c) => c.status === this.filterTab);
  }

  private syncPins(): void {
    this.pinsLayerEl.replaceChildren();
    if (!this.showPins) return;

    const visible = this.getFilteredComments().filter(
      (c): c is Comment & { target: ElementTarget } => c.target.mode === "element",
    );

    visible.forEach((comment, index) => {
      const el = findElementForTarget(comment.target);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      if (
        rect.bottom < -40 ||
        rect.top > window.innerHeight + 40 ||
        rect.right < -40 ||
        rect.left > window.innerWidth + 40
      ) {
        return;
      }

      const rel = comment.target.relativePosition ?? { xRatio: 0.9, yRatio: 0.15 };
      const x = rect.left + rect.width * rel.xRatio;
      const y = rect.top + rect.height * rel.yRatio;

      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "sn-pin";
      pin.dataset.status = comment.status;
      pin.dataset.active = String(this.activeCommentId === comment.id);
      pin.style.left = `${x}px`;
      pin.style.top = `${y}px`;
      pin.textContent = String(index + 1);
      pin.title = `${authorDisplayName(comment.author)}: ${comment.body}`;
      pin.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.activeCommentId = comment.id;
        this.isOpen = true;
        this.showHighlight(el, true);
        this.render();
      });

      this.pinsLayerEl.appendChild(pin);
    });
  }

  private focusCommentElement(comment: Comment): void {
    this.activeCommentId = comment.id;
    if (comment.target.mode === "element") {
      const el = findElementForTarget(comment.target);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        window.setTimeout(() => {
          this.showHighlight(el, true);
          this.syncPins();
        }, 240);
      }
    }
    this.render();
  }

  private async attachImageFiles(files: Iterable<Blob>): Promise<void> {
    this.errorMessage = null;
    for (const blob of files) {
      if (this.composerAttachments.length >= 2) {
        this.errorMessage = "Up to 2 image attachments per comment.";
        break;
      }
      try {
        const name = blob instanceof File ? blob.name : undefined;
        const compressed = await compressImageAttachment(blob, name);
        this.composerAttachments = [...this.composerAttachments, compressed];
      } catch (err) {
        this.errorMessage = err instanceof Error ? err.message : "Failed to attach image";
      }
    }
    this.render();
  }

  private async copyShareLink(comment: Comment): Promise<void> {
    const shareUrl = new URL(window.location.href);
    shareUrl.searchParams.set(DEEP_LINK_PARAM, comment.id.slice(0, 8));
    try {
      await navigator.clipboard.writeText(shareUrl.toString());
      this.copiedCommentId = comment.id;
      this.render();
      window.setTimeout(() => {
        if (this.copiedCommentId === comment.id) {
          this.copiedCommentId = null;
          this.render();
        }
      }, 1500);
    } catch {
      // Fallback: update URL bar so user can copy directly
      window.history.replaceState(null, "", shareUrl.toString());
    }
  }

  private async submitComment(body: string, guestNameInput?: string): Promise<void> {
    if (!this.client || !this.composerTarget || !body.trim() || this.submitting) return;
    this.submitting = true;
    this.errorMessage = null;
    this.render();

    try {
      const user = await this.resolveCurrentUser();
      const guestName = (guestNameInput ?? this.guestName).trim();
      if (guestName) {
        this.guestName = guestName;
        try {
          window.localStorage.setItem(GUEST_NAME_STORAGE_KEY, guestName);
        } catch {
          // Ignore storage errors in private mode
        }
      }

      const recentErrors =
        this.config?.captureDiagnostics !== false ? getRecentDiagnostics() : undefined;

      const environment: ClientContext = {
        url: window.location.href,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        deviceType: detectDeviceType(),
        userAgent: navigator.userAgent,
        ...(recentErrors?.length ? { recentErrors } : {}),
      };

      const author: Partial<CommentAuthor> | undefined = user
        ? user
        : guestName
          ? { name: guestName }
          : undefined;

      const metadata =
        typeof this.config?.metadata === "function"
          ? this.config.metadata()
          : this.config?.metadata;

      const created = await this.client.createComment({
        pageUrl: window.location.href,
        pagePath: this.computePagePath(),
        pageTitle: document.title || undefined,
        target: this.composerTarget,
        body: body.trim(),
        ...(author ? { author } : {}),
        environment,
        ...(this.composerAttachments.length > 0 ? { attachments: this.composerAttachments } : {}),
        ...(metadata ? { metadata } : {}),
      });

      if (!this.comments.some((c) => c.id === created.id)) {
        this.comments = [created, ...this.comments];
      }
      this.activeCommentId = created.id;
      this.clearComposer();
      if (this.filterTab === "resolved") {
        this.filterTab = "open";
      }
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : "Failed to submit comment";
    } finally {
      this.submitting = false;
      this.render();
      this.syncPins();
    }
  }

  private async toggleStatus(comment: Comment): Promise<void> {
    if (!this.client) return;
    const nextStatus: CommentStatus = comment.status === "open" ? "resolved" : "open";
    try {
      const updated = await this.client.updateComment(comment.id, { status: nextStatus });
      this.comments = this.comments.map((c) => (c.id === updated.id ? updated : c));
      this.render();
      this.syncPins();
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : "Failed to update comment";
      this.render();
    }
  }

  private async submitReply(commentId: string, body: string): Promise<void> {
    if (!this.client || !body.trim()) return;
    try {
      const user = await this.resolveCurrentUser();
      const author: Partial<CommentAuthor> | undefined = user
        ? user
        : this.guestName.trim()
          ? { name: this.guestName.trim() }
          : undefined;
      const { comment } = await this.client.addReply(commentId, {
        body: body.trim(),
        ...(author ? { author } : {}),
      });
      this.comments = this.comments.map((c) => (c.id === comment.id ? comment : c));
      this.replyOpenId = null;
      this.render();
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : "Failed to add reply";
      this.render();
    }
  }

  private render(): void {
    const openCount = this.comments.filter((c) => c.status === "open").length;

    if (this.isPicking) {
      this.pickBannerEl.style.display = "flex";
      this.pickBannerEl.replaceChildren();
      const text = document.createElement("span");
      text.textContent = isTouchPrimary()
        ? "Tap any element to comment"
        : "Click any element to comment (Esc to cancel)";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.stopPicking();
      });
      this.pickBannerEl.append(text, cancelBtn);
    } else {
      this.pickBannerEl.style.display = "none";
    }

    this.launcherEl.style.display = this.isPicking ? "none" : "flex";
    this.launcherEl.replaceChildren();

    const pickQuickBtn = document.createElement("button");
    pickQuickBtn.type = "button";
    pickQuickBtn.className = "sn-fab sn-fab-primary";
    pickQuickBtn.title = "Pick an element on this page (Alt+C)";
    pickQuickBtn.textContent = "+ Note";
    pickQuickBtn.addEventListener("click", () => this.startPicking());

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "sn-fab";
    openBtn.setAttribute("aria-expanded", String(this.isOpen));
    const labelSpan = document.createElement("span");
    labelSpan.textContent = this.isOpen ? "Close" : "Comments";
    openBtn.appendChild(labelSpan);
    if (openCount > 0 && !this.isOpen) {
      const badge = document.createElement("span");
      badge.className = "sn-badge";
      badge.textContent = String(openCount);
      openBtn.appendChild(badge);
    }
    openBtn.addEventListener("click", () => (this.isOpen ? this.close() : this.open()));
    this.launcherEl.append(pickQuickBtn, openBtn);

    this.backdropEl.dataset.open = String(this.isOpen);
    if (!this.isOpen) {
      this.panelEl.style.display = "none";
      return;
    }

    this.panelEl.style.display = "flex";
    this.panelEl.replaceChildren();

    const handle = document.createElement("div");
    handle.className = "sn-sheet-handle";

    const header = document.createElement("div");
    header.className = "sn-header";

    const title = document.createElement("div");
    title.className = "sn-title";
    title.textContent = "SiteNote";
    if (this.liveConnected) {
      const dot = document.createElement("span");
      dot.className = "sn-live-dot";
      dot.title = "Live updates connected";
      title.appendChild(dot);
    }
    const pathTag = document.createElement("span");
    pathTag.className = "sn-tag";
    pathTag.textContent = this.computePagePath();
    title.appendChild(pathTag);

    const headerActions = document.createElement("div");
    headerActions.className = "sn-header-actions";

    const pinsBtn = document.createElement("button");
    pinsBtn.type = "button";
    pinsBtn.className = "sn-icon-btn";
    pinsBtn.dataset.active = String(this.showPins);
    pinsBtn.title = "Toggle on-page element pins";
    pinsBtn.textContent = this.showPins ? "Pins On" : "Pins Off";
    pinsBtn.addEventListener("click", () => {
      this.showPins = !this.showPins;
      this.render();
      this.syncPins();
    });

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "sn-icon-btn";
    refreshBtn.title = "Refresh comments";
    refreshBtn.textContent = "↻";
    refreshBtn.addEventListener("click", () => void this.refresh());

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "sn-icon-btn";
    closeBtn.title = "Close panel";
    closeBtn.textContent = "✕";
    closeBtn.addEventListener("click", () => this.close());

    headerActions.append(pinsBtn, refreshBtn, closeBtn);
    header.append(title, headerActions);

    const toolbar = document.createElement("div");
    toolbar.className = "sn-toolbar";

    const actionGroup = document.createElement("div");
    actionGroup.className = "sn-action-group";

    const pickBtn = document.createElement("button");
    pickBtn.type = "button";
    pickBtn.className = "sn-btn sn-btn-primary";
    pickBtn.textContent = "Pick Element";
    pickBtn.addEventListener("click", () => this.startPicking());

    const pageCommentBtn = document.createElement("button");
    pageCommentBtn.type = "button";
    pageCommentBtn.className = "sn-btn";
    pageCommentBtn.textContent = "+ Page Note";
    pageCommentBtn.addEventListener("click", () => {
      this.clearComposer();
      this.composerTarget = {
        mode: "page",
        scrollPosition: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      };
      this.render();
    });

    actionGroup.append(pickBtn, pageCommentBtn);

    const tabs = document.createElement("div");
    tabs.className = "sn-tabs";
    for (const tab of ["open", "resolved", "all"] as const) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sn-tab";
      btn.dataset.active = String(this.filterTab === tab);
      btn.textContent = tab[0].toUpperCase() + tab.slice(1);
      btn.addEventListener("click", () => {
        this.filterTab = tab;
        this.render();
        this.syncPins();
      });
      tabs.appendChild(btn);
    }

    toolbar.append(actionGroup, tabs);
    this.panelEl.append(handle, header, toolbar);

    if (this.composerTarget) {
      this.panelEl.appendChild(this.renderComposer(this.composerTarget));
    }

    const bodyEl = document.createElement("div");
    bodyEl.className = "sn-body";

    if (this.errorMessage) {
      const errEl = document.createElement("div");
      errEl.className = "sn-error";
      errEl.textContent = this.errorMessage;
      bodyEl.appendChild(errEl);
    }

    if (this.loading && this.comments.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sn-empty";
      empty.textContent = "Loading comments…";
      bodyEl.appendChild(empty);
    } else {
      const list = this.getFilteredComments();
      if (list.length === 0) {
        const empty = document.createElement("div");
        empty.className = "sn-empty";
        empty.textContent =
          this.filterTab === "open"
            ? "No open comments on this page yet. Tap “Pick Element” (Alt+C) or “+ Page Note” to leave feedback."
            : "No comments match this filter.";
        bodyEl.appendChild(empty);
      } else {
        for (const comment of list) {
          bodyEl.appendChild(this.renderCommentCard(comment));
        }
      }
    }

    this.panelEl.appendChild(bodyEl);
  }

  private renderComposer(target: CommentTarget): HTMLElement {
    const form = document.createElement("form");
    form.className = "sn-composer";

    const chip = document.createElement("div");
    chip.className = "sn-target-chip";
    const chipCode = document.createElement("code");
    chipCode.textContent =
      target.mode === "element"
        ? `<${target.tagName}> ${target.selector}`
        : "Page-level comment";

    const nudgeGroup = document.createElement("div");
    nudgeGroup.className = "sn-nudge-group";

    if (target.mode === "element" && this.pickedElementIndex >= 0) {
      const curEl = this.pickedElementTrail[this.pickedElementIndex];
      const hasParent =
        curEl?.parentElement &&
        curEl.parentElement !== document.body &&
        curEl.parentElement !== document.documentElement;
      if (hasParent) {
        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "sn-nudge-btn";
        upBtn.title = "Select parent element";
        upBtn.textContent = "↑ Parent";
        upBtn.addEventListener("click", () => this.nudgeToParent());
        nudgeGroup.appendChild(upBtn);
      }
      if (this.pickedElementIndex > 0) {
        const downBtn = document.createElement("button");
        downBtn.type = "button";
        downBtn.className = "sn-nudge-btn";
        downBtn.title = "Return to inner element";
        downBtn.textContent = "↓";
        downBtn.addEventListener("click", () => this.nudgeToChild());
        nudgeGroup.appendChild(downBtn);
      }
    }

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "sn-link-btn";
    clearBtn.textContent = "Cancel";
    clearBtn.addEventListener("click", () => {
      this.clearComposer();
      this.render();
    });
    nudgeGroup.appendChild(clearBtn);
    chip.append(chipCode, nudgeGroup);

    const textarea = document.createElement("textarea");
    textarea.className = "sn-textarea";
    textarea.placeholder =
      target.mode === "element"
        ? "What should change? (Paste a screenshot or click + Image)"
        : "Leave a note about this page… (Paste a screenshot or click + Image)";
    textarea.value = this.composerDraft;
    textarea.required = true;
    textarea.disabled = this.submitting;
    textarea.addEventListener("input", () => {
      this.composerDraft = textarea.value;
    });

    textarea.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const images: Blob[] = [];
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) images.push(file);
        }
      }
      if (images.length > 0) {
        e.preventDefault();
        void this.attachImageFiles(images);
      }
    });

    let nameInput: HTMLInputElement | null = null;
    if (!this.resolvedUser && this.config?.allowAnonymous !== false) {
      nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.className = "sn-input";
      nameInput.placeholder = "Your name (optional — leave blank for anonymous)";
      nameInput.value = this.guestName;
      nameInput.disabled = this.submitting;
    }

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/png,image/jpeg,image/webp,image/gif";
    fileInput.style.display = "none";
    fileInput.addEventListener("change", () => {
      if (fileInput.files && fileInput.files.length > 0) {
        void this.attachImageFiles(Array.from(fileInput.files));
        fileInput.value = "";
      }
    });

    const footer = document.createElement("div");
    footer.className = "sn-composer-footer";

    const leftGroup = document.createElement("div");
    leftGroup.className = "sn-composer-left";

    const attachBtn = document.createElement("button");
    attachBtn.type = "button";
    attachBtn.className = "sn-btn sn-btn-sm";
    attachBtn.textContent = "+ Image";
    attachBtn.disabled = this.submitting || this.composerAttachments.length >= 2;
    attachBtn.addEventListener("click", () => fileInput.click());

    const authorPill = document.createElement("span");
    authorPill.className = "sn-author-pill";
    if (this.resolvedUser) {
      authorPill.textContent = `${this.resolvedUser.name || this.resolvedUser.email || this.resolvedUser.id || "Signed in"}`;
    } else {
      authorPill.textContent = "Guest / anonymous";
    }

    leftGroup.append(attachBtn, authorPill);

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "sn-btn sn-btn-primary";
    submitBtn.textContent = this.submitting ? "Posting…" : "Post Comment";
    submitBtn.disabled = this.submitting;

    footer.append(leftGroup, submitBtn);

    textarea.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void this.submitComment(textarea.value, nameInput?.value);
      }
    });

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.submitComment(textarea.value, nameInput?.value);
    });

    form.append(chip, textarea, fileInput);

    if (this.composerAttachments.length > 0) {
      const strip = document.createElement("div");
      strip.className = "sn-attachments-row";
      this.composerAttachments.forEach((att, idx) => {
        const wrap = document.createElement("div");
        wrap.className = "sn-thumb-wrap";
        const img = document.createElement("img");
        img.src = att.dataUrl;
        img.alt = att.name || "Attachment";
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "sn-thumb-remove";
        rm.title = "Remove image";
        rm.textContent = "✕";
        rm.addEventListener("click", () => {
          this.composerAttachments = this.composerAttachments.filter((_, i) => i !== idx);
          this.render();
        });
        wrap.append(img, rm);
        strip.appendChild(wrap);
      });
      form.appendChild(strip);
    }

    if (nameInput) form.appendChild(nameInput);
    form.appendChild(footer);

    window.setTimeout(() => textarea.focus(), 30);
    return form;
  }

  private renderCommentCard(comment: Comment): HTMLElement {
    const card = document.createElement("article");
    card.className = "sn-card";
    card.dataset.active = String(this.activeCommentId === comment.id);

    const top = document.createElement("div");
    top.className = "sn-card-top";

    const authorWrap = document.createElement("div");
    authorWrap.className = "sn-card-author";
    const nameEl = document.createElement("span");
    nameEl.textContent = authorDisplayName(comment.author);
    authorWrap.appendChild(nameEl);

    if (comment.author.kind === "authenticated") {
      const authTag = document.createElement("span");
      authTag.className = "sn-tag sn-tag-auth";
      authTag.textContent = "verified";
      authorWrap.appendChild(authTag);
    }
    if (comment.status === "resolved") {
      const resTag = document.createElement("span");
      resTag.className = "sn-tag sn-tag-resolved";
      resTag.textContent = "resolved";
      authorWrap.appendChild(resTag);
    }

    const timeEl = document.createElement("span");
    timeEl.className = "sn-card-time";
    timeEl.textContent = formatRelativeTime(comment.createdAt);

    top.append(authorWrap, timeEl);
    card.appendChild(top);

    if (comment.target.mode === "element") {
      const targetRow = document.createElement("div");
      targetRow.className = "sn-card-target-row";

      const targetEl = findElementForTarget(comment.target);
      const targetBtn = document.createElement("button");
      targetBtn.type = "button";
      targetBtn.className = "sn-card-target";
      targetBtn.textContent = `⌖ <${comment.target.tagName}> ${comment.target.selector}`;
      targetBtn.title = targetEl
        ? "Scroll to and highlight target element"
        : "Target element is currently not present on this page";
      targetBtn.addEventListener("click", () => this.focusCommentElement(comment));
      targetRow.appendChild(targetBtn);

      if (!targetEl) {
        const orphanTag = document.createElement("span");
        orphanTag.className = "sn-tag sn-tag-warn";
        orphanTag.textContent = "Element not found";
        targetRow.appendChild(orphanTag);
      }

      card.appendChild(targetRow);
    } else {
      const pageTag = document.createElement("span");
      pageTag.className = "sn-tag";
      pageTag.textContent = "Whole page";
      pageTag.style.alignSelf = "flex-start";
      card.appendChild(pageTag);
    }

    const body = document.createElement("div");
    body.className = "sn-card-body";
    body.textContent = comment.body;
    card.appendChild(body);

    if (comment.attachments && comment.attachments.length > 0) {
      const gallery = document.createElement("div");
      gallery.className = "sn-card-attachments";
      for (const att of comment.attachments) {
        const link = document.createElement("a");
        link.href = att.dataUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.title = att.name || "Open attachment";
        const img = document.createElement("img");
        img.src = att.dataUrl;
        img.alt = att.name || "Comment attachment";
        link.appendChild(img);
        gallery.appendChild(link);
      }
      card.appendChild(gallery);
    }

    if (comment.replies.length > 0) {
      const repliesEl = document.createElement("div");
      repliesEl.className = "sn-replies";
      for (const r of comment.replies) {
        const replyItem = document.createElement("div");
        replyItem.className = "sn-reply";
        const meta = document.createElement("div");
        meta.className = "sn-reply-meta";
        meta.textContent = `${authorDisplayName(r.author)} · ${formatRelativeTime(r.createdAt)}`;
        const rBody = document.createElement("div");
        rBody.textContent = r.body;
        replyItem.append(meta, rBody);
        repliesEl.appendChild(replyItem);
      }
      card.appendChild(repliesEl);
    }

    if (this.replyOpenId === comment.id) {
      const replyForm = document.createElement("form");
      replyForm.className = "sn-reply-form";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "sn-input";
      input.placeholder = "Write a reply…";
      input.required = true;
      const sendBtn = document.createElement("button");
      sendBtn.type = "submit";
      sendBtn.className = "sn-btn sn-btn-primary sn-btn-sm";
      sendBtn.textContent = "Send";
      replyForm.append(input, sendBtn);
      replyForm.addEventListener("submit", (e) => {
        e.preventDefault();
        void this.submitReply(comment.id, input.value);
      });
      card.appendChild(replyForm);
      window.setTimeout(() => input.focus(), 20);
    }

    const actions = document.createElement("div");
    actions.className = "sn-card-actions";

    const replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.className = "sn-link-btn";
    replyBtn.textContent = this.replyOpenId === comment.id ? "Cancel reply" : "Reply";
    replyBtn.addEventListener("click", () => {
      this.replyOpenId = this.replyOpenId === comment.id ? null : comment.id;
      this.render();
    });

    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "sn-link-btn";
    resolveBtn.textContent = comment.status === "open" ? "Resolve" : "Reopen";
    resolveBtn.addEventListener("click", () => void this.toggleStatus(comment));

    const shareBtn = document.createElement("button");
    shareBtn.type = "button";
    shareBtn.className = "sn-link-btn";
    shareBtn.textContent = this.copiedCommentId === comment.id ? "Copied!" : "Copy link";
    shareBtn.addEventListener("click", () => void this.copyShareLink(comment));

    actions.append(replyBtn, resolveBtn, shareBtn);
    card.appendChild(actions);

    return card;
  }
}

export const SITENOTE_TAG = "sitenote-widget";

export function registerSiteNoteElement(): void {
  if (typeof customElements !== "undefined" && !customElements.get(SITENOTE_TAG)) {
    customElements.define(SITENOTE_TAG, SiteNoteWidgetElement);
  }
}
