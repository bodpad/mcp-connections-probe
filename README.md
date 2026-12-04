# mcp-connections-probe

A diagnostic agent for the Insygna platform's MCP connections gateway. For the person calling it, it calls
`{{connections_url}}/<service>/mcp` (MCP Streamable HTTP), forwarding the `X-Insygna-User` header the platform put on
the request, and returns the gateway's raw JSON-RPC answers. It holds no tokens and stores nothing.

## Calling it

Open the worker's address as the person (the platform signs you in and adds `X-Insygna-User`):

- `/` — the gateway address, the declared services, whether the person header arrived.
- `/probe?service=miro` — `initialize` then `tools/list` on that service; `summary` plus every raw step.
- `/probe?service=miro&method=tools/call&tool=<name>&args={"k":"v"}` — one tool call.
- `/probe?service=miro&method=<any method>&params={...}` — any other MCP method.
- `/probe/all` — `tools/list` on every declared service, one summary each.

A person who has not connected a service gets an MCP answer with the link (an `isError` result), not an HTTP error;
an undeclared service is refused by the gateway (403).

## Adding a service

Add two lines to `connections:` in `insygna.yaml` (an id from the platform's MCP Connections catalog):

```yaml
  - service: <catalog id>
    required: false
```

The server reads that list at start, so `/probe/all` covers it. Publish a new release and update the worker.

## Running locally

`CONNECTIONS_URL=https://<platform host>/connect node server.js` — outside a worker the gateway refuses the call (401),
since only a worker's sidecar adds the worker identity.

## Tests

`node --test test.js test-chat.js test-session.js` — which tools the model is given under the 200-tool budget, the tool-result limit
in history, the per-person service list (served from the cache, refreshed in the background, never waited for after the
first listing), prompt caching, the Atlassian cloudId in the prompt, and chat turns against a fake gateway and model
(parallel tool calls, no second listing, MCP sessions reused across turns and reopened when the gateway forgets them),
and the MCP handshake made once per person and service, also for a server that gives no session id (Gmail), and made
again only when the server says it does not know the caller.
No dependencies; the tests are not copied into the image. `ANTHROPIC_BASE_URL` points the model calls elsewhere (the
tests use it).
