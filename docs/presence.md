# Presence: who is here now

Presence shows which session, dashboard or other agent page each signed-in person has open **right now**. The session and dashboard headers and the session rows on an agent's home use it to show who is in a place now, next to who took part in a session earlier. It is a live hint: nothing is written to the database and a departed tab keeps only its ordering information for one TTL. The code is in `src/shared/lib/presence/` (schemas, the store, and whose records a read looks at), `src/api/routes/presence.ts` (the two routes), `src/renderer/hooks/use-presence.ts` (the heartbeat and the read) and `src/renderer/hooks/use-presence-details.tsx` (what a page adds).

Auth mode only. Desktop sends and shows nothing. The rows below show only for an agent a second person can open (the rule the member stack uses).

## Where it shows

| Surface | What it shows | Reads |
|---|---|---|
| A session's header (`SessionPresenceRow`; the row is `PresenceRow` in `presence-row.tsx`) | Who is in the session now (people, then agents waiting on its answer), who took part, and a list of everyone | Presence, the session, the members |
| A dashboard's header (`DashboardPresenceRow`) | Who has the dashboard open now, and a list with who has access | Presence, the members |
| The session rows on an agent's home (`RelatedSessions`, the same `PresenceRow` at `sm`) | Who is in each session now (people, then agents waiting on its answer, as the header shows them), then who wrote in it | Presence, once for the whole list (`usePeopleHereBySession`), and the session list (who wrote, and who waits) |

Agent Home shows the three newest sessions from the sidebar's six-row cache. The same request returns the total visible session count. When more sessions are available, expanding the list, filtering it or sorting oldest first loads the rest of the rosters.

Nothing else shows presence. The sidebar does not: an agent's member faces there and on its home say who has access, and its session and dashboard rows carry no faces.

The header rows leave the viewer out, who knows they are there. The rows on an agent's home draw the viewer like anyone else: that page is not the session, so they are here only when another tab of theirs is. A row fades everyone who is away, as the session's header does, so a session nobody is in shows every face faded.

## The three states

| State | Comes from | Where it shows |
|---|---|---|
| **Here now** | Presence (this document), and the agents waiting on the session's answer | The row of faces, in full color and first; the list's first group |
| **Took part** | `message_author`: who wrote in the session, people and other agents (`getSessionRosters`) | The row, faded; the list's second group, with when they last wrote |
| **Has access** | The agent's members and member agents | The list's third group only |

Everyone is in exactly one group (`buildPresenceRoster`, `src/renderer/lib/presence-roster.ts`). How a face of each kind is drawn is one table, `AVATAR_FACE_KIND_CLASS` in `user-avatar-stack.tsx`: change the drawing there.

## Rules

- **Everyone who is on an agent is shown on it, Viewers included.** A location on an agent counts when the reporter can open it (`AgentRead`'s policy). There is no way to be there without being shown, and no personal off switch.
- **A reader never learns of a location on an agent they cannot open.** A person's record says where they are everywhere; a read of agent X keeps only their tabs on X, and only for people who can open X. This is the one rule that must never be wrong, and tests pin it (`presence-store.test.ts`, `presence.integration.test.ts`).
- **"Here" means the tab is visible, not merely open.** A hidden tab says "left" at once. Browsers slow timers in background tabs, so a hidden tab that kept renewing would flicker between here and away.
- **The session's own agent is never in the row.** Other agents that wrote in the session took part.
- **People can be here, and so can agents waiting on a session.** An agent whose session invoked this one and waits for it to finish (an open session wait, `src/shared/lib/session-waits`) is here in it. Nothing else reports for an agent.
- **No history.** There is no "last seen". "Took part" comes from messages everyone in the session can already read.
- **The feed event is a hint.** It identifies the agent and may carry a move for one person. Authorized snapshots reconcile missed events.

## How it travels

1. **Report.** The heartbeat at the app root follows the router. A visible tab on an agent sends `POST /api/presence` with `{ state: 'here', tabId, sequence, location, details? }` when it arrives, again every 30 s (`PRESENCE_HEARTBEAT_MS`), and at once when its route or its page's details change. It sends `{ state: 'left', tabId, sequence }` when the tab hides, closes or leaves agent pages (`usePresenceHeartbeat`). Moving between agent pages sends one `here` with the new location so the server moves the tab in one write. `tabId` is random per tab, so one person's second tab does not remove the first. Reports carry a per-tab sequence. A leave uses a keepalive request. The server retains its sequence for one presence TTL and ignores overtaken reports, including an arrival delivered after the tab closed.
2. **Location.** Any route (`presenceLocationOf`): `session` (an agent and a session id), `dashboard` (an agent and a dashboard slug), `agent` (any other page of an agent, `page` being the route's view kind: `home`, `secrets`, `task`, never an id), or `app` (a page outside every agent: `home`, `notifications`). The server still accepts `app` locations from older clients. The browser suspends the heartbeat on these pages because they have no readers. A location on an agent must be one the reporter can open (403 otherwise), on an agent that exists (404), and a session must be one of that agent's own (404). The server stores the agent's id, which reads are keyed by.
3. **Hold.** `reportPresence` keeps one strong AppState record per person (`presence:user`, key part the user id) with an entry per visible tab: the location, the details, `since` (when the tab came to this location, kept through renewals) and `expiresAt`. Only that person's tabs write it, each change one conditional write through `reduceRecord`, so two of their tabs reporting at once cannot lose each other's entry. A tab counts for 75 s (`PRESENCE_TTL_MS`) from its last renewal; the record expires 75 s after its last write.
4. **Announce.** `reportPresence` compares what each agent's readers would see of the person before and after (their places on it, with details) and names the agents that differ. The route publishes `agent_presence_changed` on each of those agents' channels of the global feed: both agents when a tab moves from one to another. A renewal or second tab in the same place sends a hint only when the visible details or arrival order changes. A page outside every agent has no readers. The notifications stream rechecks access before sending a move.
5. **Read.** On initial load or when a hint cannot update a cached roster, browsers fetch `POST /api/agents/presence/batch` (`useAgentPresence`; requests of one tick are sent together). For the agents the reader can open, one query finds the people who can open them (`peopleWhoCanOpen`: members of any role, and admins), one `getMany` reads those people's records, and of each only the live tabs on that agent are kept (`readPresence`). Each agent answers for itself (200 with the people, each with their place and details, in the order they arrived; 403; 404), with each person's name and image, so someone who is here without being a member (an admin) still has a face.

## When a move can update the cache

The server numbers visible changes for one person on one agent in the conditional write that accepts a report. Their tabs there share an `order` with a random 96-bit `generation` and an increasing integer `sequence`. A quiet renewal or duplicate tab in the same place keeps that order. The sequence starts at zero on arrival. A new visit starts a new generation. The tab's own report sequence still rejects overtaken requests. AppState revisions remain opaque.

When one agent changes and the person's state has no details, the optional `move` can carry their user ID, order, and all their visible places **on that agent** with the first arrival time at each. Two tabs sharing a session produce one place. An empty list means the person left. A first arrival carries its order so a reconnect snapshot that already includes it can ignore the duplicate. When the profile is missing the browser still needs a read.

Changes on several agents use plain hints. Details, expired tabs on the affected agent, missing or inconsistent ordering, and an exhausted sequence restart the generation and take the plain hint path. Readers never compare sequences across generations. A writer that only understands the earlier random `version` field may drop `order`. Either version can read the other one's record and fall back to an authorized read.

- A tab adds its random report ID as `presenceTab` on the existing notification stream. The server subscribes to a private `events:presence:interest` topic keyed by a digest of the user, login and tab. The `connected` greeting advertises `presenceInterest: true` after setup. An already reporting visible tab renews when it sees this greeting, including on reconnect.
- An accepted sequenced report publishes just the agent ID (or null on departure), sequence and original 75 s expiry to this topic. A stream ignores older sequences. Missing a report can cost a refresh. Missing a departure may cause extra checks until the next report or expiry. This signal only routes events and never grants access.
- Old relays pass through unknown fields using a cached access list. They and clients without a tab ID get a location-free hint on the original agent channel. Upgraded tab streams skip hints marked `legacyOnly: 'state'` and also follow `events:feed:presence:state` for the same directly shared agents. A distinct topic and marker let relays that handle the previous move format receive a plain hint in either direction. All streams still receive internal callbacks. Only streams watching the agent attempt to send a location.
- Before sending a location, the stream checks that its login is still valid, the reader still has a direct grant and each reporter still has access by grant or admin role. The first move waits 100 ms so nearby moves can share one SQL statement per stream and agent. Arrivals during the query need a fresh check. After the query, the server checks the login expiry and tab interest again. Membership notices discard pending moves. If more than 64 moves wait, the stream discards the batch and sends one plain hint when the pending check settles. Overflow cannot start another concurrent check. A failed authorization query reports an error without query parameters and routes one location-free hint through the access gate if the queue is still current. Explicit denials stay silent.
- The browser replaces all rows for a known person on that agent only for a newer sequence in the same generation. The complete list makes gaps safe. Older sequences and duplicates do nothing, including a departure for someone already absent. The browser retains the profile and sorts by arrival time and user ID. The server breaks ties for one person's simultaneous arrivals by place key. An absent cache stays absent.
- A plain hint, malformed move, missing profile or incomparable state immediately marks the roster stale. This prevents a delayed move from an earlier visit changing the roster while the 500 ms confirmation is queued. If focus or remount already started or finished a fresh read, the confirmation skips it.
- Each presence read has a 10 s deadline so a stalled request can retry through TanStack Query. Canceling one read leaves other active reads in the batch intact. A steady stream of moves must let initial loads and polls finish. The browser holds up to 64 moves for the exact pending read and applies them together if the snapshot supports the entire sequence. A plain hint, incompatible snapshot or overflow schedules one coalesced refresh. Replacement queries never inherit the batch. Reconnects and membership changes still cancel outdated reads. Hidden tabs defer invalidated reads until visible. Patches preserve the last snapshot time and the next 60 s poll, so missing events and quiet expiry still reconcile on busy agents.

The existing feed follows direct grants. An admin who can open an agent implicitly can read and report there but can miss its live changes until the next batch.

## Agents waiting on a session

The session read and the session list both return `agentsHere` in auth mode: the other agents with a session waiting on this one's answer, each once, in the order its first wait opened. Both come from `getAgentsWaitingOnSessions`, so a session's header and its row on agent home always name the same agents. It is two statements however many sessions: the waits on the requested session keys (`sessionWaits.waitingOn`, through both columns of the `(kind, on_key)` index), then the waiting agents' names and faces. The list leaves `agentsHere` out for a session nobody waits on. The session header and agent home rows list them under Here now after the people. Opening or closing a wait publishes `session_updated` for both the waiting session and the one it waits on (`announceWaits` in `wait-notices.ts`); that refetches the session and the agent's session list, so both update without a reload.

## Details

A page adds slow state to its own tab's report with `usePresenceDetails({ typing: true })` (`use-presence-details.tsx`). A provider at the root holds what the mounted pages set, the last one on top; the heartbeat reads it when a report goes, sends it at once when it changes and with every renewal, and readers of the agent get it on the person's entry (`details`), from the tab of theirs renewed last in that place. It is a flat map of at most 16 names to short scalars, 1 KB as JSON (`presenceDetailsSchema`); the server refuses a report whose details do not fit, so the hook leaves such details out with a warning instead of sending them.

Every change of details is a report, a write and a refetch by everyone reading the agent. High-rate data, such as a cursor's position, must not go through it: cursors have their own topic. No page sets details yet; named typing will be the first.

## Leaving

- A clean leave (hidden tab, closed tab) is announced at once. A move is announced on the agents it left and reached.
- Otherwise the tab runs out after 75 s. Expiry runs nothing: readers leave it out by the clock, and the person's own next report from another tab drops it and announces it. A person whose only tab ran out (a closed laptop) writes nothing more, so readers learn from their own refetch, every 60 s: up to about 135 s after the last report.
- A person removed from an agent drops off it at once: they are no longer among the people a read looks at, and the membership event prompts the remaining viewers to read again.

## Limits

- One person holds at most 16 tabs (`PRESENCE_TABS_PER_PERSON_MAX`). The tab id is the browser's to choose, so without a bound one person could grow their own record without end. A new tab past it takes the place of their tab that runs out soonest. Only visible tabs report, so honest use stays far below it. Another person's tabs are never touched.
- Only a person's own tabs write their record, so compare-and-set retries are rare. A write that loses all 64 is not kept: the route answers as usual and the tab's next heartbeat tries again.
- One person may post 240 reports a minute over all their tabs (`PRESENCE_REPORTS_PER_MINUTE`, a fixed window keyed on the user id). Past it the route answers 429 until the window ends, and the tabs run out by themselves if it lasts.
- A read of an agent costs one query for its people and one `getMany` of their records, whatever they are doing. Fine at team size; an agent shared with thousands reads thousands of keys per read.
- Each visible signed-in tab on an agent renews every 30 s with one small write to the person's own key.
- Entry expiry is judged by the clock of the process that reads, against a time another process may have written.
- Changes that require a snapshot can still make every active viewer read the full agent roster. The browser coalesces these hints over 500 ms.
- A dashboard slug in a report is not checked against the agent's dashboards: that would cost a workspace listing per heartbeat. Two people on the same mistyped dashboard URL therefore show to each other in that page's header, and to nobody else.
- A dashboard opened outside the app's own page (its own window in the desktop app, or a new browser tab) has no header and reports nothing: the people looking at it there are not shown as here.
- The iOS app sends no heartbeat, so its users are never shown as here.

## What is signaled

A report that is not kept would otherwise look exactly like a person who is not there. Each one sends a warning through `captureMessage` (`signalPresenceReportDropped`, the reporter in `src/shared/lib/error-reporting/`), tagged `service: presence`, `operation: report`, the agent's slug when the location was on one, and a `reason`:

| Reason | When |
|---|---|
| `write-contended` | A write lost all 64 attempts to the same person's other tabs |

The tags carry nothing about the person: no user id, email, session id or tab id. A report refused by the rate limit is answered 429 and not signaled. The browser reports nothing of its own: a failed or refused report is swallowed there (`post` in `use-presence.ts`), and the tab runs out.
