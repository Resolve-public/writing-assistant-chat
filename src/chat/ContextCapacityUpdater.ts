import type { ConversationMessage, ProviderOption } from "../shared/types";
import type { ChatTurn, DocumentContext } from "../shared/chatRequest";
import { estimateTokenCount, anchoredContextEstimate, formatTokens } from "../shared/tokenEstimation";
import { sumConversationUsage } from "./usageSummary";
import type { UsageTotals } from "./usageSummary";
import { isMeteredProvider, subscriptionLabel } from "../providers/descriptors";
import { CONTEXT_WARNING_THRESHOLD, CONTEXT_DANGER_THRESHOLD } from "../constants";
import { toRequestHistoryTurns } from "./finalization/prepareApiMessages";

const DEBOUNCE_MS = 150;

function formatRingCost(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * The ring tooltip's usage line, a running conversation total. Cost leads only
 * for a metered provider that reported a real price (Anthropic, OpenAI, what
 * those users watch); a subscription provider reads its label ("Subscription"
 * for Claude Code, "ChatGPT plan"), and free local models (LM Studio) fall back to a bare token
 * figure. Mirrors the message usage badge's headline. Returns null when the
 * conversation carries no usage yet. Pure, unit-tested.
 */
export function formatRingUsageLine(
  totals: UsageTotals,
  provider: ProviderOption | undefined
): string | null {
  if (!totals.hasUsage) return null;

  const totalTokens = totals.totalInputTokens + totals.totalOutputTokens;
  const tokenText =
    totalTokens >= 1_000 ? `${(totalTokens / 1_000).toFixed(1)}k tokens` : `${totalTokens} tokens`;

  const parts: string[] = [];
  const plan = subscriptionLabel(provider);
  if (plan) {
    parts.push(plan);
  } else if (isMeteredProvider(provider) && totals.totalCost > 0) {
    parts.push(formatRingCost(totals.totalCost));
  }
  parts.push(tokenText);

  return parts.join(" · ");
}

export interface ContextInputs {
  systemPrompt: string;
  documentContext: DocumentContext | null;
  messages: ConversationMessage[];
  draft: string;
  contextWindowSize: number | undefined;
  /** Active provider; provider-reported context anchors from another provider are ignored. */
  activeProvider: ProviderOption | undefined;
}

/** The same provider-aware history projection the real request builder uses. */
export function projectContextHistoryTurns(
  inputs: Pick<ContextInputs, "messages" | "activeProvider">,
): ChatTurn[] {
  return toRequestHistoryTurns(
    inputs.messages,
    true,
    inputs.activeProvider,
  );
}

/** Pure capacity estimate over the actual projected request history. */
export function estimateContextCapacityTokens(
  inputs: ContextInputs,
  correctionRatio = 1,
): number {
  const projectedHistory = projectContextHistoryTurns(inputs);
  const anchorIndex = contextAnchorIndex(
    inputs.messages,
    inputs.activeProvider,
  );
  const projectedTail =
    anchorIndex < 0
      ? undefined
      : toRequestHistoryTurns(
          inputs.messages.slice(anchorIndex),
          true,
          inputs.activeProvider,
        );
  const anchored = anchoredContextEstimate(
    inputs.messages,
    inputs.draft,
    inputs.activeProvider,
    projectedTail,
  );
  return (
    anchored ??
    Math.round(
      estimateTokenCount(
        {
          systemPrompt: inputs.systemPrompt,
          documentContext: inputs.documentContext,
          ragContext: null,
          messages: projectedHistory,
        },
        inputs.draft,
      ) * correctionRatio,
    )
  );
}

function contextAnchorIndex(
  messages: readonly ConversationMessage[],
  provider: ProviderOption | undefined,
): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      !message.isError &&
      message.usage?.contextTokens !== undefined &&
      message.provider === provider
    ) {
      return index;
    }
  }
  return -1;
}

const RING_CIRCUMFERENCE = 2 * Math.PI * 12;

export class ContextCapacityUpdater {
  /** Correction ratio learned from real API token counts. */
  private correctionRatio = 1.0;
  private debounceTimer: number | null = null;

  private readonly fillCircle: SVGCircleElement | null;
  private readonly ringLabelEl: HTMLElement | null;
  private readonly tooltipEl: HTMLElement;
  private readonly tooltipContextEl: HTMLElement;
  private readonly tooltipUsageEl: HTMLElement;

  private readonly onEnter = (): void => this.positionTooltip();
  private readonly onLeave = (): void => this.tooltipEl.removeClass("is-visible");

  constructor(private readonly capacityEl: HTMLElement) {
    this.fillCircle = capacityEl.querySelector(".lmsa-context-ring-fill");
    this.ringLabelEl = capacityEl.querySelector(".lmsa-context-ring-label");

    // Mount on <body> deliberately, to escape the composer footer's clipping context,
    // but on the view's own document body so a popped-out view puts the tooltip in its
    // own window rather than the main one (ADR-0024).
    this.tooltipEl = capacityEl.ownerDocument.body.createDiv({ cls: "lmsa-context-ring-tooltip" });
    this.tooltipContextEl = this.tooltipEl.createSpan({ cls: "lmsa-context-ring-tooltip-context" });
    this.tooltipUsageEl = this.tooltipEl.createSpan({ cls: "lmsa-context-ring-tooltip-usage lmsa-hidden" });

    capacityEl.addEventListener("mouseenter", this.onEnter);
    capacityEl.addEventListener("mouseleave", this.onLeave);
  }

  /**
   * Schedule a debounced recalculation.
   * Use for high-frequency events like typing or active leaf changes.
   */
  scheduleUpdate(inputs: ContextInputs): void {
    this.clearPendingUpdate();
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      this.recalculate(inputs);
    }, DEBOUNCE_MS);
  }

  /**
   * Immediately recalculate, no debounce.
   * Use after discrete state changes (message send/receive/edit/delete, model change).
   */
  immediateUpdate(inputs: ContextInputs): void {
    this.clearPendingUpdate();
    this.recalculate(inputs);
  }

  /**
   * After an API response, calibrate the correction ratio so future
   * estimates are closer to the real token count.
   */
  calibrate(estimatedTokens: number, actualTokens: number): void {
    if (estimatedTokens > 0 && actualTokens > 0) {
      this.correctionRatio = actualTokens / estimatedTokens;
    }
  }

  /** Reset correction ratio (e.g., on model change, different tokenizer). */
  resetCalibration(): void {
    this.correctionRatio = 1.0;
  }

  destroy(): void {
    this.clearPendingUpdate();
    this.capacityEl.removeEventListener("mouseenter", this.onEnter);
    this.capacityEl.removeEventListener("mouseleave", this.onLeave);
    this.tooltipEl.remove();
  }

  private clearPendingUpdate(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /**
   * Update the tooltip's usage line from conversation messages. Cost is shown
   * only for a metered provider with a real price; a free local model (LM Studio)
   * or Claude Code's subscription never shows a dollar figure.
   */
  refreshUsage(messages: ConversationMessage[], provider: ProviderOption | undefined): void {
    if (!this.tooltipUsageEl) return;

    const line = formatRingUsageLine(sumConversationUsage(messages), provider);
    if (line === null) {
      this.tooltipUsageEl.addClass("lmsa-hidden");
      return;
    }

    this.tooltipUsageEl.setText(line);
    this.tooltipUsageEl.removeClass("lmsa-hidden");
  }

  private recalculate(inputs: ContextInputs): void {
    const { messages, contextWindowSize, activeProvider } = inputs;

    if (!contextWindowSize) {
      this.capacityEl.addClass("lmsa-hidden");
      return;
    }

    // A provider-reported context size (Claude Code) anchors the estimate: the
    // real occupancy plus a char estimate of only what came after it. Fixed
    // harness overhead must be added once, not scaled by the correction ratio,
    // a ratio learned on a short transcript multiplies it into absurdity.
    const correctedEstimate = estimateContextCapacityTokens(
      inputs,
      this.correctionRatio,
    );

    const ratio = correctedEstimate / contextWindowSize;
    const percent = Math.min(Math.round(ratio * 100), 100);

    this.capacityEl.removeClass("lmsa-hidden", "is-warning", "is-danger");
    if (ratio >= CONTEXT_DANGER_THRESHOLD) {
      this.capacityEl.addClass("is-danger");
    } else if (ratio >= CONTEXT_WARNING_THRESHOLD) {
      this.capacityEl.addClass("is-warning");
    }

    if (this.fillCircle) {
      const offset = RING_CIRCUMFERENCE * (1 - ratio);
      this.fillCircle.setAttribute("stroke-dashoffset", String(Math.max(offset, 0)));
    }

    if (this.ringLabelEl) {
      this.ringLabelEl.setText(`${percent}%`);
    }

    if (this.tooltipContextEl) {
      this.tooltipContextEl.setText(
        `Context: ~${formatTokens(correctedEstimate)} / ${formatTokens(contextWindowSize)} (${percent}%)`
      );
    }

    this.refreshUsage(messages, activeProvider);
  }

  private positionTooltip(): void {
    if (!this.tooltipEl) return;
    const rect = this.capacityEl.getBoundingClientRect();
    const gap = 6;

    this.tooltipEl.setCssStyles({
      top: `${rect.top - gap}px`,
      left: `${rect.left + rect.width / 2}px`,
    });
    this.tooltipEl.addClass("is-visible");
  }
}
