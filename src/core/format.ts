import type { Comment, CommentAuthor } from "./types.js";

export function formatAuthor(author: CommentAuthor): string {
  if (author.kind === "authenticated") {
    const label = author.name || author.email || author.id || "Authenticated User";
    return author.email && author.name ? `${author.name} <${author.email}>` : label;
  }
  if (author.kind === "guest") {
    const label = author.name || author.email || "Guest";
    return author.email && author.name ? `${author.name} <${author.email}> (guest)` : `${label} (guest)`;
  }
  return "Anonymous";
}

/**
 * Formats a single comment into concise, high-signal Markdown tailored for AI coding agents.
 */
export function formatCommentForAgent(comment: Comment): string {
  const lines: string[] = [];
  const statusTag = comment.status === "open" ? "OPEN" : "RESOLVED";
  lines.push(`### [${statusTag}] ${comment.id}`);
  lines.push(`- **Page**: \`${comment.pagePath}\` (${comment.pageUrl})`);
  lines.push(`- **Author**: ${formatAuthor(comment.author)} · ${comment.createdAt}`);

  if (comment.environment) {
    const { viewport, deviceType } = comment.environment;
    lines.push(`- **Viewport**: ${viewport.width}x${viewport.height} (${deviceType})`);
  }

  if (comment.target.mode === "element") {
    lines.push(`- **Target**: Element \`<${comment.target.tagName}>\` (\`${comment.target.selector}\`)`);
    if (comment.target.dataTestId) {
      lines.push(`- **data-testid**: \`${comment.target.dataTestId}\``);
    }
    if (comment.target.ariaLabel) {
      lines.push(`- **aria-label**: ${comment.target.ariaLabel}`);
    }
    if (comment.target.textSnippet) {
      lines.push(`- **Element text**: "${comment.target.textSnippet}"`);
    }
    if (comment.target.outerHtmlSnippet) {
      lines.push(`- **HTML snippet**: \`${comment.target.outerHtmlSnippet}\``);
    }
    if (comment.target.sourceHint) {
      const { component, file, line, framework } = comment.target.sourceHint;
      const parts = [
        component,
        file ? (line ? `${file}:${line}` : file) : undefined,
        framework ? `(${framework})` : undefined,
      ].filter(Boolean);
      if (parts.length) {
        lines.push(`- **Source hint**: ${parts.join(" @ ")}`);
      }
    }
  } else {
    lines.push(`- **Target**: Whole page`);
  }

  if (comment.attachments && comment.attachments.length > 0) {
    const summary = comment.attachments
      .map((a, i) => {
        const dims = a.width && a.height ? ` ${a.width}x${a.height}` : "";
        return `#${i + 1} ${a.name || a.mimeType}${dims}`;
      })
      .join(", ");
    lines.push(
      `- **Attachments**: ${comment.attachments.length} image(s) (${summary}) — export with \`sitenote show ${comment.id.slice(0, 8)} --save-attachments ./dir\``,
    );
  }

  lines.push("");
  lines.push(`> ${comment.body.replace(/\n/g, "\n> ")}`);

  if (comment.environment?.recentErrors && comment.environment.recentErrors.length > 0) {
    lines.push("");
    lines.push("**Recent Browser Errors:**");
    for (const err of comment.environment.recentErrors) {
      const src = err.source ? ` (${err.source})` : "";
      lines.push(`- \`[${err.kind}]\` ${err.message}${src}`);
    }
  }

  if (comment.replies.length > 0) {
    lines.push("");
    lines.push("**Replies:**");
    for (const reply of comment.replies) {
      lines.push(`- **${formatAuthor(reply.author)}** (${reply.createdAt}): ${reply.body}`);
    }
  }

  return lines.join("\n");
}

export function formatCommentListForAgent(comments: Comment[]): string {
  if (comments.length === 0) {
    return "No matching SiteNote comments found.";
  }
  const header = `# SiteNote Comments (${comments.length})\n`;
  return `${header}\n${comments.map(formatCommentForAgent).join("\n\n---\n\n")}\n`;
}
