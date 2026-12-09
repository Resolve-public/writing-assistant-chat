# OpenAI Responses stream fixtures

Raw server-sent event payloads, in order, as the Responses API streamed them during the
2026-12-09 capture run (Responses client plan, Stage 0; the compact record is
`docs/work/rfcs/references/openai-responses-api/probe-2026-12-09/run-6-responses-capture.json`).
Prompts were invented; no vault text.

Sanitized: every `id`, `call_id`, `item_id` and `previous_response_id` is replaced by a
consistent `<prefix>_fixture_<n>`, `encrypted_content` by a short marker, and `user`,
`safety_identifier` and `prompt_cache_key` by null. Nothing else is changed.

| File | Model, probe | What it covers |
|---|---|---|
| `reasoning-then-call.json` | gpt-5.6-terra, `size:1` | a reasoning item, then a namespaced function call with streamed arguments |
| `two-reasoning-then-answer.json` | gpt-6.1-terra, `image:answer` | two reasoning items, then a message with `phase: "final_answer"` |
| `cut-off-by-cap.json` | gpt-5.4, `cap` | reasoning, then a message cut off: `response.incomplete`, `max_output_tokens` |
| `plain-message.json` | gpt-4.1, `tool:answer` | a non-reasoning model's message, no `phase` |
| `with-keepalive.json` | gpt-5-nano, `turn2:other` | a `keepalive` event mid-stream |
| `out-of-credit.json` | **reconstructed** | the in-stream credit refusal: event order and error body as run 1 recorded them (`run-1-no-credit.json`); the response objects are cut down, since run 1 kept only event types |
