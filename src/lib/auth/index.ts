import "server-only";

/**
 * The accounts layer, for server code. Client components import the pure files directly:
 * `@/lib/auth/form-state` (form state, password rule) and `@/lib/auth/redirects`.
 */

export { AuthUnavailableError, actorFromUser, getActor, getSessionState, requireActor, requireAdmin, requireVerifiedActor } from "./actor";
export type { Actor, SessionState } from "./actor";
export { getAccount, isAdmin, isListedAdminEmail, lookupAccount, operatorAccess, setOperatorRole } from "./admin";
export type { AccountInfo, AccountLookupResult, OperatorChange } from "./admin";
export { accountState, findAccountByEmail, mustChoosePassword } from "./accounts";
export type { AccountLookup, AccountState } from "./accounts";
export { API_KEY_SCOPES, MAX_LIVE_API_KEYS, actorFromApiKey, apiRateLimit, createApiKey, listApiKeys, revokeApiKey } from "./api-keys";
export type { ApiKeyScope, ApiKeySummary, CreateApiKeyInput, CreateApiKeyResult } from "./api-keys";
export { ApiError, isApiError } from "./errors";
export type { ApiErrorCode } from "./errors";
export {
  CHECK_EMAIL_MESSAGE,
  accountDeletionPlan,
  confirmEmailLink,
  deleteAccount,
  deleteAccountSchema,
  emailOnlySchema,
  isLegacyAccount,
  newPasswordSchema,
  requestPasswordReset,
  resendConfirmation,
  signIn,
  signInSchema,
  signOut,
  signUp,
  signUpSchema,
  updatePassword,
} from "./flows";
export type {
  AccountDeletionMode,
  AccountDeletionPlan,
  ConfirmLinkFailureCode,
  ConfirmLinkResult,
  FlowDeps,
  FlowFailure,
  FlowFailureCode,
  MessageResult,
  RedirectResult,
  RequestMeta,
  SignInResult,
  SignedIn,
} from "./flows";
export { IDLE_FORM_STATE, PASSWORD_HINT, PASSWORD_MAX_BYTES, PASSWORD_MIN_LENGTH, passwordProblem } from "./form-state";
export type { FormState } from "./form-state";
export { EMAIL_LINK_INTENTS, EMAIL_LINK_TYPES, signEmailLink, verifyEmailLink } from "./links";
export type { EmailLink, EmailLinkCheck, EmailLinkIntent, EmailLinkType } from "./links";
export { ensureProfile, getProfile, profilePatchSchema, updateProfile } from "./profile";
export type { Profile, ProfilePatch, UpdateProfileResult } from "./profile";
export {
  CHECK_EMAIL_PATH,
  DEFAULT_SIGNED_IN_PATH,
  EMAIL_PREFERENCES_PATH,
  FORGOT_PASSWORD_PATH,
  LOGIN_PATH,
  REQUEST_PATH_HEADER,
  RESET_PASSWORD_PATH,
  SIGNUP_PATH,
  WELCOME_PATH,
  loginPath,
  readLoginNotice,
  safeNextPath,
} from "./redirects";
export type { LoginNotice } from "./redirects";
