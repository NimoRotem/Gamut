---
name: mcp-from-code
description: After several connected MCP calls for one request, says that a script can make the rest
triggers:
  - event: PostToolUse
    tool: '@connected-mcp'
after: 5
repeat: once
---
A script can call connected MCP tools too, many in one step. If this request still needs many more of these calls, or the user will want the same work done again, read `/opt/gamut/docs/mcp-from-code.md` and write one. If only a few calls are left, or you have to read each result before deciding the next call, carry on as you are.
