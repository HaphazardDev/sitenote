import type {
  ClientContext,
  Comment,
  CommentAuthor,
  CommentStatus,
  CommentTarget,
  DeviceType,
  ElementTarget,
} from "../core/index.js";
import { SiteNoteClient, type SiteNoteClientConfig, type UserProvider } from "./client.js";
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
  /** Optional custom metadata attached to every submitted comment. */
  metadata?: Record<string, unknown> | (() => Record<string, unknown>);
}

type FilterTab = "open" | "resolved" | "all";

const GUEST_NAME_STORAGE_KEY = "sitenote:guestName";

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
  private filterTab: FilterTab = "open";
  private activeCommentId: string | null = null;
  private composerTarget: CommentTarget | null = null;
  private replyOpenId: string | null = null;
  private loading = false;
  private submitting = false;
  private errorMessage: string | null = null;
  private resolvedUser: Partial<CommentAuthor> | null = null;
  private currentPagePath = "";
  private guestName = "";

  private overlayEl!: HTMLDivElement;
  private highlightEl!: HTMLDivElement;
  private highlightLabelEl!: HTMLDivElement;
  private pinsLayerEl!: HTMLDivElement;
  private pickBannerEl!: HTMLDivElement;
  private backdropEl!: HTMLDivElement;
  private panelEl!: HTMLDivElement;
  private launcherEl!: HTMLDivElement;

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

    this.navIntervalId = window.setInterval(() => {
      const nextKey = this.computePagePath();
      if (nextKey !== this.currentPagePath) {
        this.handleRouteChange();
      }
    }, 1000);
  }

  disconnectedCallback(): void {
    this.stopPicking();
    window.removeEventListener("scroll", this.schedulePinSync, true);
    window.removeEventListener("resize", this.schedulePinSync);
    window.removeEventListener("popstate", this.handleRouteChange);
    window.removeEventListener("hashchange", this.handleRouteChange);
    window.removeEventListener("keydown", this.handleKeyDown);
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
      ...config,
    };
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
    void this.refresh();
  }

  open(): void {
    this.isOpen = true;
    this.stopPicking();
    void this.resolveCurrentUser();
    this.render();
  }

  close(): void {
    this.isOpen = false;
    this.composerTarget = null;
    this.replyOpenId = null;
    this.render();
  }

  startPicking(): void {
    if (this.isPicking) return;
    this.isPicking = true;
    this.isOpen = false;
    this.composerTarget = null;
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
    this.showHighlight(el, true);
    this.composerTarget = target;
    this.isOpen = true;
    void this.resolveCurrentUser().then(() => this.render());
    this.render();
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      if (this.isPicking) {
        this.stopPicking();
      } else if (this.isOpen) {
        this.close();
      }
    }
  };

  private handleRouteChange = (): void => {
    this.currentPagePath = this.computePagePath();
    this.activeCommentId = null;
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

      const environment: ClientContext = {
        url: window.location.href,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        deviceType: detectDeviceType(),
        userAgent: navigator.userAgent,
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
        ...(metadata ? { metadata } : {}),
      });

      this.comments = [created, ...this.comments];
      this.activeCommentId = created.id;
      this.composerTarget = null;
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
    pickQuickBtn.title = "Pick an element on this page to comment on";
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
            ? "No open comments on this page yet. Tap “Pick Element” or “+ Page Note” to leave feedback."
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
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "sn-link-btn";
    clearBtn.textContent = "Cancel";
    clearBtn.addEventListener("click", () => {
      this.composerTarget = null;
      this.render();
    });
    chip.append(chipCode, clearBtn);

    const textarea = document.createElement("textarea");
    textarea.className = "sn-textarea";
    textarea.placeholder =
      target.mode === "element"
        ? "What should change on this element?"
        : "Leave a note about this page…";
    textarea.required = true;
    textarea.disabled = this.submitting;

    let nameInput: HTMLInputElement | null = null;
    if (!this.resolvedUser && this.config?.allowAnonymous !== false) {
      nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.className = "sn-input";
      nameInput.placeholder = "Your name (optional — leave blank for anonymous)";
      nameInput.value = this.guestName;
      nameInput.disabled = this.submitting;
    }

    const footer = document.createElement("div");
    footer.className = "sn-composer-footer";

    const authorPill = document.createElement("span");
    authorPill.className = "sn-author-pill";
    if (this.resolvedUser) {
      authorPill.textContent = `Signed in as ${this.resolvedUser.name || this.resolvedUser.email || this.resolvedUser.id || "User"}`;
    } else {
      authorPill.textContent = "Posting as guest / anonymous";
    }

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "sn-btn sn-btn-primary";
    submitBtn.textContent = this.submitting ? "Posting…" : "Post Comment";
    submitBtn.disabled = this.submitting;

    footer.append(authorPill, submitBtn);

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

    form.append(chip, textarea);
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
      const targetBtn = document.createElement("button");
      targetBtn.type = "button";
      targetBtn.className = "sn-card-target";
      targetBtn.textContent = `⌖ <${comment.target.tagName}> ${comment.target.selector}`;
      targetBtn.title = "Scroll to and highlight target element";
      targetBtn.addEventListener("click", () => this.focusCommentElement(comment));
      card.appendChild(targetBtn);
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

    actions.append(replyBtn, resolveBtn);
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
