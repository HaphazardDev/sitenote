import { stripSensitiveUrlParams, type ElementTarget, type SourceHint } from "../core/index.js";

const TEST_ID_ATTRS = ["data-testid", "data-test", "data-cy", "data-qa"];
const DYNAMIC_ID_RE = /^(?:[0-9a-f]{8,}|:r[0-9a-z]+:|ember\d+|react-select-\d+|mui-\d+)$/i;
const SENSITIVE_ATTR_RE =
  /^(?:value|srcdoc|on[a-z]+|data-.*(?:token|secret|key|auth|pass|email|phone|ssn|user|session).*)$/i;

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/([^\w-])/g, "\\$1");
}

function isUnique(selector: string, el: Element): boolean {
  try {
    const matches = document.querySelectorAll(selector);
    return matches.length === 1 && matches[0] === el;
  } catch {
    return false;
  }
}

function getStableClasses(el: Element): string[] {
  return Array.from(el.classList).filter((cls) => {
    if (!cls || cls.length > 48) return false;
    if (/^(?:css-|sc-|jsx-|_|hover:|focus:|active:)/.test(cls)) return false;
    if (/[[\]/:!]/.test(cls)) return false;
    return true;
  });
}

function buildNthChildPath(el: Element): string {
  const parts: string[] = [];
  let current: Element | null = el;
  while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
    const tag = current.tagName.toLowerCase();
    const parentEl: Element | null = current.parentElement;
    if (!parentEl) {
      parts.unshift(tag);
      break;
    }
    const siblings = Array.from(parentEl.children);
    const index = siblings.indexOf(current) + 1;
    parts.unshift(siblings.length > 1 ? `${tag}:nth-child(${index})` : tag);
    current = parentEl;
  }
  return parts.join(" > ");
}

function buildSemanticSelector(el: Element): string {
  for (const attr of TEST_ID_ATTRS) {
    const val = el.getAttribute(attr);
    if (val) {
      const candidate = `[${attr}="${cssEscape(val)}"]`;
      if (isUnique(candidate, el)) return candidate;
    }
  }

  if (el.id && !DYNAMIC_ID_RE.test(el.id)) {
    const candidate = `#${cssEscape(el.id)}`;
    if (isUnique(candidate, el)) return candidate;
  }

  const tag = el.tagName.toLowerCase();
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel) {
    const candidate = `${tag}[aria-label="${cssEscape(ariaLabel)}"]`;
    if (isUnique(candidate, el)) return candidate;
  }
  const nameAttr = el.getAttribute("name");
  if (nameAttr) {
    const candidate = `${tag}[name="${cssEscape(nameAttr)}"]`;
    if (isUnique(candidate, el)) return candidate;
  }

  const segments: string[] = [];
  let current: Element | null = el;
  let depth = 0;

  while (current && current !== document.body && current !== document.documentElement && depth < 6) {
    const curTag = current.tagName.toLowerCase();

    if (depth > 0) {
      for (const attr of TEST_ID_ATTRS) {
        const val = current.getAttribute(attr);
        if (val) {
          const anchor = `[${attr}="${cssEscape(val)}"]`;
          const candidate = `${anchor} > ${segments.join(" > ")}`;
          if (isUnique(candidate, el)) return candidate;
        }
      }
      if (current.id && !DYNAMIC_ID_RE.test(current.id)) {
        const anchor = `#${cssEscape(current.id)}`;
        const candidate = `${anchor} > ${segments.join(" > ")}`;
        if (isUnique(candidate, el)) return candidate;
      }
    }

    const classes = getStableClasses(current).slice(0, 2);
    let seg = classes.length > 0 ? `${curTag}.${classes.map(cssEscape).join(".")}` : curTag;

    const parent: Element | null = current.parentElement;
    if (parent) {
      const sameTagSiblings = Array.from(parent.children).filter(
        (child) => child.tagName === current!.tagName,
      );
      if (sameTagSiblings.length > 1) {
        const idx = sameTagSiblings.indexOf(current) + 1;
        seg = `${seg}:nth-of-type(${idx})`;
      }
    }

    segments.unshift(seg);
    const candidate = segments.join(" > ");
    if (isUnique(candidate, el)) return candidate;

    current = parent;
    depth += 1;
  }

  return buildNthChildPath(el);
}

function extractOpeningTagSnippet(el: Element): string {
  const clone = el.cloneNode(false) as Element;
  for (const attr of Array.from(clone.attributes)) {
    if (SENSITIVE_ATTR_RE.test(attr.name)) {
      clone.removeAttribute(attr.name);
      continue;
    }
    if ((attr.name === "href" || attr.name === "src" || attr.name === "action") && attr.value) {
      clone.setAttribute(attr.name, stripSensitiveUrlParams(attr.value));
    }
  }
  const html = clone.outerHTML;
  return html.length > 240 ? `${html.slice(0, 239)}…` : html;
}

interface ReactFiberLike {
  type?: unknown;
  return?: ReactFiberLike | null;
  _debugSource?: { fileName?: string; lineNumber?: number };
  _debugOwner?: ReactFiberLike | null;
}

function extractReactSourceHint(el: Element): SourceHint | undefined {
  const record = el as unknown as Record<string, unknown>;
  const fiberKey = Object.keys(record).find(
    (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"),
  );
  if (!fiberKey) return undefined;

  let fiber = record[fiberKey] as ReactFiberLike | null | undefined;
  let component: string | undefined;
  let file: string | undefined;
  let line: number | undefined;

  for (let steps = 0; fiber && steps < 20; steps += 1) {
    if (!file && fiber._debugSource?.fileName) {
      file = fiber._debugSource.fileName;
      line = fiber._debugSource.lineNumber;
    }
    if (!component && fiber.type && typeof fiber.type !== "string") {
      const t = fiber.type as {
        displayName?: string;
        name?: string;
        render?: { displayName?: string; name?: string };
        type?: { displayName?: string; name?: string };
      };
      const candidate =
        t.displayName ||
        t.name ||
        t.render?.displayName ||
        t.render?.name ||
        t.type?.displayName ||
        t.type?.name;
      if (candidate && !candidate.startsWith("_") && candidate !== "Anonymous") {
        component = candidate;
      }
    }
    if (component && file) break;
    fiber = fiber.return;
  }

  if (!component && !file) return undefined;
  return {
    framework: "react",
    ...(component ? { component } : {}),
    ...(file ? { file } : {}),
    ...(typeof line === "number" ? { line } : {}),
  };
}

function extractVueSourceHint(el: Element): SourceHint | undefined {
  const record = el as unknown as Record<string, unknown>;
  const instance = record.__vueParentComponent as
    | { type?: { name?: string; __name?: string; __file?: string } }
    | undefined;
  if (!instance?.type) return undefined;
  const component = instance.type.name || instance.type.__name;
  const file = instance.type.__file;
  if (!component && !file) return undefined;
  return {
    framework: "vue",
    ...(component ? { component } : {}),
    ...(file ? { file } : {}),
  };
}

function extractSvelteSourceHint(el: Element): SourceHint | undefined {
  const record = el as unknown as Record<string, unknown>;
  const meta = record.__svelte_meta as
    | { loc?: { file?: string; line?: number } }
    | undefined;
  if (!meta?.loc?.file) return undefined;
  return {
    framework: "svelte",
    file: meta.loc.file,
    ...(typeof meta.loc.line === "number" ? { line: meta.loc.line } : {}),
  };
}

function extractSourceHint(el: Element): SourceHint | undefined {
  let current: Element | null = el;
  for (let hops = 0; current && hops < 5; hops += 1) {
    const component =
      current.getAttribute("data-component") ?? current.getAttribute("data-sitenote-component");
    const file = current.getAttribute("data-source-file") ?? current.getAttribute("data-file");
    const lineRaw = current.getAttribute("data-source-line") ?? current.getAttribute("data-line");
    const line = lineRaw ? Number(lineRaw) : undefined;
    if (component || file) {
      return {
        framework: "attribute",
        ...(component ? { component } : {}),
        ...(file ? { file } : {}),
        ...(line && Number.isFinite(line) ? { line } : {}),
      };
    }
    current = current.parentElement;
  }

  return (
    extractReactSourceHint(el) ??
    extractVueSourceHint(el) ??
    extractSvelteSourceHint(el)
  );
}

function getSafeTextSnippet(el: Element): string | undefined {
  // Never scrape input/textarea/password values into textSnippet
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    return el.getAttribute("placeholder") || undefined;
  }
  const textRaw = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  if (!textRaw) return undefined;
  return textRaw.length > 140 ? `${textRaw.slice(0, 139)}…` : textRaw;
}

export function buildElementTarget(
  el: Element,
  clickPoint?: { clientX: number; clientY: number },
): ElementTarget {
  const rect = el.getBoundingClientRect();
  const primary = buildSemanticSelector(el);
  const nthPath = buildNthChildPath(el);
  const fallbackSelectors = nthPath !== primary ? [nthPath] : [];

  const textSnippet = getSafeTextSnippet(el);
  const dataTestId =
    el.getAttribute("data-testid") ??
    el.getAttribute("data-test") ??
    el.getAttribute("data-cy") ??
    undefined;

  const ariaLabel = el.getAttribute("aria-label") ?? undefined;
  const role = el.getAttribute("role") ?? undefined;

  let relativePosition: { xRatio: number; yRatio: number } = { xRatio: 0.5, yRatio: 0.5 };
  if (clickPoint && rect.width > 0 && rect.height > 0) {
    relativePosition = {
      xRatio: Math.max(0, Math.min(1, (clickPoint.clientX - rect.left) / rect.width)),
      yRatio: Math.max(0, Math.min(1, (clickPoint.clientY - rect.top) / rect.height)),
    };
  }

  const sourceHint = extractSourceHint(el);

  return {
    mode: "element",
    selector: primary,
    ...(fallbackSelectors.length > 0 ? { fallbackSelectors } : {}),
    tagName: el.tagName.toLowerCase(),
    ...(textSnippet ? { textSnippet } : {}),
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(role ? { role } : {}),
    ...(dataTestId ? { dataTestId } : {}),
    outerHtmlSnippet: extractOpeningTagSnippet(el),
    boundingBox: {
      x: Math.round(rect.left + window.scrollX),
      y: Math.round(rect.top + window.scrollY),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    relativePosition,
    ...(sourceHint ? { sourceHint } : {}),
  };
}

function isConfidentMatch(el: Element, target: ElementTarget): boolean {
  if (el.tagName.toLowerCase() === "sitenote-widget") return false;
  if (el.tagName.toLowerCase() !== target.tagName.toLowerCase()) return false;
  if (target.dataTestId) {
    const actual =
      el.getAttribute("data-testid") ??
      el.getAttribute("data-test") ??
      el.getAttribute("data-cy") ??
      el.getAttribute("data-qa");
    if (actual !== target.dataTestId) return false;
  }
  if (target.ariaLabel) {
    if (el.getAttribute("aria-label") !== target.ariaLabel) return false;
  }
  return true;
}

export function findElementForTarget(target: ElementTarget): Element | null {
  const candidates = [target.selector, ...(target.fallbackSelectors ?? [])];
  for (const selector of candidates) {
    try {
      const matches = Array.from(document.querySelectorAll(selector)).filter((el) =>
        isConfidentMatch(el, target),
      );
      if (matches.length === 1) {
        return matches[0];
      }
    } catch {
      // Ignore invalid selector and try fallback
    }
  }
  return null;
}

export function describeElementCompact(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const testId = el.getAttribute("data-testid");
  if (testId) return `${tag}[data-testid="${testId}"]`;
  if (el.id && !DYNAMIC_ID_RE.test(el.id)) return `${tag}#${el.id}`;
  const cls = getStableClasses(el).slice(0, 2);
  return cls.length ? `${tag}.${cls.join(".")}` : tag;
}
