# XR Room

A collaborative WebXR framework for building multi-user AR/VR experiences with
real-time synchronization and support for Meta Quest's experimental Shared
Spaces API.

## Features

- 🥽 **WebXR Support** - Full AR and VR support for immersive experiences
- 🌐 **Shared Spaces API** - Automatic coordinate system alignment for Meta
  Quest devices in the same physical room
- 🔄 **Real-time Sync** - Scene objects and user positions synchronized via Yjs
  and WebRTC
- 👥 **Multi-user Tracking** - Track headset and controller positions for all
  connected users
- 🎮 **Interaction System** - Built-in support for object manipulation in both
  XR and desktop modes
- 👁️ **Spectate Mode** - View other users' perspectives in real-time
- 🏗️ **Framework Base** - Extensible foundation for building custom XR
  experiences

## Technology Stack

- **Frontend**: SvelteKit 5 with TypeScript
- **3D Rendering**: Three.js
- **XR Framework**: @pmndrs/xr
- **Real-time Sync**: Yjs (CRDT-based)
- **Networking**: WebRTC via custom WebRTC client
- **State Management**: Svelte 5 runes (`$state`, `$derived`)

## Getting Started

### Prerequisites

- Node.js 18+ and pnpm
- A WebXR-compatible browser (Meta Quest Browser, Chrome with WebXR emulator,
  etc.)
- For Shared Spaces: Meta Quest headset with browser v39+ and WebXR experiments
  enabled

### Installation

```sh
# Clone the repository
git clone <your-repo-url>
cd xr-room

# Install dependencies
pnpm install
```

### Development

```sh
# Start development server
pnpm dev

# Start and open in browser
pnpm dev -- --open
```

The development server will start at `http://localhost:5173`

### Building for Production

```sh
# Create production build
pnpm build

# Preview production build
pnpm preview
```

## Enabling Shared Spaces (Meta Quest)

To use the experimental Shared Spaces API on Meta Quest:

1. Open the Quest Browser
2. Navigate to `chrome://flags`
3. Search for "WebXR experiments"
4. Enable the flag
5. Restart the browser

When multiple Quest headsets in the same room start an XR session, they will
automatically share a common coordinate system and UUID.

## Architecture

### Core Components

#### `/src/lib/messaging/`

- **`webrtc-client.ts`** - WebRTC client for peer-to-peer connections and
  signaling
- **`webrtc-yjs-provider.ts`** - Yjs provider that uses WebRTC for CRDT
  synchronization

#### `/src/lib/scene/`

- **`synced-scene.ts`** - Manages synchronized 3D objects across clients
- **`user-tracking.ts`** - Tracks and syncs user headset/controller positions
- **`interactions.ts`** - XR interaction handlers (select, grab, etc.)

#### `/src/lib/`

- **`xr-shared-space.ts`** - Manages WebXR Shared Spaces API integration

### Key Features Explained

#### Shared Spaces API

The `XRSharedSpace` class automatically:

- Requests viewer and shared reference spaces
- Extracts and syncs the shared space UUID via Yjs
- Handles coordinate system resets
- Falls back to local-floor if shared spaces unavailable

#### Scene Synchronization

Objects created via `SyncedScene` are automatically:

- Assigned unique IDs
- Synced in real-time via Yjs
- Updated with transactional (confirmed) or realtime (optimistic) updates
- Cleaned up when destroyed

#### User Tracking

The `UserTracking` class:

- Tracks headset and left/right controller positions
- Syncs positions via WebRTC messages
- Renders other users as colored spheres
- Supports spectate mode to view from another user's perspective

## Usage Example

```typescript
import {
  SyncedScene,
  UserTracking,
  WebRTCClient,
  WebRTCYjsProvider,
  XRSharedSpace,
} from "$lib";
import * as Y from "yjs";
import * as THREE from "three";

// Initialize Yjs document
const ydoc = new Y.Doc();

// Create WebRTC client
const client = new WebRTCClient(crypto.randomUUID(), "room-id");
await client.connect("wss://your-signaling-server.com");

// Set up Yjs sync
const yjsProvider = new WebRTCYjsProvider(ydoc, client);

// Initialize scene
const scene = new THREE.Scene();
const syncedScene = new SyncedScene(scene, client, ydoc);

// Create synchronized object
syncedScene.createObject({
  type: "cube",
  position: new THREE.Vector3(0, 1.5, -2),
  color: 0x4ecdc4,
});

// Initialize user tracking
const userTracking = new UserTracking(scene, client, client.clientId);

// Set up shared spaces for XR
const xrSharedSpace = new XRSharedSpace(ydoc);
const session = await navigator.xr.requestSession("immersive-ar", {
  optionalFeatures: ["shared", "unbounded"],
});
await xrSharedSpace.requestSharedSpace(session, renderer);
```

## API Reference

### XRSharedSpace

```typescript
const xrSharedSpace = new XRSharedSpace(ydoc);

// Request shared space when entering XR
await xrSharedSpace.requestSharedSpace(session, renderer);

// Get references
const sharedSpace = xrSharedSpace.getSharedSpace();
const viewerSpace = xrSharedSpace.getViewerSpace();
const uuid = xrSharedSpace.getUUID();

// Check availability
const hasShared = xrSharedSpace.hasSharedSpace();

// Cleanup
xrSharedSpace.destroy();
```

### SyncedScene

```typescript
const syncedScene = new SyncedScene(scene, webrtcClient, ydoc);

// Create objects
const cube = syncedScene.createObject({
  type: "cube",
  position: new THREE.Vector3(0, 1, 0),
  color: 0xff0000,
});

// Update objects
syncedScene.sendRealtimeUpdate(object); // Optimistic update
syncedScene.sendTransactionalUpdate(object); // Confirmed update

// Clear all objects
syncedScene.clear();

// Get all synced objects
const objects = syncedScene.getObjects();
```

### UserTracking

```typescript
const userTracking = new UserTracking(scene, webrtcClient, clientId);

// Update tracking data (in XR render loop)
userTracking.updateAll(headset, leftHand, rightHand);

// Get users
const users = userTracking.getUsers();
const count = userTracking.getUserCount();

// Spectate mode
userTracking.toggleSpectate(userId);
const transform = userTracking.getSpectatedUserTransform();
```

## Project Structure

```
xr-room/
├── src/
│   ├── lib/
│   │   ├── messaging/
│   │   │   ├── webrtc-client.ts
│   │   │   └── webrtc-yjs-provider.ts
│   │   ├── scene/
│   │   │   ├── synced-scene.ts
│   │   │   ├── user-tracking.ts
│   │   │   ├── interactions.ts
│   │   │   └── xr-shared-space.ts
│   │   ├── xr-shared-space.ts
│   │   └── index.ts
│   ├── routes/
│   │   └── +page.svelte          # Demo application
│   └── app.html
├── static/
├── package.json
└── README.md
```

## Building Your Own Experience

This project serves as a foundation. To build your own XR experience:

1. **Fork/Clone** this repository
2. **Customize** the scene in `src/routes/+page.svelte`
3. **Add objects** using `SyncedScene.createObject()`
4. **Implement interactions** in `src/lib/scene/interactions.ts`
5. **Style** your UI and 3D environment
6. **Deploy** to a HTTPS server (required for WebXR)

Example: Adding a custom synchronized object type:

```typescript
// In synced-scene.ts, extend the object creation logic
case "sphere":
  geometry = new THREE.SphereGeometry(0.2);
  break;
case "custom":
  // Your custom geometry
  geometry = new YourCustomGeometry();
  break;
```

## Deployment

WebXR requires HTTPS. Deploy to:

- Vercel
- Netlify
- Cloudflare Pages
- Any HTTPS-enabled hosting

Make sure to configure your WebSocket signaling server URL in the WebRTC client
connection.

## Known Limitations

- Shared Spaces API is experimental and only available on Meta Quest Browser
  v39+
- Requires WebXR Experiments flag to be enabled
- Shared spaces are bound to physical room size
- Coordinate system may reset when environment changes

## Console Logging

The framework provides detailed console logs with emoji indicators:

- 🔄 Operation in progress
- ✅ Success
- ❌ Error
- ⚠️ Warning
- 🌐 Shared Space updates
- 📥 Received from peer
- 📤 Sent to peer

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

MIT License - feel free to use this as a base for your projects.

## Acknowledgments

- Built with [SvelteKit](https://kit.svelte.dev/)
- 3D powered by [Three.js](https://threejs.org/)
- XR framework by [@pmndrs/xr](https://github.com/pmndrs/xr)
- Real-time sync via [Yjs](https://github.com/yjs/yjs)
- Inspired by WebXR Shared Spaces
  [demos](https://github.com/immersive-web/shared-space-demos)

## Resources

- [WebXR Device API](https://immersive-web.github.io/webxr/)
- [Shared Spaces Proposal](https://github.com/immersive-web/shared-space)
- [Meta Quest Browser WebXR](https://developer.oculus.com/documentation/web/webxr/)
- [Three.js Documentation](https://threejs.org/docs/)
- [Yjs Documentation](https://docs.yjs.dev/)
