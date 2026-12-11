import { ApiHttpError } from "./apiHttpError";

export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

const SIGN_IN_AGAIN = "Sign in with ChatGPT again in Settings -> Providers.";
const PLUGIN_FAULT = "This is a fault in the plugin, please report it.";

/** What a plan error means to the user, and whether the token set is now unusable. */
export interface ChatGptPlanErrorMeaning {
  remedy: string;
  /** The token was refused: the account moves to "access removed" until the user signs in. */
  removesAccess: boolean;
}

/**
 * The plan route's refusals (RFC-0019 decision 28): the Sign in with ChatGPT docs' error table,
 * plus `token_revoked`, which RFC-0019's gate 2 measured and the table lacks. A code decides where
 * there is one, at any status, since a Responses error can also arrive inside a 200 stream; a bare
 * admission status (`{ detail }` body, no code) falls back to the status. Null means no plan
 * meaning: the error is left to the generic OpenAI handling.
 */
export function chatGptPlanErrorMeaning(error: ApiHttpError): ChatGptPlanErrorMeaning | null {
  switch (error.code) {
    case "token_revoked":
    case "subscription_sharing_invalid_user":
      return {
        remedy:
          "ChatGPT refused this sign-in. It expired, or access was removed in ChatGPT's " +
          `settings. ${SIGN_IN_AGAIN}`,
        removesAccess: true,
      };
    case "subscription_sharing_usage_limit_exceeded":
      return {
        remedy:
          "You have reached a ChatGPT plan usage limit for now. See your usage at " +
          `${CHATGPT_USAGE_URL}.`,
        removesAccess: false,
      };
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return {
        remedy: "ChatGPT could not check your plan just now. Try again shortly.",
        removesAccess: false,
      };
    case "subscription_sharing_user_not_eligible":
      return {
        remedy:
          "Your ChatGPT plan or workspace does not allow using it here. An OpenAI API key, " +
          "in the OpenAI provider, is the alternative.",
        removesAccess: false,
      };
    case "subscription_sharing_unsupported_capability":
      return {
        remedy:
          error.param === "model"
            ? "Your ChatGPT plan does not offer this model here. Pick another ChatGPT model."
            : `The ChatGPT plan route does not support ${error.param ?? "part of this request"}. ` +
              PLUGIN_FAULT,
        removesAccess: false,
      };
    case "subscription_sharing_route_not_supported":
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
      return {
        remedy: `OpenAI refused this request's route or permission. ${PLUGIN_FAULT}`,
        removesAccess: false,
      };
    default:
      break;
  }
  if (error.code !== null) return null;
  switch (error.status) {
    case 401:
      return {
        remedy: `ChatGPT did not accept this sign-in. ${SIGN_IN_AGAIN}`,
        removesAccess: true,
      };
    case 403:
      return {
        remedy:
          "OpenAI did not admit this ChatGPT plan request, for example from this region. " +
          "OpenAI's reason is above.",
        removesAccess: false,
      };
    case 503:
      return {
        remedy: "ChatGPT plan requests are unavailable just now. Try again shortly.",
        removesAccess: false,
      };
    default:
      return null;
  }
}

/**
 * Appends the plan remedy to the error, and reports a refused token through
 * `onAccessRemoved` so the account stops offering it.
 */
export function decorateChatGptPlanError(error: unknown, onAccessRemoved: () => void): unknown {
  if (!(error instanceof ApiHttpError)) return error;
  const meaning = chatGptPlanErrorMeaning(error);
  if (meaning === null) return error;
  if (meaning.removesAccess) onAccessRemoved();
  return new ApiHttpError(
    error.status,
    `${error.message}\n\n${meaning.remedy}`,
    error.code,
    error.param,
    error.type,
  );
}
