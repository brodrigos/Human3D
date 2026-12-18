# Meshy model search workflow

Use this workflow when the task needs a 3D model, a model idea, or a replacement asset from [meshy.ai](https://www.meshy.ai).

## 1. Define the asset

Write down what the game needs before searching:

- Object and setting: for example "low-poly grass tuft for voxel ground".
- Style: realistic, stylized, low-poly.
- Budget: prefer low face/triangle counts. Large models slow the game and need simplification.
- Output: GLB, static mesh, CC0 licence, real-world size in metres.
- Animation: only if the game will use it.

## 2. Search public models

Meshy blocks plain HTTP clients (`curl`, Node `fetch`) with Cloudflare HTTP 403. Use the agent's web tools or the Cloud Browser instead.

Make a tag slug from the query: lowercase, remove accents, replace spaces and punctuation with `-`.

```text
Grass Tuft -> grass-tuft
Pine Tree  -> pine-tree
```

Tag page URL: `https://www.meshy.ai/tags/<slug>`

1. Call `read_url` on the tag page and ask for model names, authors, links and counts.
2. If `read_url` returns HTTP 403, is empty, or has no useful results, call `web_search`:
   - `site:meshy.ai/posts <query> 3D model CC0`
   - `site:meshy.ai/tags/<slug>`
3. If the tag page is missing or more results are needed, use the Cloud Browser:
   - Open `https://www.meshy.ai/tags/<slug>` in browser mode.
   - Wait for the heading `Free ... 3D Models`. Cloudflare may show `Just a moment...` first.
   - Dismiss the promo dialog with `Maybe later` if it appears.
   - Run this extractor with `preview_debug` (`action: "evaluate"`):

```js
(() => {
  const seen = new Set();
  const out = [];
  for (const a of document.querySelectorAll('a[href^="/posts/"]')) {
    let card = a.parentElement;
    while (card && !card.querySelector('a[href^="/@"]')) card = card.parentElement;
    if (!card || seen.has(a.href)) continue;
    const title = card.querySelector('h3 span[data-c="CardTitle"]')?.textContent?.trim();
    if (!title) continue;
    seen.add(a.href);
    out.push({
      title,
      author: card.querySelector('a[href^="/@"]')?.textContent?.trim() || '',
      url: a.href,
      likes: card.querySelector('[data-testid="community-post-card-like-btn"]')?.textContent.replace(/\s+/g, ' ').trim() || '',
      collections: card.querySelector('[data-testid="community-post-card-collect-btn"]')?.textContent.replace(/\s+/g, ' ').trim() || '',
    });
  }
  return out;
})()
```

The tag page has 24 cards. Older or less common tags may have no page; use `web_search` in that case.

## 3. Open the best candidates

Pick 3 to 5 promising models and call `read_url` on each `https://www.meshy.ai/posts/...` page. Confirm:

- Licence is **CC0** (shown on the post page).
- Face/triangle count and vertex count fit the asset.
- Model matches the request and has no background, floor or extra props.
- Texture and style fit the game. Prefer simple flat or baked PBR textures for this project.
- Download is available. Meshy can require a login.

Tell the user the shortlist with title, author, link, why it fits, and any poly-count or licence caveat. Keep the reply in the user's language.

## 4. Add the chosen model (only if the task asks for it)

- Save the file under `public/models/` and use it through `src/assets3d.ts`.
- The game must download nothing at runtime.
- Simplify, resize and re-centre the model with its base on the ground. Keep the triangle count low because grass and terrain use thin instances.
- Add or update the credit in `README.md` with author and Meshy link.
- Keep a primitive fallback in `src/models3d.ts` when the model matters for gameplay.
- Run `npm run build` after the change.
- Do not commit, push or release unless the user asks.
