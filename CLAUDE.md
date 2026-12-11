# koppeling

A library that host programs mount to offer their operations over MCP to the signed-in office person's agent. The live hosts are `garage-tcs/nfp-elysia` (Elysia) and `garage-tcs/wmstcs` (tRPC); `garage-tcs/Bedrijfs-Portaal` is the identity provider whose tokens every door verifies.

This file holds only what reading the repo cannot tell you. How something works belongs in the code, and a rule a check can hold belongs in the check.

## Outside this repo

- The portal signs every koppeling access token as a JWT (Better Auth's `jwt` plugin with `@better-auth/oauth-provider`, keys at `<origin>/api/auth/jwks`) with `sub` the portal account, `name`, `via` the acting program and `aud` the one door asked for. A koppelingstoken reaches a door only after it is exchanged for such a token.
- The adapters lean on tRPC's `router._def` and on Elysia's router order and its path search from index 11 of the URL, none of which is a published API. On a tRPC or Elysia bump, re-read them; the suite's router tests, whose oracle is `app.handle`, say whether they still hold.

## Rules no check enforces

- Keep every exported type out of a module whose declarations import Effect: the declaration bundle inlines whatever such a module imports, which is why the public types live in `src/door.ts`.
- No real figure anywhere, fixtures included: every price, count and name in `tests/fixtures/` is invented.
