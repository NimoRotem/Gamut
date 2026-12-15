# Atlassian agent integration

The agent uses its own Atlassian service account for Jira and Confluence through Atlassian’s MCP.
Jira assignments and mentions can start work after an admin enables webhooks, which need the webhook relay.
Confluence inbound, Bitbucket and Data Center are not supported.

## Setup and identity

1. Add **Atlassian (Jira + Confluence)** in the agent’s integrations.
2. In Atlassian administration, open **Directory → Service accounts** and create an account for this agent.
3. Grant **Jira User** and **Confluence User** access on the intended sites.
4. Create an **OAuth 2.0 credential** with the 17 scopes listed in Gamut’s setup form.
5. Paste the site hostname, client ID and client secret into Gamut.

Setup checks the token, its scopes, the site, the service account identity and the MCP tool list before saving.
One service account belongs to one agent, even across sites.
The credential can access all sites granted to the account, while the configured site selects Jira inbound routing.
Rovo search uses the organization’s credits.

## Incoming work

For Jira inbound, select **Set up webhooks** in the integration’s Event Delivery settings.
In **Jira → System → Webhooks**, create a webhook with the generated URL, click **Generate secret**, and paste that secret into Gamut.
Select **Comment created**, **Issue created**, **Issue updated** and **Issue deleted**.
Use JQL to select projects, without filtering by current assignee or mention.
Gamut shows **Webhook verified** only after checking a signed delivery itself.
Until then, up to 50 deliveries the saved secret does not verify wait in the relay, later ones are dropped, and the integration reports the mismatch.
If you regenerate the secret in Jira after verification, paste the new one into Gamut. Until then Gamut drops deliveries signed with it.
While the webhook relay is unavailable, Jira deliveries wait for it.

Only people can start or continue work.
The agent works with the service account's access, not the requester's, so the owner approves who may start it.
The first person to start it is approved automatically. Anyone else who assigns or mentions the agent waits in the integration's **People** card until the owner approves them, and their request is dropped without a reply in Jira. Plain comments from people not yet approved are ignored.
Blocking a person also stops their requests that have not started yet.
Turning off **Require approval for new people** lets anyone on the Jira site start the agent.
A mention starts work in a new comment, in the description of a new issue, or when an edit adds it to a description. A mention in an edited comment or in a code, noformat or quote block does not.
A person’s new comment needs no mention on an issue assigned to the agent or with an existing session.
An unassignment by someone other than the agent stops work only while the issue remains unassigned to the agent.
Deleting an issue stops work. Closing one does not, and failed issue reads never become stop commands.
An event for an issue the service account can no longer read is dropped.
The agent publishes replies through its MCP identity. Its ordinary assistant output stays in Gamut.

## Outbound access and lifecycle

Tokens stay on the host and are renewed on demand.
MCP discovery refreshes on connect and on incoming work. While the tools are unavailable, incoming work waits in the relay and retries.
A credential Atlassian refuses to mint a token for pauses the integration until it is reconnected with credentials for the same service account. Reconnecting resumes it.
Deleting the integration releases its relay URL. It does not delete the Jira webhook or the service account.

## References

- [Jira Cloud webhooks](https://developer.atlassian.com/cloud/jira/platform/webhooks/)
