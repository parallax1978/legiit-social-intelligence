import "server-only";

/**
 * The accounts layer, for server code. Client components import the pure files directly:
 * `@/lib/auth/form-state` (form state, password rule) and `@/lib/auth/redirects`.
 */

export { getActor, requireActor, requireAdmin, requireVerifiedActor } from "./actor";
export type { Actor } from "./actor";
export { getAccount, grantAdminIfListed, isAdmin } from "./admin";
export type { AccountInfo } from "./admin";
export { API_KEY_SCOPES, MAX_LIVE_API_KEYS, actorFromApiKey, apiRateLimit, createApiKey, listApiKeys, revokeApiKey } from "./api-keys";
export type { ApiKeyScope, ApiKeySummary, CreateApiKeyInput, CreateApiKeyResult } from "./api-keys";
export { ApiError, isApiError } from "./errors";
export type { ApiErrorCode } from "./errors";
export {
  confirmLink,
  deleteAccount,
  deleteAccountSchema,
  emailOnlySchema,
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
export type { ConfirmLinkResult, ConfirmLinkType, FlowDeps, FlowFailure, FlowFailureCode, MessageResult, RedirectResult, RequestMeta, SignInResult, SignedIn } from "./flows";
export { IDLE_FORM_STATE, PASSWORD_HINT, PASSWORD_MAX_BYTES, PASSWORD_MIN_LENGTH, passwordProblem } from "./form-state";
export type { FormState } from "./form-state";
export { ensureProfile, getProfile, profilePatchSchema, updateProfile } from "./profile";
export type { Profile, ProfilePatch, UpdateProfileResult } from "./profile";
export { DEFAULT_SIGNED_IN_PATH, LOGIN_PATH, REQUEST_PATH_HEADER, RESET_PASSWORD_PATH, WELCOME_PATH, loginPath, safeNextPath } from "./redirects";
export type { LoginNotice } from "./redirects";
