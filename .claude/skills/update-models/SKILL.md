---
description: Check and update to the latest Claude model versions across the codebase
---

# Update Models

Check which Claude models the app offers and bring them up to date.

## Steps

1. **Look for work already under way**: `gh pr list --search "<model name>"` here, and in the `platform` repository for the proxy side. Model releases are often picked up the same day.

2. **Find the current models**: `CLAUDE_BARE_CATALOG` in `src/shared/lib/llm-provider/builtin-catalogs.ts`. The Anthropic, OpenRouter and Platform catalogs derive from it; Bedrock has its own list with region-prefixed ids.

3. **Check the latest models** in Anthropic's docs: the model overview (id, prices, context window, default effort, effort levels), the "what's new" page for the model (settings that now return an error), and the fast mode page (which models, on which platforms).

4. **Present findings** (current and latest ids, prices, behavior changes) and **ask the user** which models to update before making changes.

## What to change

- `src/shared/lib/services/model-pricing.json` — a row per new id. `calculateCost()` returns `0` for a model that is not in the table, so a missing row shows the model's spend as **$0**, silently. A `speedMultipliers.fast` entry only when fast mode exists for the model on the Claude API.
- `src/shared/lib/llm-provider/builtin-catalogs.ts` — a new entry. Move `isLatest`, `isDefault` and `blurb` from the previous version to it; the previous one stays selectable. A bare family alias (`opus`, `sonnet`) resolves to the entry marked `isLatest`.
- `FAST_MODE_CLAUDE_IDS` in the same file — only ids that the Platform proxy's `FAST_MODE_MODELS` (`apps/proxy/src/gateway/speed-mapping.ts` in the `platform` repository) also lists.
- The Platform proxy must have a pricing row for the model first: it refuses Claude models without one.
- Tests and e2e specs that assert the latest or default id: `grep -rn "<previous id>" src e2e`.

## Validate

- Send one live request per new model and provider: a short agent turn, each effort level the entry lists, and fast mode if offered.
- The bundled CLI needs to know the model too (context window, thinking and effort handling), so check that the pinned `@anthropic-ai/claude-agent-sdk` is recent enough; if not, run the `update-claude-deps` skill first. The CLI binary no longer carries readable JS, so grepping it for a model id or an alias table proves nothing: run it and read the request it sends (`.claude/skills/update-claude-deps/stub-api.mjs` is a scripted API for that) or its `system:init` message.
- Do NOT run `npm build` — use typecheck + lint, and the unit tests under `src/shared/lib/llm-provider` and `src/shared/lib/services`.
