# Human3D project guide

Human3D is a co-op sandbox in 3D: a Node/WebSocket server in `server/`, shared simulation in `shared/`, and a Vite + Babylon.js client in `src/`.

## Commands

- `npm run dev` starts the game server on port 3001 and Vite on port 3000.
- `npm run build` runs `tsc --noEmit` and the production build.
- `npx tsc --noEmit` type-checks the project.

## Assets

- The game downloads no assets at runtime. Bundled models live in `public/models/`.
- Add credits for every model (author and link) in the Credits section of `README.md`.
- Low-poly models matter: terrain, grass and trees use thin instances.

## Searching models on Meshy

When a task needs a 3D model or asset reference, use the workflow in `.agents/workflows/meshy-search.md` (also available as the project skill `meshy-search`).

- Search Meshy tag pages at `https://www.meshy.ai/tags/<slug>` with `read_url` or `web_search`.
- Meshy blocks plain `curl` and Node `fetch` with Cloudflare HTTP 403. Use the Cloud Browser if the read tool fails.
- Confirm CC0 licence, face count and style on the model post page before suggesting it.

## Working rules

- Do not commit, push or release unless the user asks.
- Keep answers brief and in the user's language.
