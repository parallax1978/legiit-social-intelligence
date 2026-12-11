import "server-only";

/**
 * The one branded layout every email uses, and the only place that writes email HTML.
 *
 * Templates describe an email as blocks of plain strings; this module escapes every value and
 * produces both the HTML and the plain-text alternative from the same description. Table-based
 * markup with inline styles, so it holds up in Gmail, Outlook and Apple Mail.
 */

export const BRAND = {
  name: "Legiit Intelligence",
  purple: "#8A12DC",
  text: "#101828",
  muted: "#475467",
  border: "#EAECF0",
  background: "#F9FAFB",
  card: "#FFFFFF",
} as const;

const FONT = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

/**
 * Stands in for the signed one-click unsubscribe address. `sendEmail` replaces it per recipient,
 * so a rendered template never contains a real token.
 */
export const UNSUBSCRIBE_URL_PLACEHOLDER = "[[UNSUBSCRIBE_URL]]";

export type EmailListItem = {
  /** Shown in bold before the text. */
  title?: string;
  text: string;
  /** Makes the title (or the text) a link. Built by code, never taken from a customer. */
  url?: string;
};

export type EmailBlock =
  | { type: "heading"; text: string }
  | { type: "text"; text: string }
  | { type: "muted"; text: string }
  | { type: "label"; text: string }
  | { type: "button"; label: string; url: string }
  | { type: "link"; label: string; url: string }
  | { type: "list"; items: EmailListItem[] }
  | { type: "divider" };

export type EmailSpec = {
  /** The subject, repeated as the HTML document title. */
  title: string;
  /** The line mail apps show after the subject. */
  preheader: string;
  blocks: EmailBlock[];
  footer: {
    /** Why the person is receiving this email. */
    reason: string;
    /** Adds the unsubscribe line. Required for every email that is not about the account itself. */
    unsubscribe?: boolean;
  };
};

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Make any value safe to place in HTML text or inside a double-quoted attribute. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(CONTROL_CHARACTERS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** One line of plain text: no control characters or line breaks, single spaces, bounded length. */
export function cleanLine(value: unknown, maxLength = 300): string {
  const line = String(value ?? "")
    .replace(/[\u0000-\u001F\u007F\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (line.length <= maxLength) return line;
  return `${line.slice(0, Math.max(maxLength - 1, 1)).trimEnd()}…`;
}

/** Only absolute http(s) addresses (or the unsubscribe placeholder) may become links. */
export function safeUrl(value: unknown): string | null {
  if (value === UNSUBSCRIBE_URL_PLACEHOLDER) return UNSUBSCRIBE_URL_PLACEHOLDER;
  if (typeof value !== "string" || value.length > 4000) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function paragraph(text: string, style: string): string {
  return `<tr><td style="padding:0 0 16px 0;font-family:${FONT};${style}">${escapeHtml(text)}</td></tr>`;
}

function renderBlockHtml(block: EmailBlock): string {
  switch (block.type) {
    case "heading":
      return paragraph(block.text, `font-size:22px;line-height:30px;font-weight:700;color:${BRAND.text};`);
    case "text":
      return paragraph(block.text, `font-size:16px;line-height:24px;color:${BRAND.text};`);
    case "muted":
      return paragraph(block.text, `font-size:14px;line-height:21px;color:${BRAND.muted};`);
    case "label":
      return paragraph(block.text, `font-size:12px;line-height:18px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;color:${BRAND.muted};padding-top:4px;`);
    case "button": {
      const url = safeUrl(block.url);
      if (!url) return "";
      return [
        `<tr><td style="padding:8px 0 24px 0;">`,
        `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>`,
        `<td align="center" bgcolor="${BRAND.purple}" style="background-color:${BRAND.purple};border-radius:8px;">`,
        `<a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;font-family:${FONT};font-size:16px;line-height:20px;font-weight:600;color:#FFFFFF;text-decoration:none;background-color:${BRAND.purple};border-style:solid;border-color:${BRAND.purple};border-width:13px 24px;border-radius:8px;">${escapeHtml(block.label)}</a>`,
        `</td></tr></table>`,
        `</td></tr>`,
      ].join("");
    }
    case "link": {
      const url = safeUrl(block.url);
      if (!url) return "";
      return `<tr><td style="padding:0 0 16px 0;font-family:${FONT};font-size:15px;line-height:22px;"><a href="${escapeHtml(url)}" target="_blank" style="color:${BRAND.purple};font-weight:600;text-decoration:underline;">${escapeHtml(block.label)}</a></td></tr>`;
    }
    case "list": {
      const rows = block.items.map((item) => {
        const url = item.url ? safeUrl(item.url) : null;
        const linkStyle = `color:${BRAND.purple};text-decoration:underline;`;
        const title = item.title
          ? url
            ? `<a href="${escapeHtml(url)}" target="_blank" style="${linkStyle}font-weight:600;">${escapeHtml(item.title)}</a><br>`
            : `<span style="font-weight:600;">${escapeHtml(item.title)}</span><br>`
          : "";
        const text = !item.title && url ? `<a href="${escapeHtml(url)}" target="_blank" style="${linkStyle}">${escapeHtml(item.text)}</a>` : escapeHtml(item.text);
        return [
          `<tr>`,
          `<td valign="top" width="18" style="padding:0 0 12px 0;font-family:${FONT};font-size:16px;line-height:24px;color:${BRAND.purple};">&bull;</td>`,
          `<td valign="top" style="padding:0 0 12px 0;font-family:${FONT};font-size:16px;line-height:24px;color:${BRAND.text};">${title}${text}</td>`,
          `</tr>`,
        ].join("");
      });
      if (rows.length === 0) return "";
      return `<tr><td style="padding:0 0 8px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows.join("")}</table></td></tr>`;
    }
    case "divider":
      return `<tr><td style="padding:4px 0 20px 0;"><div style="border-top:1px solid ${BRAND.border};font-size:0;line-height:0;">&nbsp;</div></td></tr>`;
  }
}

function renderBlockText(block: EmailBlock): string[] {
  switch (block.type) {
    case "heading":
      return [block.text, ""];
    case "text":
    case "muted":
      return [block.text, ""];
    case "label":
      return [block.text.toUpperCase(), ""];
    case "button":
    case "link": {
      const url = safeUrl(block.url);
      return url ? [`${block.label}:`, url, ""] : [];
    }
    case "list": {
      const lines: string[] = [];
      for (const item of block.items) {
        const url = item.url ? safeUrl(item.url) : null;
        lines.push(`- ${item.title ? `${item.title}: ` : ""}${item.text}`);
        if (url) lines.push(`  ${url}`);
      }
      return lines.length > 0 ? [...lines, ""] : [];
    }
    case "divider":
      return ["----------------------------------------", ""];
  }
}

/** Plain text must never carry markup or stray control characters either. */
function cleanText(value: string): string {
  return value.replace(CONTROL_CHARACTERS, "");
}

export function renderEmail(spec: EmailSpec): { html: string; text: string } {
  const body = spec.blocks.map(renderBlockHtml).join("\n");
  const unsubscribeHtml = spec.footer.unsubscribe
    ? `<br><a href="${escapeHtml(UNSUBSCRIBE_URL_PLACEHOLDER)}" target="_blank" style="color:${BRAND.muted};text-decoration:underline;">Unsubscribe or choose which emails you get</a>`
    : "";
  // Keeps the mail app's preview line from running on into the body text.
  const preheaderPadding = "&#847;&zwnj;&nbsp;".repeat(40);

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(spec.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${BRAND.background};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">${escapeHtml(spec.preheader)}${preheaderPadding}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.background}" style="background-color:${BRAND.background};">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
<tr><td style="padding:0 4px 16px 4px;font-family:${FONT};font-size:18px;line-height:24px;font-weight:700;color:${BRAND.purple};">${escapeHtml(BRAND.name)}</td></tr>
<tr><td bgcolor="${BRAND.card}" style="background-color:${BRAND.card};border:1px solid ${BRAND.border};border-radius:12px;padding:32px 28px 16px 28px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
${body}
</table>
</td></tr>
<tr><td style="padding:20px 4px 0 4px;font-family:${FONT};font-size:12px;line-height:18px;color:${BRAND.muted};">${escapeHtml(spec.footer.reason)}${unsubscribeHtml}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const textLines = [BRAND.name, "", ...spec.blocks.flatMap(renderBlockText), "--", spec.footer.reason];
  if (spec.footer.unsubscribe) textLines.push(`Unsubscribe or choose which emails you get: ${UNSUBSCRIBE_URL_PLACEHOLDER}`);
  const text = cleanText(textLines.join("\n")).replace(/\n{3,}/g, "\n\n").trim() + "\n";

  return { html, text };
}
