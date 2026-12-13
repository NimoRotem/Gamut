# Context.dev web search

Choose **Settings → Web Search → Context.dev**. If the host already has
`CONTEXT_DEV_API_KEY` or a saved key, selecting the provider activates it.
Otherwise, enter a key and choose **Save and switch**. Your current provider
stays active until validation succeeds. The change takes effect on the next
chat turn. Agents continue to read pages with native WebFetch.

A saved key takes precedence over the environment. Removing it uses the
environment key if available. Removing the last key from an active Context.dev
configuration restores automatic selection (Gamut when signed in, otherwise
Native). If a configured key is rejected during search, the request fails
without switching providers or retrying anonymously.

The host sends queries to `https://api.context.dev/v1/web/search`. Saving a key
verifies search access with a single-result search that uses one credit.
Searches request the caller's result count (default 10, capped at 25) and use
the included descriptions for snippets, up to 800 characters. Gamut does not
request paid Highlights or Markdown. Queries are limited to 500 characters
and responses to 2 MiB.

Bare domain filters cover the host and its subdomains. The host sends both
inclusions and exclusions to Context.dev, then checks every returned URL.
A leading `*.` matches subdomains only. Wildcard inclusions send the parent
domain and filter out the parent locally. Wildcard exclusions stay local so
the parent remains eligible. Filtering can reduce the result count. Schemes
and paths are rejected. The host applies the operator's Allowed sites and
Blocked sites rules separately.

Context.dev supports relative freshness windows and returns no publication
timestamps. For a start date within the past year, Gamut requests a window
covering it. It also includes the requested dates in the query when they fit
and warns the agent to verify publication dates on the source pages.

[Search API](https://docs.context.dev/api-reference/web-scraping/search) ·
[Credit usage](https://docs.context.dev/account/credits)
