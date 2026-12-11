import type { ToolCall } from "../types";
import type { EditBlock } from "../../editing/editTypes";
import {
  validateEdit,
  validateInsertIntoNote,
  validateUpdateFrontmatter,
} from "./validation";
import type { FrontmatterOperation } from "./validation";

// ---------------------------------------------------------------------------
// Tool call -> EditBlock conversion
// ---------------------------------------------------------------------------

/**
 * Normalize literal escape sequences that some LM Studio models emit
 * in tool call string arguments (e.g., literal `\n` instead of a newline).
 */
export function normalizeEscapes(value: unknown): string {
  if (typeof value !== "string") return "";
  // Only replace sequences that look like literal escape codes.
  // Actual newlines/tabs are untouched since they don't contain a backslash.
  return value
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\");
}

/**
 * Convert parsed tool calls into EditBlocks for the existing review pipeline.
 *
 * Each tool call's arguments are validated before conversion. Invalid tool
 * calls are skipped (the converter returns null); the in-loop edit resolver turns
 * that null into a self-correcting error result on the call's timeline step
 * ({@link ../../chat/actions/liveVaultReview}), so the model sees what went wrong
 * and can retry. No console output: the developer console is not a channel the
 * user or model can act on.
 *
 * Multiple `update_frontmatter` calls are merged into a single EditBlock
 * to prevent overlapping diffs when the model makes separate calls per
 * property instead of batching operations.
 */
export function toolCallsToEditBlocks(toolCalls: ToolCall[]): EditBlock[] {
  const blocks: EditBlock[] = [];
  const fmCalls: ToolCall[] = [];

  for (const tc of toolCalls) {
    if (tc.name === "update_frontmatter") {
      fmCalls.push(tc);
    } else {
      const block = convertToolCallToEditBlock(tc);
      if (block) blocks.push(block);
    }
  }

  // Merge all update_frontmatter calls into a single EditBlock.
  if (fmCalls.length > 0) {
    const merged = mergeUpdateFrontmatterCalls(fmCalls);
    if (merged) blocks.push(merged);
  }

  return blocks;
}

/**
 * Merge multiple update_frontmatter tool calls into a single EditBlock.
 * Models often make separate calls per property (e.g., one to remove "aliases",
 * another to remove "level") instead of batching. Merging prevents overlapping
 * diffs on the same frontmatter block.
 *
 * Later operations for the same key win (last-write-wins).
 */
function mergeUpdateFrontmatterCalls(calls: ToolCall[]): EditBlock | null {
  const allOperations: FrontmatterOperation[] = [];
  let targetPath: string | undefined;

  for (const tc of calls) {
    const v = validateUpdateFrontmatter(tc.arguments);
    if (!v.ok) continue; // surfaced to the model via the loop's editError result
    if (!targetPath && v.args.path) targetPath = v.args.path;
    allOperations.push(...v.args.operations);
  }

  if (allOperations.length === 0) return null;

  // Deduplicate: last operation per key wins.
  const byKey = new Map<string, FrontmatterOperation>();
  for (const op of allOperations) {
    byKey.set(op.key, op);
  }
  const dedupedOperations = [...byKey.values()];

  // Use the first call's ID as the block ID.
  return {
    id: calls[0].id,
    searchText: "",
    replaceText: "",
    rawBlock: `[tool_call:${calls[0].id}]`,
    ...(targetPath ? { targetPath } : {}),
    toolName: "update_frontmatter" as const,
    toolArgs: { operations: dedupedOperations },
  };
}

/**
 * Convert a single edit tool call into an EditBlock. Unlike
 * {@link toolCallsToEditBlocks}, this does NOT merge multiple update_frontmatter
 * calls, it keeps one call -> one block so the in-loop review can return one
 * disposition per tool call (the loop's one-result-per-call contract).
 */
export function convertToolCallToEditBlock(tc: ToolCall): EditBlock | null {
  switch (tc.name) {
    case "edit": {
      const v = validateEdit(tc.arguments);
      if (!v.ok) return null; // surfaced to the model via the loop's editError result
      return {
        id: tc.id,
        searchText: normalizeEscapes(v.args.search),
        replaceText: normalizeEscapes(v.args.replace),
        rawBlock: `[tool_call:${tc.id}]`,
        ...(v.args.path ? { targetPath: v.args.path } : {}),
      };
    }
    case "update_frontmatter": {
      const v = validateUpdateFrontmatter(tc.arguments);
      if (!v.ok) return null; // surfaced to the model via the loop's editError result
      return {
        id: tc.id,
        searchText: "", // Resolved later via current frontmatter extraction
        replaceText: "", // Resolved later via applying operations
        rawBlock: `[tool_call:${tc.id}]`,
        ...(v.args.path ? { targetPath: v.args.path } : {}),
        toolName: "update_frontmatter" as const,
        toolArgs: { operations: v.args.operations },
      };
    }
    case "insert_into_note": {
      const v = validateInsertIntoNote(tc.arguments);
      if (!v.ok) return null; // surfaced to the model via the loop's editError result
      // Structural: searchText/replaceText are computed at resolution time from the
      // anchor and the document content (resolveStructuralEditBlocks). Escapes are
      // normalized here so the stored anchor/content match what the document holds.
      return {
        id: tc.id,
        searchText: "",
        replaceText: "",
        rawBlock: `[tool_call:${tc.id}]`,
        ...(v.args.path ? { targetPath: v.args.path } : {}),
        toolName: "insert_into_note" as const,
        toolArgs: {
          anchor: normalizeEscapes(v.args.anchor ?? ""),
          content: normalizeEscapes(v.args.content),
          where: v.args.where,
        },
      };
    }
    default:
      // Unknown write tool, attempt generic search/replace extraction.
      return {
        id: tc.id,
        searchText: normalizeEscapes(tc.arguments.search),
        replaceText: normalizeEscapes(tc.arguments.replace),
        rawBlock: `[tool_call:${tc.id}]`,
        ...(typeof tc.arguments.path === "string" ? { targetPath: tc.arguments.path } : {}),
      };
  }
}
