# Human3D

A 3D port of [human](https://github.com/brodrigos/human), the co-op top-down sandbox. The shared map and the server come from it; the client now draws a perspective 3D world with smooth terrain, water, trees, buildings and a day/night cycle. Built with [Babylon.js](https://www.babylonjs.com/) and TypeScript. The environment models are CC0 assets from [3D Valley](https://3dvalley.com/library) and [Meshy](https://www.meshy.ai/), the grass tuft is generated in this repository, and the player is a CC0 character by [Vuena](https://vuena.itch.io/blocky-characters-free-sample), all bundled in `public/models/`; the game downloads nothing at runtime and falls back to Babylon primitives if a model fails to load.

![The coast at noon](docs/screenshot.png)

![Night by the torch](docs/night.png)

## What is in the game

- **One shared map**: the world grows as you explore. Each side gains a new band when someone gets close to the edge.
- **Islands and sea**: deep ocean separates the lands. You can walk into the water on foot, or use a boat to cross it faster. The smooth voxel ground continues under the sea. Water is level `0`: land above is positive, and everything below the water is negative.
- **Deep earth**: the earth goes down to `-200 m`. The **Level** readout in the HUD shows your height: positive above the sea, negative below it.
- **Biomes**: plains, forests, deserts and mountain ranges, each with its own ground color and resources.
- **3D camera**: a perspective view that follows your character. Zoom with the wheel, drag with the middle mouse button to look around, and press `Q` (or the minimap buttons) to turn the view 90°. The minimap turns with it.
- **Smooth voxel terrain**: the ground, holes and tunnels are one continuous voxel surface. **Dig** (`E`) carves a smooth ball of earth from any material with no tool needed. **Fill** (`R`) puts a ball of soil back, at no cost, to close a hole or raise the ground. **Level** (`L`) cuts or fills the area around the click to match the height you click, at no cost. The surface is solid: walk into a tunnel or cave and the walls and ceiling stop the body.
- **Natural caves**: winding caves run under the land and through the deep rock. Some open at the surface on high ground; others are found by digging. The torch turns on by itself underground.
- **Ore underground**: the surface holds only loose stones. Ore veins are divided by depth layer: **coal** in the shallow rock (above `-18 m`), **copper** in the middle layer (`-18 m` to `-90 m`) and **iron** in the deep layer (below `-90 m`, down to `-200 m`). Dig the rock around them to take the ore.
- **Terrain drawn near the player**: only the terrain chunks inside a radius around the player are drawn. The default is 48 m. Change it with the slider in the Help panel (`H`) or with `?radius=32` in the address bar. The setting is saved in the browser.
- **Trees, stones and saplings**: chopping a tree gives wood and 3 saplings, but it does not grow back. A planted sapling becomes a new tree. Loose stones on the surface do not come back either.
- **Crafting chain**: rope, stone hatchet, pickaxe, plank, brick, charcoal, copper bar, wire, hammer and boat.
- **Buildings**: campfire, workbench, floor, wall, shared chest and a furnace that smelts copper.
- **Eras and discoveries**: Hands → Stone → Fire → Ceramics → Copper.
- **Boat**: crosses the sea and reaches the islands. Get in and out with `V` or the **Boat** button.
- **Day and night**: an 8-minute cycle with a moving sun and moon, stars, real-time shadows, a torch in your hand and warm light from campfires and furnaces. The torch appears in the player's hand whenever it is dark: at night outside, or under an earth roof inside a cave or tunnel. `?hora=22` freezes the clock at a given hour.
- **Multiplayer**: several players in the same room, with an invite link, chat and a world saved on disk.
- **Keyboard and mouse on desktop; joystick, Jump button, touch look, pinch to zoom and on-screen buttons on iPhone.**

## Differences from the original

- The 2.5D canvas renderer is replaced by a Babylon.js 3D scene (`src/render3d.ts`), a loader for the CC0 models (`src/assets3d.ts`) and primitive fallbacks (`src/models3d.ts`).
- The server, the UI, the crafting and the chat are reused from the original.
- The terrain is a continuous smooth voxel surface with slopes, dug holes and tunnels, and a water surface with depth-based color and foam.
- The original's 2.5D-only effects (for example, torch shadows shaped like trees) are replaced by real-time sun shadows and a point-light torch.
- The camera is perspective instead of isometric, so the same controls feel different: the wheel zooms, the middle button pans and `Q` turns the view.

## Requirements

- Node.js 20 or newer (tested with Node 24).
- npm 10 or newer.
- A browser with WebGL 2 (Chrome, Safari, Firefox). On iPhone, an up-to-date Safari.

## Install and run in development

```bash
git clone https://github.com/brodrigos/Human3D.git
cd Human3D
npm ci
npm run dev
```

Open `http://localhost:3000`.

`npm run dev` starts two processes:

| Process | Port | What it does |
| --- | --- | --- |
| Vite | 3000 | Serves the client and reloads on save. Forwards `/ws` to the server. |
| Game server | 3001 | Authoritative simulation, WebSocket on `/ws` and files in the `data/` folder. |

To play on an iPhone on the same Wi-Fi network, open `http://YOUR-COMPUTER-IP:3000`. Vite already listens on `0.0.0.0`.

## Build and production

```bash
npm run build   # checks the types and builds the client into dist/
npm start       # serves dist/ and the WebSocket on the same port
```

By default the server uses port `3001`. To change it:

```bash
PORT=8080 npm start
```

Open `http://localhost:8080`. In production, put a reverse proxy (Caddy, Nginx) in front and forward the `/ws` path too, with WebSocket support. Without it the game opens but does not connect.

### Self-hosted (free)

Build and start the production server on your computer:

```bash
npm ci
npm run build
npm start
```

The server listens on port 3001 on all interfaces (`PORT` changes it).

- **Same Wi-Fi**: open `http://YOUR-COMPUTER-IP:3001` in Safari on the iPhone. The computer and the iPhone must be on the same network.
- **Outside your home (Cloudflare Tunnel)**: install `cloudflared` and run `cloudflared tunnel --url http://localhost:3001`. Open the `https://...trycloudflare.com` address it prints on the iPhone. The tunnel forwards HTTP and WebSocket, needs no account, and prints a new address each time it starts. Keep the computer on while playing.

Room saves go to `data/rooms/<room>.json` in the project folder, or to `DATA_DIR/rooms/<room>.json` when `DATA_DIR` is set.

### Render free preview

`render.yaml` defines a free web service with no persistent disk. In Render, choose **New → Blueprint**, select this repository and apply it. Every push to `main` redeploys the service automatically. Render gives an HTTPS URL (`https://human3d-brodrigos.onrender.com`) and handles WebSocket (`wss://`) on the same port. Open that URL in Safari on the iPhone.

The free service sleeps after 15 minutes without traffic, so the next visit can take about a minute. Without a disk, the world and its saves reset on each restart or deploy. For a world that persists, use the self-hosted setup above. The game has no login, so use an unguessable room name.

The server has a health check at `GET /health`, which answers `{"ok":true,"rooms":[...]}`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Client and server together, with reload. |
| `npm run dev:client` | Only Vite on port 3000. |
| `npm run dev:server` | Only the server, with reload, on port 3001. |
| `npm run build` | `tsc --noEmit` then `vite build`. |
| `npm start` | Production server, serves `dist/`. |
| `npm run typecheck` | Type check only. |

## Environment variables

| Name | Default | Use |
| --- | --- | --- |
| `PORT` | `3001` | HTTP and WebSocket port of the production server. |
| `DATA_DIR` | `data` | Folder for persistent saves; rooms are stored in `DATA_DIR/rooms`. |

## How to play

When the game opens, type a name and a room. Use the **Copy invite** button to send the room link to your friends: anyone who enters through the link lands in the same world.

### Keyboard and mouse

| Control | Action |
| --- | --- |
| `W A S D` or arrows | Walk (up goes up the screen, also after a view turn) |
| Hold `Shift` | Run |
| `Space` | Jump · the body lands on the ground below; a press just before the landing, or just after leaving the ground, still jumps |
| Left click | Gather resource · use building |
| Wheel | Zoom the 3D camera |
| Middle drag | Move the view over the land (walk to come back) |
| `C` | Crafting |
| `B` | Build |
| `E` | Dig mode |
| `R` | Fill mode |
| `L` | Level mode |
| `V` | Get in or out of the boat |
| `Q` | Turn the camera 90° |
| `First person` button | Switch to eye level; the mouse looks around and the crosshair selects |
| `P` | Switch between first and third person |
| `Enter` | Chat |
| `Esc` | Close panel or cancel |
| `H` | Help |

### Touch (iPhone)

- The **joystick** (bottom left) walks in any direction, relative to the screen like `W A S D`. Push it to the edge to run.
- The **Jump** button (bottom right) jumps. A tap just before a landing is kept, like `Space`.
- Drag the world in first person to look around; pinch to zoom.
- Tap a resource or a building to use it; tap open ground to walk there.
- The **Craft**, **Build**, **Dig**, **Plant**, **Boat**, **Rotate**, **Chat** and **?** buttons are on screen above the joystick and Jump.
- The **First person** button and `P` switch between first and third person in both directions.

### Digging and finding ore

1. While the game is being tested, no pickaxe is needed to dig any material: rock, coal, copper and iron all give way with bare hands.
2. Tap **Dig** (or press `E`) and click, hold or tap the target near you. Each hit digs a smooth 0.85 m ball of earth and gives the materials it removed: **Soil** from earth and clay, **Stone** from stone, and **Coal**, **Copper Ore** or **Iron Ore** from the pockets in the rock. The surface has only loose stones: all coal, copper and iron lie underground, also below the sea.
3. **Fill** (or press `R`) puts a 0.85 m ball of soil back where you aim. It costs no soil. Use it to close a hole or raise the ground.
4. **Level** (or press `L`) flattens a 1.6 m radius patch around the point you click to that point's height. It cuts bumps and fills holes in one click, and costs no soil. Digging out the cut part still gives its materials.
5. Dig into a hill or the ground to open a tunnel or to reach a natural cave. Natural caves also open at the surface on some high ground. Walk inside: the floor holds you, and the walls and ceiling stop you. A jump inside stops the head below the roof.
6. Ore veins follow the depth layers: coal above `-18 m`, copper from `-18 m` to `-90 m`, and iron below `-90 m`. The earth goes down to `-200 m`.
7. Inside a cave or tunnel the roof blocks the sun. The torch appears in your hand whenever it is dark: at night outside, or under an earth roof after digging into a hill or the ground.
8. The terrain, natural caves, every hole, every fill and every level edit are shared with all players and saved with the room.

### Trees, stones and saplings

- A tree gives 2 Wood, 1 Stick and 3 Saplings. It does not grow back.
- Open the **Dig** panel and choose **Plant**, then click empty grass, forest or hill. It costs 1 sapling and a tree grows. Trees are at least 3× taller than before.
- You cannot plant in a hole: fill it first.
- Loose stones on the surface do not come back after you take them.

### Boat and islands

1. Make a workbench (8 Wood and 4 Stone).
2. Craft a **Boat** at the workbench: 10 Wood and 3 Rope.
3. Stand on a beach with water up to 3 tiles away and press `V` (or tap **Boat**). You get in the boat.
4. At sea, walk with `W A S D` or the arrow keys. Gathering, digging and building are blocked while you are in the boat. You can also walk into the water on foot.
5. When you reach an island, press `V` again. You step out on the first free ground near the boat.
6. The boat stays in your inventory: it is not lost in the water. To go back, get in again near the shore.

Iron pockets also lie underground; iron tools are for the next phase.

## Smooth voxels (the prototype, now in the game)

The smooth-voxel dig from the prototype is now the game's terrain: `shared/voxel.ts` holds the volume (0.5 m cells, materials, natural caves, dig/fill spheres, ray march, roof test) and `shared/mesher.ts` extracts the Surface Nets skin. The water surface is y = 0; the earth goes down to y = -200. Ore veins are split over three depth layers. Natural caves come from a seed-based 3D noise field, so the server and every client generate the same caves. The server owns the volume and the player physics on the field; every dig or fill sphere goes to all players and is saved in the room. The client builds the same volume from the room world but meshes and draws only the chunks inside the configured radius around the player (default 48 m; slider in Help or `?radius=`). It re-meshes only the drawn chunks an edit touched, and drops chunks when the player moves away. The volume keeps a list of the chunks that can hold a surface (ground, edits and caves), so solid-empty chunks are never meshed.

- **Dig** (`E`, then click, hold or tap) carves a 0.85 m ball of earth where you aim. **Fill** (`R`) puts a ball of soil back, at no cost. **Level** (`L`) clicks the ground to cut or fill the area around it to that height, at no cost. These terrain tools need no tool while testing.
- The torch is shown in the player's hand and lights the walls whenever it is dark: at night outside, or under an earth roof after digging into a hill or the ground.
- `/prototype.html` stays as a standalone test page for the original prototype (seed 2024, 80×80 island, natural gully, radius `P`/`M`/`G` and FPS counters). It uses its own copy of the volume code in `src/proto/`.

## Project structure

```
index.html          Game page and interface text
src/                Client
  main.ts           Entry point, player input, network and modes
  render3d.ts        Babylon.js scene: voxel terrain streamed near the player, water, sky, lights, camera
  assets3d.ts       Loads the CC0 GLB models and converts their materials
  models3d.ts       Models and fallbacks: trees, rocks, resources, buildings, players, boat
  state.ts          Local state and application of server ticks
  ui.ts             Panels, hotbar, chat, toasts and help
  net.ts            WebSocket with reconnect
  daylight.ts       Day/night clock
  icons.ts          Item and action icons
  style.css         Interface style
server/             Server
  index.ts          HTTP, WebSocket and tick loop
  sim.ts            Room: world, players, gathering, digging, crafting, save
shared/             Code shared by both sides
  constants.ts      Simulation constants and ranges
  data.ts           Items, recipes, buildings, eras
  types.ts          Types and client/server messages
  worldgen.ts       World generation and relief
  voxel.ts          Smooth voxel volume: layers, ore veins, natural caves, dig/fill spheres, ray march, roof test
  mesher.ts         Surface Nets mesher for the voxel chunks
docs/               Screenshots used in this README
public/models/      CC0 GLB models from 3D Valley, Meshy and other CC0 packs
```

The server has the last word: the client only asks for actions and draws the state it gets, at 15 ticks per second.

## World saving

Each room is saved to `data/rooms/<room>.json` every 30 seconds and when a player leaves. The file holds the map seed, the current world size, the smooth voxel dig and fill edits, the planted trees, the gathered resources, the buildings, the discoveries, the chests, the furnaces, the boat and the inventories.

The map grows on the server and each client rebuilds the new ground from the same seed. That keeps the world the same for everyone, even after it grows a lot.

To start a new world, delete the room file with the server stopped. The `data/rooms/` folder is in `.gitignore`.

## Known limits

- This phase goes up to copper. Bronze, iron and electricity still have no tool or recipe.
- There is no audio.
- Saving is one JSON file per room; do not use this project as a large public server without changing the storage.
- No login: the identity is a token in the browser. Do not use it on an open network without access control.
- The 3D client is a visual port: the simulation, the items and the rules are the original ones.

## Credits

- Original game, server and rules: [human](https://github.com/brodrigos/human) by [brodrigos](https://github.com/brodrigos).
- 3D client: this repository, built with [Babylon.js](https://www.babylonjs.com/).
- Models: [3D Valley](https://3dvalley.com/library), CC0. The palm tree is a CC0 model by topazdragon117 from Meshy ([palm tree](https://www.meshy.ai/posts/palm-tree-01a20157-52a6-7395-8990-f2cfc9d6e821)). The pine and birch are CC0 models by cayceeb12 from Meshy ([pine](https://www.meshy.ai/posts/0199768c-4095-728e-85c2-78da96dd6a7a), [birch](https://www.meshy.ai/posts/01997689-ce18-725f-88e0-3647197bbddb)), and the second pine is a CC0 model by shaunhartley53 from Meshy ([pine tree](https://www.meshy.ai/posts/pine-tree-01a0422a-26c2-7648-b4ff-f7c997ead164)). The grass tufts on the green ground are a small 3D model generated in this repository (`public/models/grass.glb`). All the other models are simplified and resized for the game. The rest of the environment packs are by [Quaternius](https://quaternius.com/) (stump, chest), [Kenney](https://kenney.nl/) (rocks, resources, buildings, boat) and OpenGameArt (clay jar). The player is the hero of the [free low-poly characters](https://github.com/Vuena/free-low-poly-characters-cc0) set by [Vuena](https://vuena.itch.io/), CC0, with its palette texture and its idle, walk and run clips.

## Versions

- **v0.8.1** — a player standing still no longer slides down steep slopes, outside or in caves. The torch reaches farther and burns brighter inside caves, so walls and ore veins show across a chamber; at night outside it keeps its old range, so the open land stays as dark as before. Cave rock is slightly brighter and ore veins (coal, copper, iron) have more contrast. Level edits are now saved with the room.
- **v0.8.0** — water is level `0` and the earth reaches `-200 m`: the new **Level** readout shows positive heights above the sea and negative depths below it. Natural caves wind underground and open on high ground. Ore veins are split by depth layer: coal above `-18 m`, copper from `-18 m` to `-90 m` and iron below `-90 m` down to `-200 m`. The client draws only the terrain chunks inside a radius around the player (default 48 m, slider in Help or `?radius=` in the address bar). Grass is now a generated model of small 3D tufts, two per green tile, 0.25–0.45 m tall. Adds the Meshy model-search workflow and project skill.
- **v0.7.0** — the green ground (grass, forest and hill tiles) is now covered with the CC0 Emerald Grass Patch model from Meshy. Wide grass clumps follow the voxel surface, overlap the tiles and stay only on green topsoil: digging, filling and levelling update them. The grass does not take clicks, and the model is simplified and resized for the game with its credit in the README.
- **v0.6.0** — the smooth voxel terrain from the prototype is now the game's terrain. Dig and fill are spheres carved into one continuous surface, the new Level tool (`L`) flattens a patch to the clicked height, the server runs the body physics on the field, and the torch appears under any earth roof. Old tile cuts, cave cells, cave water and soil blocks are gone from the game, saves, help and README. Also: new birch, pine and palm tree models replace the oak, pine and palm trees, with a second pine model for variety.
- **v0.5.0** — the textured, animated player, tapping the ground to walk there, lighter trees near the view, and `?fps=1` to read the frame rate.
- **v0.4.1** — a more responsive jump: a Space press a moment before the landing starts the next jump at the landing, and a press just after leaving the ground still jumps.
- **v0.4.0** — gravity and jumping: the body rises, falls and lands on the ground. The client and the server share the same ground math.
- **v0.3.0** — keyboard-only movement with `Shift` to run and `Space` to jump, a smoother first-person camera and `P` to switch views in both directions, the crosshair as the selection in first person, and trees at least 3× taller than before.
- **v0.2.0** — smooth terrain with slopes instead of tile walls, a first-person camera with mouse look and a camera button, tree hover names by species (Pine, Oak, Palm), and the CC0 3D Valley models for the environment.
- **v0.1.0** — first 3D release: perspective camera, 3D terrain with cliffs and hills, water with depth and foam, sky with sun, moon and stars, real-time shadows, torch and fire light, CC0 trees, rocks, resources, buildings, players and boat, day/night cycle, and the original shared world, crafting, building and chat.
