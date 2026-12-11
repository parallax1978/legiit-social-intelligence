import "server-only";

export { sendEmail } from "./send";
export type { SendEmailInput, SendEmailResult } from "./send";
export { deliver, parseAddress } from "./transport";
export type { DeliveryResult, OutboundEmail } from "./transport";
export { BRAND, UNSUBSCRIBE_URL_PLACEHOLDER, cleanLine, escapeHtml, renderEmail, safeUrl } from "./layout";
export type { EmailBlock, EmailListItem, EmailSpec } from "./layout";
export {
  accountDeleted,
  alreadyRegistered,
  confirmEmail,
  contentAlert,
  digest,
  researchComplete,
  resetPassword,
  welcome,
} from "./templates";
export type { EmailContent } from "./templates";
export { UNSUBSCRIBE_CATEGORIES, applyUnsubscribe, signUnsubscribeToken, unsubscribeUrl, verifyUnsubscribeToken } from "./unsubscribe";
export type { UnsubscribeCategory, UnsubscribeClaim } from "./unsubscribe";
