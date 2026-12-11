import type { ChatGptAccountState } from "../services/chatgpt/ChatGptAccount";
import { assertNever } from "../utils";

/** What the ChatGPT card's account row can offer. */
export type ChatGptCardAction = "continue" | "cancel" | "allow-plan" | "sign-out";

export interface ChatGptAccountRowView {
  description: string;
  /** In display order; the first is the primary action. */
  actions: ChatGptCardAction[];
  /** Whether the Manage usage link belongs on the row. */
  showsUsage: boolean;
  /** Whether the model list can be refreshed now. */
  canRefreshModels: boolean;
}

export const CHATGPT_ACTION_LABELS: Record<ChatGptCardAction, string> = {
  // One of the two labels OpenAI's Sign in with ChatGPT guidelines recommend.
  continue: "Sign in with ChatGPT",
  cancel: "Cancel",
  "allow-plan": "Allow plan usage",
  "sign-out": "Sign out",
};

/**
 * The account row for each account state (RFC-0019 decision 29). Pure, so every state's
 * copy and actions are tested without a DOM.
 */
export function chatGptAccountRow(
  state: ChatGptAccountState,
  account: { email: string | null; name: string | null } | null,
): ChatGptAccountRowView {
  switch (state) {
    case "signed-out":
      return {
        description:
          "Use your ChatGPT plan instead of an API key. Signing in opens your browser at OpenAI.",
        actions: ["continue"],
        showsUsage: false,
        canRefreshModels: false,
      };
    case "signing-in":
      return {
        description: "Complete the sign-in in your browser. This waits up to ten minutes.",
        actions: ["cancel"],
        showsUsage: false,
        canRefreshModels: false,
      };
    case "ready":
      return {
        description: `Signed in as ${account?.email ?? account?.name ?? "your ChatGPT account"}.`,
        actions: ["sign-out"],
        showsUsage: true,
        canRefreshModels: true,
      };
    case "plan-not-granted":
      return {
        description:
          "Signed in, but plan usage was not allowed. Allow it here, or use an API key with " +
          "the OpenAI provider.",
        actions: ["allow-plan", "sign-out"],
        showsUsage: false,
        canRefreshModels: false,
      };
    case "access-removed":
      return {
        description: "Access for this vault was removed or has expired. Sign in again.",
        actions: ["continue"],
        showsUsage: false,
        canRefreshModels: false,
      };
    case "missing":
      return {
        description:
          "Signed in on another device. Sign-ins are kept per device, so sign in here too.",
        actions: ["continue"],
        showsUsage: false,
        canRefreshModels: false,
      };
    default:
      return assertNever(state);
  }
}

export interface ChatGptHeaderView {
  dot: "ok" | "warn" | "error" | "unknown";
  status: string;
}

/** The card header's status line for each account state. */
export function chatGptHeader(
  state: ChatGptAccountState,
  enabled: boolean,
  models: string,
): ChatGptHeaderView {
  switch (state) {
    case "signed-out":
      return { dot: "error", status: "Not signed in" };
    case "signing-in":
      return { dot: "unknown", status: "Complete the sign-in in your browser" };
    case "missing":
      return { dot: "error", status: "Not signed in on this device" };
    case "access-removed":
      return { dot: "error", status: "Access was removed · sign in again" };
    case "plan-not-granted":
      return { dot: "warn", status: "Signed in · plan usage not allowed" };
    case "ready":
      if (!enabled) return { dot: "warn", status: "Disabled · still signed in" };
      return { dot: "ok", status: `Signed in · ${models} available in chat` };
    default:
      return assertNever(state);
  }
}

/** Shown when sign-out cleared the tokens here but OpenAI did not confirm the revocation. */
export const UNCONFIRMED_SIGN_OUT =
  "Signed out here, but OpenAI did not confirm it. You can also remove access in " +
  "ChatGPT's settings.";
