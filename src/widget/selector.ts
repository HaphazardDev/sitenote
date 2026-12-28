import type { ElementTarget, SourceHint } from "../core/index.js";

const TEST_ID_ATTRS = ["data-testid", "data-test", "data-cy", "data-qa"];
const DYNAMIC_ID_RE = /^(?:[0-9a-f]{8,}|:r[0-9a-z]+:|ember\d+|react-select-\d+|mui-\d+)$/i;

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
  const html = clone.outerHTML;
  return html.length > 240 ? `${html.slice(0, 239)}…` : html;
}

function extractSourceHint(el: Element): SourceHint | undefined {
  let current: Element | null = el;
  let hops = 0;
  while (current && hops < 5) {
    const component =
      current.getAttribute("data-component") ?? current.getAttribute("data-sitenote-component");
    const file = current.getAttribute("data-source-file") ?? current.getAttribute("data-file");
    const lineRaw = current.getAttribute("data-source-line") ?? current.getAttribute("data-line");
    const line = lineRaw ? Number(lineRaw) : undefined;
    if (component || file) {
      return {
        ...(component ? { component } : {}),
        ...(file ? { file } : {}),
        ...(line && Number.isFinite(line) ? { line } : {}),
      };
    }
    current = current.parentElement;
    hops += 1;
  }
  return undefined;
}

export function buildElementTarget(
  el: Element,
  clickPoint?: { clientX: number; clientY: number },
): ElementTarget {
  const rect = el.getBoundingClientRect();
  const primary = buildSemanticSelector(el);
  const nthPath = buildNthChildPath(el);
  const fallbackSelectors = nthPath !== primary ? [nthPath] : [];

  const textRaw = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const textSnippet = textRaw ? (textRaw.length > 140 ? `${textRaw.slice(0, 139)}…` : textRaw) : undefined;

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

export function findElementForTarget(target: ElementTarget): Element | null {
  const candidates = [target.selector, ...(target.fallbackSelectors ?? [])];
  for (const selector of candidates) {
    try {
      const found = document.querySelector(selector);
      if (found && found.tagName.toLowerCase() !== "sitenote-widget") {
        return found;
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
