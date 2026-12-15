/**
 * Bundled in place of src/api/llm-sdk-bundle.ts (wrangler `alias`). A Worker answers
 * /api/llm/anthropic-sdk.js from its static files before the API (index.ts), so the API's route
 * never runs here and the 0.4 MB SDK stays out of the script.
 */
export const ANTHROPIC_SDK_BUNDLE = ''
