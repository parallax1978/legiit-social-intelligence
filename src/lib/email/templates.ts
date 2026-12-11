import "server-only";
import { BRAND, cleanLine, renderEmail, type EmailBlock, type EmailListItem, type EmailSpec } from "./layout";

/**
 * Every email the application sends. Each template returns the subject, the HTML, the plain-text
 * alternative and the preview line. Values are passed as plain strings and escaped by the layout;
 * links are built by the caller from `env.siteUrl()`, never from customer text.
 */

export type EmailContent = { subject: string; html: string; text: string; preheader: string };

const ACCOUNT_REASON = `You are receiving this email because it is about your ${BRAND.name} account.`;

function compose(input: { subject: string; preheader: string; blocks: EmailBlock[]; footer: EmailSpec["footer"] }): EmailContent {
  const subject = cleanLine(input.subject, 140);
  const preheader = cleanLine(input.preheader, 140);
  const { html, text } = renderEmail({ title: subject, preheader, blocks: input.blocks, footer: input.footer });
  return { subject, html, text, preheader };
}

/** Sign-up: confirm the address. `choosePassword`: the owner will be asked to choose a password after confirming. */
export function confirmEmail(input: { url: string; choosePassword?: boolean }): EmailContent {
  const blocks: EmailBlock[] = [
    { type: "heading", text: "Confirm your email" },
    { type: "text", text: "Thanks for signing up. Confirm this address and your account is ready to use." },
  ];
  if (input.choosePassword) blocks.push({ type: "text", text: "After you confirm, we will ask you to choose your password." });
  blocks.push(
    { type: "button", label: "Confirm email", url: input.url },
    { type: "muted", text: "This link works once and expires soon. If you did not sign up, you can ignore this email." },
  );
  return compose({
    subject: `Confirm your email for ${BRAND.name}`,
    preheader: "One click and your account is ready.",
    blocks,
    footer: { reason: ACCOUNT_REASON },
  });
}

/** Sign-up with an address that already has a confirmed account. */
export function alreadyRegistered(input: { loginUrl: string; resetUrl: string }): EmailContent {
  return compose({
    subject: `You already have a ${BRAND.name} account`,
    preheader: "Sign in, or choose a new password if you have forgotten it.",
    blocks: [
      { type: "heading", text: "You already have an account" },
      {
        type: "text",
        text: "Someone, hopefully you, just tried to sign up with this email address. There is already an account for it, so there is nothing new to set up.",
      },
      { type: "button", label: "Sign in", url: input.loginUrl },
      { type: "link", label: "Forgot your password? Choose a new one", url: input.resetUrl },
      { type: "muted", text: "If this was not you, you can ignore this email. Nothing about your account has changed." },
    ],
    footer: { reason: ACCOUNT_REASON },
  });
}

export function resetPassword(input: { url: string }): EmailContent {
  return compose({
    subject: `Choose a new password for ${BRAND.name}`,
    preheader: "Use this link to choose a new password.",
    blocks: [
      { type: "heading", text: "Choose a new password" },
      { type: "text", text: "We received a request to reset the password for your account. Use the button below to choose a new one." },
      { type: "button", label: "Choose a new password", url: input.url },
      {
        type: "muted",
        text: "This link works once and expires soon. If you did not ask for this, you can ignore this email and your password stays the same.",
      },
    ],
    footer: { reason: ACCOUNT_REASON },
  });
}

export function welcome(input: { name?: string | null; todayUrl: string; researchUrl: string }): EmailContent {
  const name = cleanLine(input.name ?? "", 60);
  return compose({
    subject: `Welcome to ${BRAND.name}`,
    preheader: "Two good places to start.",
    blocks: [
      { type: "heading", text: name ? `Welcome, ${name}` : "Welcome" },
      { type: "text", text: "Your account is ready. Here are two good places to start." },
      {
        type: "list",
        items: [
          { title: "See today's picks", text: "Posts and patterns worth knowing about in your niche, with the numbers behind them.", url: input.todayUrl },
          { title: "Ask a question", text: "Get an answer backed by posts you can open and check for yourself.", url: input.researchUrl },
        ],
      },
      { type: "button", label: "Open Today", url: input.todayUrl },
    ],
    footer: { reason: ACCOUNT_REASON },
  });
}

export function researchComplete(input: { title: string; headline: string; summaryLines: string[]; url: string }): EmailContent {
  const title = cleanLine(input.title, 120);
  const headline = cleanLine(input.headline, 300);
  const items: EmailListItem[] = input.summaryLines
    .map((line) => cleanLine(line, 300))
    .filter((line) => line !== "")
    .slice(0, 6)
    .map((line) => ({ text: line }));
  return compose({
    subject: `Your research is ready: ${title}`,
    preheader: headline || "Your answer is ready to read.",
    blocks: [
      { type: "label", text: "Research finished" },
      { type: "heading", text: title },
      ...(headline ? [{ type: "text", text: headline } satisfies EmailBlock] : []),
      { type: "list", items },
      { type: "button", label: "Read the full answer", url: input.url },
    ],
    footer: { reason: "You are receiving this email because you asked us to tell you when your research is finished.", unsubscribe: true },
  });
}

export function digest(input: {
  period: "daily" | "weekly";
  headline: string;
  know: { line: string; url: string }[];
  create: { title: string; idea: string }[];
  url: string;
}): EmailContent {
  const period = input.period === "weekly" ? "weekly" : "daily";
  const headline = cleanLine(input.headline, 160);
  const know: EmailListItem[] = input.know
    .map((item) => ({ text: cleanLine(item.line, 300), url: item.url }))
    .filter((item) => item.text !== "")
    .slice(0, 6);
  const create: EmailListItem[] = input.create
    .map((item) => ({ title: cleanLine(item.title, 120), text: cleanLine(item.idea, 300) }))
    .filter((item) => item.title !== "" || item.text !== "")
    .slice(0, 5);
  const blocks: EmailBlock[] = [{ type: "heading", text: headline || `Your ${period} brief` }];
  if (know.length > 0) blocks.push({ type: "label", text: "Worth knowing" }, { type: "list", items: know });
  if (create.length > 0) blocks.push({ type: "label", text: "Worth making" }, { type: "list", items: create });
  blocks.push({ type: "button", label: "Open Today", url: input.url });
  return compose({
    subject: `Your ${period} brief${headline ? `: ${headline}` : ""}`,
    preheader: know[0]?.text ?? headline,
    blocks,
    footer: { reason: `You are receiving this email because you turned on the ${period} brief.`, unsubscribe: true },
  });
}

export function contentAlert(input: { title: string; line: string; url: string }): EmailContent {
  const title = cleanLine(input.title, 120);
  const line = cleanLine(input.line, 400);
  return compose({
    subject: `Worth a look: ${title}`,
    preheader: line,
    blocks: [
      { type: "heading", text: title },
      { type: "text", text: line },
      { type: "button", label: "See the posts behind it", url: input.url },
    ],
    footer: { reason: "You are receiving this email because you turned on content alerts.", unsubscribe: true },
  });
}

export function accountDeleted(): EmailContent {
  return compose({
    subject: `Your ${BRAND.name} account has been deleted`,
    preheader: "Your account and everything in it have been removed.",
    blocks: [
      { type: "heading", text: "Your account has been deleted" },
      { type: "text", text: "As you asked, we have deleted your account together with your research, saved items and settings. This cannot be undone." },
      { type: "muted", text: "You are welcome back any time. Signing up again starts a fresh account." },
    ],
    footer: { reason: "You are receiving this email because this address had an account that has just been deleted." },
  });
}
