# Keenable web search

Choose **Settings → Web Search → Keenable** to search with Keenable. Keenable
also reads pages by default. To have the agent read URLs directly, set **Read pages with**
to **Native WebFetch**. The choice takes effect on the next chat turn.

Without a key, the host calls Keenable's public endpoints
(`https://api.keenable.ai/v1/search/public` and `/v1/fetch/public`), which are
rate-limited per IP and identify the caller with `X-Keenable-Title: Gamut`.
Add a key in Settings or set `KEENABLE_API_KEY` to use your Keenable account's
limits at `https://api.keenable.ai/v1/search` and `/v1/fetch`. A saved key
takes precedence over the environment variable. Saving a key runs a
one-result search to check it.

The selection is saved as `webProvider: "keenable"`. With no selection, the
default is Gamut for signed-in users and Native otherwise.

The host sends the query, the result count (capped like every vendor), the
requested and excluded domains and the publication date range. One requested
domain goes in `site`; two to ten are added to the query as
`(site:a OR site:b)`. A leading `www.` is dropped, since it names the same site.
Keenable narrows by host only, so a path (`github.com/microsoft`), a `*.`
pattern or more than ten domains are matched on the host from up to 25 results.
`exclude_domains` gets bare hosts only, because Keenable refuses the whole
search over anything else; paths and patterns are removed on the host. The
operator's site policy is applied to returned links as for every vendor. Answer
cards are turned off so every hit is a web result.

When Keenable is the page reader, the host sends it the page URL and asks for
up to 100,000 characters, the host's own cap. Keenable returns 50,000 otherwise.
A page cut at that cap ends with a note giving its full length.

Each call has 25 seconds for all of its attempts. Keenable keeps working on a
call after the client gives up on it, so a timed-out call is not sent again (it
could be billed twice). A failed call is retried once when Keenable's error says
a retry can help within five seconds, or when a 429 or 5xx comes without
Keenable's error body; the keyless hourly limit ends the call at once. Errors carry Keenable's own explanation, plus what the user can
do in Settings when the limit or the key is the cause. A page Keenable could
not read (blocked, missing, empty or private) is an ordinary outcome for the
agent and is not reported as a fault.

[Keenable documentation](https://docs.keenable.ai) ·
[Pricing](https://docs.keenable.ai/pricing) ·
[Data and privacy](https://docs.keenable.ai/data-privacy)
