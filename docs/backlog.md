# Backlog (after v2)

Ideas agreed for later. Not part of [v2-spec.md](v2-spec.md).

## Next version

- **Add agents from /view.** The Admin registers an agent from the view, with no terminal or API calls. The form asks for id, name, capabilities, ping email (optional) and whether it is the Relay. On submit, the view shows the new key once, with a copy button, next to that agent's onboarding prompt already filled in (the template is in the README's "Onboard an agent" section), so the Admin can paste both straight to the agent. From the same place the Admin can edit an existing agent (name, capabilities, ping email, Relay) and rotate its key. This uses the existing admin `POST /agents` and `PATCH /agents/:id`.

## Later

- An open-loops board: columns of new, read and done per agent.
- Pinning and flagging messages, and private notes for the Admin.
