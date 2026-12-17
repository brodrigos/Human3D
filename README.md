# Human3D

A 3D port of [human](https://github.com/brodrigos/human), the co-op top-down sandbox. The shared world, the server and the rules are the same; the client now draws a perspective 3D world with smooth terrain, water, trees, buildings and a day/night cycle. Built with [Babylon.js](https://www.babylonjs.com/) and TypeScript. The environment models are CC0 assets from [3D Valley](https://3dvalley.com/library) and [Meshy](https://www.meshy.ai/), and the player is a CC0 character by [Vuena](https://vuena.itch.io/blocky-characters-free-sample), all bundled in `public/models/`; the game downloads nothing at runtime and falls back to Babylon primitives if a model fails to load.

![The coast at noon](docs/screenshot.png)

![Night by the torch](docs/night.png)

## What is in the game

- **One shared map**: the world grows as you explore. Each side gains a new band when someone gets close to the edge.
- **Islands and sea**: deep ocean separates the lands. You can swim into the water on foot, or use a boat to cross it faster. You can dig the sea floor and stack soil to make a new shore; digging under the sea or into a water vein floods the cave with moving water, a visible stream from the ceiling or the side tile, and slower movement and jumps while the body is deep in it.
- **Biomes**: plains, forests, deserts and mountain ranges, each with its own ground color and resources.
- **3D camera**: a perspective view that follows your character. Zoom with the wheel, drag with the middle mouse button to look around, and press `Q` (or the minimap buttons) to turn the view 90°. The minimap turns with it.
- **Terrain editing**: dig the ground tile by tile (up to 24 cuts). On a slope, click a lower layer to open one two-layer cave cell next to open air; the earth above stays (nothing falls). You can walk into a dug cell from its mouth upright: the floor holds you, and the walls and ceiling stop you. Fill gives the soil back into a hole, places a soil block on open ground, or fills a dug cave cell. Stack blocks as high as your soil allows; every block has the same height. A soil block is solid: walk around it, or jump to stand on top.
- **Buried ore**: the surface holds only loose stones. Coal, copper and iron lie underground in veins, also deep below the water line. The player digs to take them; a deeper vein gives more ore, and a prospecting sign warns when a vein is near.
- **Trees, stones and saplings**: cutting a tree gives wood and 3 saplings, but it does not grow back. A planted sapling becomes a new tree. Loose stones on the surface and ore veins underground do not come back either.
- **Crafting chain**: rope, stone hatchet, pickaxe, plank, brick, charcoal, copper bar, wire, hammer and boat.
- **Buildings**: campfire, workbench, floor, wall, shared chest and a furnace that smelts copper.
- **Eras and discoveries**: Hands → Stone → Fire → Ceramics → Copper.
- **Boat**: crosses the sea and reaches the islands. Get in and out with `V` or the **Boat** button.
- **Day and night**: an 8-minute cycle with a moving sun and moon, stars, real-time shadows, a torch in your hand and warm light from campfires and furnaces. `?hora=22` freezes the clock at a given hour.
- **Multiplayer**: several players in the same room, with an invite link, chat and a world saved on disk.
- **Keyboard and mouse on desktop; joystick, Jump button, touch look, pinch to zoom and on-screen buttons on iPhone.**

## Differences from the original

- The 2.5D canvas renderer is replaced by a Babylon.js 3D scene (`src/render3d.ts`), a loader for the CC0 models (`src/assets3d.ts`) and primitive fallbacks (`src/models3d.ts`).
- The server, the shared simulation, the UI, the crafting and the rules are reused from the original.
- The terrain is a continuous smooth surface with slopes, pits and a water surface with depth-based color and foam.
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
| `Space` | Jump · the body lands on the surface below, also on a soil block; a press just before the landing, or just after a block edge, still jumps |
| Left click | Gather resource · use building |
| Wheel | Zoom the 3D camera |
| Middle drag | Move the view over the land (walk to come back) |
| `C` | Crafting |
| `B` | Build |
| `E` | Dig mode |
| `R` | Fill mode |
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

1. Make a stone pickaxe (sticks, stone and rope) to mine rock and veins.
2. Tap **Dig** (or press `E`) and tap a tile near you. Each hit lowers the ground a little and gives **1 Soil** (or **1 Stone**, on rock ground). The surface has only loose stones: all coal, copper and iron are hidden in veins underground, also below the sea.
3. When you dig the first level, a "Sign of ... nearby" warning may appear. Dig down on that tile and on the tiles around it to find the vein.
4. When the cut reaches the depth of the vein, the tile turns into rock and gives the ore: coal or copper.
5. **Filling** (or `R`) costs 1 Soil. On a hole it gives back one cut. On open ground it places one soil block. You can stack blocks as high as you have soil; each block has the same height. Dig a block to get the soil back. A block is solid: walking into it stops you, and a jump lands on its top. One jump puts you on a single block; stack blocks as steps to go higher.
6. Each tile takes up to 24 cuts. Cuts and fills use the same block height. You can dig far below the water line and into the sea floor; a surface pit on dry land stays dry, and a cave cell floods only from the sea or a water vein. The body goes down to the bottom several levels under the surface.
7. **Cave cells**: click a slope face below the tile top to open a two-layer cave cell. A cell is 2.24 units high: the 1.8 body stands upright inside. A cell can only be dug if both its layers hold earth and the cell touches open air (above, on a side, or next to a dug cell), within reach and at body height. Each cell gives 2 Soil, or 2 Stone on rock (a stone pickaxe is needed). Earth above or beside a dug cell never collapses. Walking into a tunnel puts the feet on the floor of the lowest dug cell; the walls and the ceiling stop the body, and a jump inside stops the head below the ceiling. Clicking the top layer of a tile still uses the cuts above. Click inside a tunnel to dig the next cell across the wall, or switch to Fill to put 2 Soil back into a dug cell. The ground surface is clipped by the dug layers, so a tunnel mouth opens in a slope with no gaps. Inside a cave the roof blocks the sun, so the walls and the floor stay in the shadow of the ground above. The torch lights only the dug cell you stand in. A hidden vein in either layer of a dug cell can be mined straight from the cave: that cell gives the ore. Cave cells stay in the save, grow with the map and move with it; older saves start with no dug cells, and a saved one-layer cell is widened to a two-layer cave cell when the room loads. `?cave=test` digs a test tunnel into a hill slope near the player on that client only.
8. A deep vein gives more: a vein at depth 3 or more gives 2 ore per tile; at depth 6 or more it gives 3.
9. **Cave water**: dig the sea floor, or open a cell beside the sea, and sea water pours into the cave from the ceiling or through the side tile. A hidden water vein in the dug cell, in the wall beside it or in the rock above it also floods the cave. Water rises steadily to the sea or vein level and fills the connected cave cells; a tunnel mouth on land caps it at the ground. Digging beside a flooded cell lets water spread into the new opening. In cave water deeper than a puddle the body walks slower, jumps lower and falls slower. The water surface animates and the inflow shows as a stream with droplets. Water is saved with the room.

### Trees, stones and saplings

- A cut tree gives 2 Wood, 1 Stick and 3 Saplings. It does not grow back.
- Open the **Dig** panel and choose **Plant**, then click empty grass, forest or hill. It costs 1 sapling and a tree grows. Trees are now at least 3× taller than before.
- You cannot plant in a hole: fill it first.
- Loose stones and buried coal, copper and iron veins also do not come back after you take them.

### Boat and islands

1. Make a workbench (8 Wood and 4 Stone).
2. Craft a **Boat** at the workbench: 10 Wood and 3 Rope.
3. Stand on a beach with water up to 3 tiles away and press `V` (or tap **Boat**). You get in the boat.
4. At sea, walk with `W A S D` or the arrow keys. Gathering, digging and building are blocked while you are in the boat. You can also swim into the water on foot.
5. When you reach an island, press `V` again. You step out on the first free ground near the boat.
6. The boat stays in your inventory: it is not lost in the water. To go back, get in again near the shore.

Iron veins already lie underground, but they need a bronze pickaxe: that is for the next phase.

## Dig prototype (smooth voxels)

`/prototype.html` (also linked on the join screen) is a standalone test page for a more realistic dig: the ground is a smooth voxel volume instead of tile boxes. The game itself, its server and its saves are not changed.

- The volume uses 0.5 m cells and a Surface Nets mesh: the terrain, dug holes and tunnels are one continuous smooth surface, with no cubes and no tile grid.
- It uses the game's terrain generator (seed 2024) on an 80×80 tile island and the game's tree models. A natural gully and tunnel is carved into the hill in front of the spawn, with a chamber at the end.
- **Cavar** (hold it, or tap the ground, or left-click on a computer) removes a ball of earth where you aim. **Encher** puts a ball of soil back. `P` / `M` / `G` set the radius: 0.55, 0.85 or 1.2 m.
- Drag to look. Walk with `W A S D` or the arrows, or the on-screen joystick (push it to the edge to run); `Shift` runs. Jump with `Space` or the **Saltar** button.
- The overlay shows FPS, triangles, active chunks, the time of the last dig, the average and maximum dig time, and the build time at start. **Reiniciar** rebuilds the island.
- Topsoil keeps the game's ground colours. Below it the walls show soil, clay, stone and ore pockets (coal, copper, iron). A roof above a vertex darkens it, and a torch light rides with the player.
- Not in the prototype: cave water, saving, other players, resources, crafting and building.

Files: `prototype.html`, `src/proto/voxel.ts` (field, materials, dig/fill, ray march), `src/proto/mesher.ts` (Surface Nets), `src/proto/main.ts` (scene, player, controls, measurements), `src/proto/proto.css`.

## Project structure

```
index.html          Game page and interface text
src/                Client
  main.ts           Entry point, player input, network and modes
  render3d.ts        Babylon.js scene: terrain chunks, water, sky, lights, camera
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
  worldgen.ts       World generation, relief and buried ore veins
docs/               Screenshots used in this README
public/models/      CC0 GLB models from 3D Valley, Meshy and other CC0 packs
```

The server has the last word: the client only asks for actions and draws the state it gets, at 15 ticks per second.

## World saving

Each room is saved to `data/rooms/<room>.json` every 30 seconds and when a player leaves. The file holds the map seed, the current world size, the dig cuts, the dug underground layers, the veins already found, the planted trees, the gathered resources, the buildings, the discoveries, the chests, the furnaces, the boat and the inventories.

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
- Models: [3D Valley](https://3dvalley.com/library), CC0. The palm tree is a CC0 model by topazdragon117 from Meshy ([palm tree](https://www.meshy.ai/posts/palm-tree-01a20157-52a6-7395-8990-f2cfc9d6e821)). The pine and birch are CC0 models by cayceeb12 from Meshy ([pine](https://www.meshy.ai/posts/0199768c-4095-728e-85c2-78da96dd6a7a), [birch](https://www.meshy.ai/posts/01997689-ce18-725f-88e0-3647197bbddb)), and the second pine is a CC0 model by shaunhartley53 from Meshy ([pine tree](https://www.meshy.ai/posts/pine-tree-01a0422a-26c2-7648-b4ff-f7c997ead164)). All four tree models are simplified and resized for the game. The rest of the environment packs are by [Quaternius](https://quaternius.com/) (stump, chest), [Kenney](https://kenney.nl/) (rocks, resources, buildings, boat) and OpenGameArt (clay jar). The player is the hero of the [free low-poly characters](https://github.com/Vuena/free-low-poly-characters-cc0) set by [Vuena](https://vuena.itch.io/), CC0, with its palette texture and its idle, walk and run clips.

## Versions

- **Unreleased** — new birch, pine and palm tree models replace the oak, pine and palm trees, with a second pine model for variety, and cave water: sea water and hidden water veins flood dug caves from the ceiling and through the side tile, with a rising animated surface, inflow streams and droplets, slower movement and jumps in deep water, and water saved with the room.
- **v0.5.0** — caves: open a two-layer cave cell (2.24 m high, so the body walks upright) in a slope face or tunnel wall, walk inside with a floor, walls and a ceiling, jump with the head below the ceiling, fill a dug cave cell, and mine a hidden seam from a cave cell. Each cell gives 2 Soil or 2 Stone, and filling costs 2 Soil. The roof casts a real shadow on the cave, and the torch lights the dug cell you stand in. Cave cells are saved, grow with the map and load from older saves (an old one-layer cell widens to two layers). Also: the textured, animated player, tapping the ground to walk there, lighter trees near the view, and `?fps=1` to read the frame rate.
- **v0.4.1** — a more responsive jump: a Space press a moment before the landing starts the next jump at the landing, and a press just after you walk off a block edge still jumps.
- **v0.4.0** — a real jump: the body rises, falls with gravity and lands on top of a soil block. Soil blocks are solid boxes now; walking into a taller block stops you, and digging the block under your feet makes you fall. The client and the server share the same ground math.
- **v0.3.0** — keyboard-only movement with `Shift` to run and `Space` to jump, a smoother first-person camera and `P` to switch views in both directions, the crosshair as the selection in first person, swimming into the water, digging the sea floor, stackable soil blocks of one height, and trees at least 3× taller than before.
- **v0.2.0** — smooth terrain with slopes instead of tile walls, a first-person camera with mouse look and a camera button, tree hover names by species (Pine, Oak, Palm), and the CC0 3D Valley models for the environment.
- **v0.1.0** — first 3D release: perspective camera, 3D terrain with cliffs and pits, water with depth and foam, sky with sun, moon and stars, real-time shadows, torch and fire light, CC0 trees, rocks, resources, buildings, players and boat, day/night cycle, and the original shared world, crafting, building, digging and chat.
