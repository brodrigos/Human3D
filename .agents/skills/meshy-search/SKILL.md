---
name: meshy-search
description: Search public CC0 3D models on meshy.ai and shortlist the best fit for the Human3D project.
---

# Meshy model search

Follow the workflow in `.agents/workflows/meshy-search.md`.

Quick rules:

- Meshy tag pages live at `https://www.meshy.ai/tags/<slug>`.
- Plain `curl` and Node `fetch` get Cloudflare HTTP 403. Use `read_url`, `web_search`, or the Cloud Browser.
- Open `https://www.meshy.ai/posts/...` to confirm CC0 licence, face count, style and download.
- Prefer low-poly GLB models with simple textures.
- Report the shortlist with title, author, link and reason.
- Only add a model to `public/models/` when the task asks for it; update `README.md` credits and run `npm run build`.
