# Tavily web search

Choose **Settings → Web Search → Tavily** to search with Tavily on any model.
Tavily also reads pages by default. To have the agent read URLs directly, set
**Read pages with** to **Native WebFetch**. The choice takes effect on the next chat turn.

Without a key, the host uses Tavily's free
[keyless access](https://docs.tavily.com/documentation/keyless), which Tavily
describes as "ideal for exploration and light use". It does not publish the
limits. Add a key in Settings or set `TAVILY_API_KEY` to use your Tavily
account's billing and rate limits. A saved key takes precedence over the
environment variable. Saving a key checks it on Tavily's usage endpoint, which
spends no credits. A key that Tavily rejects is an error: Gamut does not go on
without it.

The selection is saved as `webProvider: "tavily"`. It is never chosen
automatically: with no selection, the default is Gamut for signed-in users and
Native otherwise.

## What is sent

Gamut sends search queries and their filters to `https://api.tavily.com` with
the standard Gamut User-Agent. When Tavily is the page reader, it also receives
the URLs agents ask it to read. Tavily's
[privacy policy](https://www.tavily.com/privacy) covers what it keeps. It says
that parts of query data may be used to improve its responses, and that a query
may be passed to another search index when its own has no answer.

## Search

Requested domains, excluded domains and publication dates are sent to Tavily and
enforced again on the returned links, along with the operator's site policy. A
requested domain includes its subdomains. An exclusion such as `*.example.com`
is applied only by the host, because Tavily would also drop `example.com`.
Tavily also takes a domain with a scheme or a path, such as
`github.com/anthropics`. The host checks only the host name of one, and leaves
an exclusion with a path to Tavily, because it covers less than the whole site.
Tavily returns at most 20 results.

The publication date is Tavily's estimate of when a page was published or last
updated. Results without one are kept.

## Page reading with Tavily

Pages come back as markdown. Tavily returns some pages as their HTML source,
whichever options are asked for. The host turns those into plain text
(`html-to-text.ts`), without their links.

Tavily follows redirects and reports the address that was asked for, so the
site policy cannot catch a redirect to a blocked site.

## Errors

A page that Tavily could not read, or returned empty, is an error with Tavily's
short reason. For every other failure the agent gets Gamut's own message, based
on the HTTP status. Tavily's replies at the free limit contain instructions and
offers for the agent, such as signing up or answering questions for more
credits, and those are never passed on.
