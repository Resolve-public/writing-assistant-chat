import type { CanonicalToolDefinition } from "../types";

/**
 * The one namespace every tool is sent in on the Responses API (RFC-0019 decision 23).
 * Constant, so the serialized tool superset stays byte-stable for the prompt cache. Calls
 * come back with the bare tool `name` and this `namespace` beside it.
 */
export const RESPONSES_TOOL_NAMESPACE = "vault";

export interface ResponsesFunctionTool {
  type: "function";
  name: string;
  description: string;
  parameters: CanonicalToolDefinition["parameters"];
}

export interface ResponsesToolNamespace {
  type: "namespace";
  name: string;
  description: string;
  tools: ResponsesFunctionTool[];
}

/** The tool superset as one namespace, in the order given. Nothing for no tools. */
export function formatResponsesTools(tools: CanonicalToolDefinition[]): ResponsesToolNamespace[] {
  if (tools.length === 0) return [];
  return [
    {
      type: "namespace",
      name: RESPONSES_TOOL_NAMESPACE,
      description: "The writing assistant's tools for the user's vault.",
      tools: tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
    },
  ];
}
