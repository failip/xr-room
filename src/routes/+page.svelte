<script lang="ts">
import {
  WebRTCClient,
  WebRTCYjsProvider,
  SyncedScene,
  UserTracking,
  XRSharedSpace,
  setupXRInteractions,
} from "$lib";
import { onMount, onDestroy } from "svelte";
import * as Y from "yjs";
import * as THREE from "three";
import { createXRStore } from "@pmndrs/xr";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { DragControls } from "three/examples/jsm/controls/DragControls.js";

let webrtcClient: WebRTCClient;
let yjsProvider: WebRTCYjsProvider;
let ydoc: Y.Doc;
let syncedScene: SyncedScene;
let userTracking: UserTracking | null = $state(null);
let xrSharedSpace: XRSharedSpace | null = $state(null);
let xrStore: ReturnType<typeof createXRStore>;

// Three.js variables
let canvas: HTMLCanvasElement;
let scene: THREE.Scene;
let camera: THREE.PerspectiveCamera;
let renderer: THREE.WebGLRenderer;
let orbitControls: OrbitControls;
let dragControls: DragControls;

// Interaction state
let selectedObject: THREE.Object3D | null = $state<THREE.Object3D | null>(null);
let prevTime: number | undefined;

let client = crypto.randomUUID();
let objectCount = $state(0);
let isXRSupported = $state(false);
let isInXR = $state(false);
let trackedUserCount = $state(0);
let isSpectating = $state(false);
let spectatedUserId = $state<string | null>(null);

onMount(() => {
  // Initialize Yjs document
  ydoc = new Y.Doc();

  // Initialize WebRTC client
  webrtcClient = new WebRTCClient(client, "1234");

  // Set up WebRTC event handlers
  webrtcClient.on("connected", (clientId, room) => {
    console.debug(`Connected as ${clientId} in room ${room}`);
  });

  webrtcClient.on("clientJoined", (client) => {
    console.debug("Client joined:", client);
    updatePeersList();
  });

  webrtcClient.on("peerConnected", (clientId, username) => {
    console.debug(`Peer ${username} connected`);
    updatePeersList();
  });

  webrtcClient.on("peerDisconnected", (clientId, username) => {
    console.debug(`Peer ${username} disconnected`);
    updatePeersList();
  });

  // Initialize Three.js scene first
  initThreeScene();

  // Connect to server
  webrtcClient.connect("wss://socket.mlpotentials.com").then(() => {
    // Initialize Yjs provider after WebRTC is connected
    yjsProvider = new WebRTCYjsProvider(ydoc, webrtcClient);

    // Initialize synced scene
    syncedScene = new SyncedScene(scene, webrtcClient, ydoc);

    // Set up highlight callback for XR interactions
    syncedScene.setHighlightCallback(highlightObject);

    // Initialize user tracking
    userTracking = new UserTracking(scene, webrtcClient, client);

    // Set up spectate mode callback
    userTracking.onSpectateChange((userId) => {
      isSpectating = userId !== null;
      spectatedUserId = userId;

      // Disable orbit controls when spectating
      if (orbitControls) {
        orbitControls.enabled = !isSpectating;
      }
    });

    // Set up XR event listeners for synced objects
    setupXRInteractions(syncedScene.getObjects(), syncedScene, highlightObject);

    // Initialize XR Shared Space manager
    xrSharedSpace = new XRSharedSpace(ydoc);

    // Create initial cube at eye level and in front of user
    const initialCube = syncedScene.createObject({
      type: "cube",
      position: new THREE.Vector3(0, 1.5, -2),
      color: 0x4ecdc4,
    });

    // Initialize DragControls after objects are created
    initDragControls();

    updateObjectCount();
  });

  startAnimationLoop();
});

onDestroy(() => {
  if (renderer) {
    renderer.setAnimationLoop(null);
  }

  // Dispose controls first to prevent errors when cleaning up objects
  if (dragControls) {
    dragControls.dispose();
    dragControls = null as any;
  }
  if (orbitControls) {
    orbitControls.dispose();
  }

  // Clean up shared space references
  if (xrSharedSpace) {
    xrSharedSpace.destroy();
  }

  // Clean up user tracking
  if (userTracking) {
    userTracking.destroy();
  }

  if (renderer) {
    renderer.dispose();
  }
  if (syncedScene) {
    syncedScene.destroy();
  }
  if (yjsProvider) {
    yjsProvider.destroy();
  }
  if (webrtcClient) {
    webrtcClient.disconnect();
  }
});

function initThreeScene() {
  // Create scene
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1a1a2e);

  // Create camera
  camera = new THREE.PerspectiveCamera(
    75,
    canvas.clientWidth / canvas.clientHeight,
    0.01,
    1000,
  );
  camera.position.set(0, 1.6, 5); // Position at typical eye height

  // Create renderer
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setSize(canvas.clientWidth, canvas.clientHeight);
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.xr.enabled = true;

  // Initialize XR Store
  xrStore = createXRStore(canvas, scene, () => camera, renderer.xr, {
    customSessionInit: {
      requiredFeatures: [
        "local-floor",
        "hand-tracking",
        "plane-detection",
        "hit-test",
      ],
      optionalFeatures: ["unbounded", "shared"],
    },
  });

  // Check XR support
  if (navigator.xr) {
    navigator.xr.isSessionSupported("immersive-ar").then((supported) => {
      isXRSupported = supported;
    });
  }

  // Add lights
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
  scene.add(ambientLight);

  const directionalLight = new THREE.DirectionalLight(0xffffff, 0.8);
  directionalLight.position.set(5, 5, 5);
  scene.add(directionalLight);

  // Add grid helper at floor level
  const gridHelper = new THREE.GridHelper(10, 10, 0x444444, 0x222222);
  gridHelper.position.y = 0;
  scene.add(gridHelper);

  // Initialize OrbitControls for camera movement
  orbitControls = new OrbitControls(camera, renderer.domElement);
  orbitControls.enableDamping = true;
  orbitControls.dampingFactor = 0.05;
  orbitControls.screenSpacePanning = false;
  orbitControls.minDistance = 1;
  orbitControls.maxDistance = 50;
  orbitControls.maxPolarAngle = Math.PI / 2;

  // Handle window resize
  window.addEventListener("resize", onWindowResize);
}

function onWindowResize() {
  camera.aspect = canvas.clientWidth / canvas.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(canvas.clientWidth, canvas.clientHeight);
}

function animate() {
  // Use renderer's animation loop for XR support
  const time = performance.now();
  const delta = prevTime == null ? 0 : time - prevTime;
  prevTime = time;

  // Update XR store (handles controllers, hand tracking, etc.)
  if (xrStore) {
    xrStore.update(renderer.xr.getFrame(), delta);
  }

  // Update XR tracking spheres if in XR mode
  if (isInXR && renderer.xr.isPresenting) {
    updateXRTracking();
  } else {
    // Handle spectate mode
    if (userTracking && userTracking.isSpectating()) {
      const transform = userTracking.getSpectatedUserTransform();
      if (transform) {
        camera.position.copy(transform.position);
        camera.quaternion.copy(transform.rotation);
      }
    } else {
      // Update OrbitControls when not spectating
      if (orbitControls) {
        orbitControls.update();
      }
    }
  }

  renderer.render(scene, camera);
}

function startAnimationLoop() {
  // Use setAnimationLoop for XR compatibility
  renderer.setAnimationLoop(animate);
}

function updatePeersList() {}

function updateObjectCount() {
  if (syncedScene) {
    objectCount = syncedScene.getObjects().length;
  }
}

function highlightObject(object: THREE.Object3D | null) {
  // Reset all objects to original color
  for (const obj of syncedScene.getObjects()) {
    const material = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial;
    material.color.setHex((obj as any).originalColor || 0x4ecdc4);
  }

  // Highlight selected object
  if (object) {
    const material = (object as THREE.Mesh)
      .material as THREE.MeshStandardMaterial;
    material.color.setHex(0xff6b6b); // Red highlight
  }
}

function addCube() {
  const cube = syncedScene.createObject({
    type: "cube",
    position: new THREE.Vector3(
      Math.random() * 2 - 1,
      Math.random() * 2 + 0.5, // Between 0.5 and 2.5 meters height
      Math.random() * 2 - 3, // Between -1 and -4 meters in front
    ),
    color: Math.floor(Math.random() * 0xffffff),
  });
  updateDragControls();
  updateObjectCount();
}

function addSphere() {
  const sphere = syncedScene.createObject({
    type: "sphere",
    position: new THREE.Vector3(
      Math.random() * 2 - 1,
      Math.random() * 2 + 0.5, // Between 0.5 and 2.5 meters height
      Math.random() * 2 - 3, // Between -1 and -4 meters in front
    ),
    color: Math.floor(Math.random() * 0xffffff),
  });
  updateDragControls();
  updateObjectCount();
}

function clearScene() {
  // Dispose drag controls before clearing scene to prevent null reference errors
  if (dragControls) {
    dragControls.dispose();
    dragControls = null as any;
  }

  syncedScene.clear();

  // Reinitialize drag controls with empty array
  initDragControls();
  updateObjectCount();
}

function syncAll() {
  if (yjsProvider) {
    yjsProvider.syncAll();
  }
}

function enterAR() {
  if (xrStore) {
    // Disable drag controls when entering XR
    if (dragControls) {
      dragControls.enabled = false;
    }

    xrStore
      .enterAR()
      .then(() => {
        isInXR = true;
        // Request shared space after entering AR
        const session = renderer.xr.getSession();
        if (session && xrSharedSpace) {
          xrSharedSpace.requestSharedSpace(session, renderer);
          session.addEventListener("end", onXRSessionEnded);
        }
      })
      .catch((error) => {
        console.error("Failed to enter AR:", error);
        // Re-enable drag controls if XR fails
        if (dragControls) {
          dragControls.enabled = true;
        }
      });
  }
}

function enterVR() {
  if (xrStore) {
    // Disable drag controls when entering VR
    if (dragControls) {
      dragControls.enabled = false;
    }

    xrStore
      .enterVR()
      .then(() => {
        isInXR = true;
        // Request shared space after entering VR
        const session = renderer.xr.getSession();
        if (session && xrSharedSpace) {
          xrSharedSpace.requestSharedSpace(session, renderer);
          session.addEventListener("end", onXRSessionEnded);
        }
      })
      .catch((error) => {
        console.error("Failed to enter VR:", error);
        // Re-enable drag controls if XR fails
        if (dragControls) {
          dragControls.enabled = true;
        }
      });
  }
}

/**
 * Handle XR session end - cleanup shared space references
 */
function onXRSessionEnded() {
  console.log("XR session ended - cleaning up shared space");
  isInXR = false;

  if (xrSharedSpace) {
    xrSharedSpace.destroy();
  }

  // Re-enable drag controls
  if (dragControls) {
    dragControls.enabled = true;
  }
}

/**
 * Initialize DragControls for non-XR object dragging
 */
function initDragControls() {
  // Get all draggable objects from synced scene
  const draggableObjects = syncedScene.getObjects();

  // Dispose existing drag controls
  if (dragControls) {
    dragControls.dispose();
  }

  // Only create DragControls if there are objects to drag
  if (draggableObjects.length === 0) {
    dragControls = null as any;
    return;
  }

  dragControls = new DragControls(
    draggableObjects,
    camera,
    renderer.domElement,
  );

  // Disable OrbitControls when dragging
  dragControls.addEventListener("dragstart", (event) => {
    orbitControls.enabled = false;
    highlightObject(event.object);
  });

  dragControls.addEventListener("drag", (event) => {
    // Send realtime updates while dragging
    syncedScene.sendRealtimeUpdate(event.object);
  });

  dragControls.addEventListener("dragend", (event) => {
    orbitControls.enabled = true;
    // Send final transactional update
    syncedScene.sendTransactionalUpdate(event.object);
    highlightObject(null);
  });

  // Handle hover effects
  dragControls.addEventListener("hoveron", (event) => {
    renderer.domElement.style.cursor = "grab";
  });

  dragControls.addEventListener("hoveroff", (event) => {
    renderer.domElement.style.cursor = "default";
  });
}

/**
 * Update DragControls with current draggable objects
 */
function updateDragControls() {
  // Get all draggable objects from synced scene
  const draggableObjects = syncedScene.getObjects();

  // Dispose existing drag controls
  if (dragControls) {
    dragControls.dispose();
  }

  // Only create DragControls if there are objects to drag
  if (draggableObjects.length === 0) {
    dragControls = null as any;
    return;
  }

  dragControls = new DragControls(
    draggableObjects,
    camera,
    renderer.domElement,
  );

  // Re-attach event listeners
  dragControls.addEventListener("dragstart", (event) => {
    orbitControls.enabled = false;
    highlightObject(event.object);
  });

  dragControls.addEventListener("drag", (event) => {
    syncedScene.sendRealtimeUpdate(event.object);
  });

  dragControls.addEventListener("dragend", (event) => {
    orbitControls.enabled = true;
    syncedScene.sendTransactionalUpdate(event.object);
    highlightObject(null);
  });

  dragControls.addEventListener("hoveron", (event) => {
    renderer.domElement.style.cursor = "grab";
  });

  dragControls.addEventListener("hoveroff", (event) => {
    renderer.domElement.style.cursor = "default";
  });
}

/**
 * Update XR tracking and send positions to other users
 */
function updateXRTracking() {
  const session = renderer.xr.getSession();
  if (!session) return;

  // Get the XR reference space (prefer shared space if available)
  const referenceSpace =
    xrSharedSpace?.getSharedSpace() || renderer.xr.getReferenceSpace();
  if (!referenceSpace) return;

  // Get the current frame
  const frame = renderer.xr.getFrame();
  if (!frame) return;

  try {
    let headset: {
      position: THREE.Vector3;
      rotation: THREE.Quaternion;
    } | null = null;
    let leftHand: {
      position: THREE.Vector3;
      rotation: THREE.Quaternion;
    } | null = null;
    let rightHand: {
      position: THREE.Vector3;
      rotation: THREE.Quaternion;
    } | null = null;

    // Get viewer pose (headset position and rotation)
    // If we have both viewer space and shared space, get transform between them
    const viewerSpace = xrSharedSpace?.getViewerSpace();
    const sharedSpace = xrSharedSpace?.getSharedSpace();

    if (viewerSpace && sharedSpace) {
      const viewerPose = frame.getPose(viewerSpace, sharedSpace);
      if (viewerPose) {
        const transform = viewerPose.transform;
        const position = new THREE.Vector3(
          transform.position.x,
          transform.position.y,
          transform.position.z,
        );
        const rotation = new THREE.Quaternion(
          transform.orientation.x,
          transform.orientation.y,
          transform.orientation.z,
          transform.orientation.w,
        );
        headset = { position, rotation };
      }
    } else {
      // Fallback to regular viewer pose
      const pose = frame.getViewerPose(referenceSpace);
      if (pose) {
        const transform = pose.transform;
        const position = new THREE.Vector3(
          transform.position.x,
          transform.position.y,
          transform.position.z,
        );
        const rotation = new THREE.Quaternion(
          transform.orientation.x,
          transform.orientation.y,
          transform.orientation.z,
          transform.orientation.w,
        );
        headset = { position, rotation };
      }
    }

    // Get controller/hand positions and rotations
    if (session.inputSources) {
      for (const inputSource of session.inputSources) {
        if (inputSource.gripSpace) {
          const gripPose = frame.getPose(inputSource.gripSpace, referenceSpace);
          if (gripPose) {
            const transform = gripPose.transform;
            const position = new THREE.Vector3(
              transform.position.x,
              transform.position.y,
              transform.position.z,
            );
            const rotation = new THREE.Quaternion(
              transform.orientation.x,
              transform.orientation.y,
              transform.orientation.z,
              transform.orientation.w,
            );

            // Determine which hand/controller this is
            if (inputSource.handedness === "left") {
              leftHand = { position, rotation };
            } else if (inputSource.handedness === "right") {
              rightHand = { position, rotation };
            }
          }
        }
      }
    }

    // Update user tracking with all positions and rotations
    if (userTracking) {
      userTracking.updateAll(headset, leftHand, rightHand);
      trackedUserCount = userTracking.getUserCount();
    }
  } catch (error) {
    // Silently catch errors - XR APIs can throw when not ready
  }
}
</script>

<main>
  <h1>WebRTC + Yjs + Three.js Collaborative Scene</h1>

  <div class="scene-info">
    <p>
      Objects in scene: {objectCount}
      {#if selectedObject}
        | Selected: {(selectedObject as any).syncType || "unknown"}
      {/if}
      {#if trackedUserCount > 0}
        | Tracked users: {trackedUserCount}
      {/if}
      {#if isSpectating && spectatedUserId}
        | 👁️ Spectating user
      {/if}
      {#if xrSharedSpace?.getUUID()}
        | 🌐 Shared Space: {xrSharedSpace.getUUID().substring(0, 8)}...
      {/if}
    </p>
  </div>

  {#if trackedUserCount > 0}
    <div class="users-list">
      <h3>Connected Users ({trackedUserCount})</h3>
      <div class="user-items">
        {#each userTracking?.getUsers() || [] as user (user.clientId)}
          <div
            class="user-item"
            class:spectating={spectatedUserId === user.clientId}
          >
            <span class="user-name">{user.username}</span>
            <button
              class="spectate-btn"
              onclick={() => userTracking?.toggleSpectate(user.clientId)}
            >
              {spectatedUserId === user.clientId
                ? "Stop Spectating"
                : "Spectate"}
            </button>
          </div>
        {/each}
      </div>
    </div>
  {/if}

  <div class="scene-container">
    <canvas bind:this={canvas}></canvas>
    <div class="instructions">
      <p>🖱️ Drag objects to move them in real-time</p>
      <p>🔄 Right-click + drag to rotate camera</p>
      <p>� Scroll to zoom in/out</p>
      <p>Objects sync instantly with all connected peers!</p>
    </div>
  </div>

  <div class="actions">
    <button onclick={addCube}>Add Cube</button>
    <button onclick={addSphere}>Add Sphere</button>
    <button onclick={clearScene} class="danger">Clear Scene</button>
    <button onclick={syncAll}>Force Sync All</button>
    {#if isXRSupported && !isInXR}
      <button onclick={enterAR} class="xr-button">Enter AR</button>
      <button onclick={enterVR} class="xr-button">Enter VR</button>
    {/if}
  </div>
</main>

<style>
main {
  max-width: 1200px;
  margin: 2rem auto;
  padding: 1rem;
  font-family:
    system-ui,
    -apple-system,
    sans-serif;
}

h1 {
  color: #4ecdc4;
  border-bottom: 2px solid #4ecdc4;
  padding-bottom: 0.5rem;
  margin-bottom: 1.5rem;
}

.scene-info {
  background: #1a1a2e;
  color: #fff;
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
  border: 1px solid #4ecdc4;
}

.scene-info p {
  margin: 0.25rem 0;
  font-size: 0.9rem;
}

.users-list {
  background: #1a1a2e;
  color: #fff;
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
  border: 1px solid #4ecdc4;
}

.users-list h3 {
  margin: 0 0 1rem 0;
  font-size: 1.1rem;
  color: #4ecdc4;
}

.user-items {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.user-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.75rem;
  background: rgba(78, 205, 196, 0.1);
  border-radius: 4px;
  border: 1px solid rgba(78, 205, 196, 0.3);
  transition: all 0.2s;
}

.user-item:hover {
  background: rgba(78, 205, 196, 0.15);
  border-color: rgba(78, 205, 196, 0.5);
}

.user-item.spectating {
  background: rgba(78, 205, 196, 0.3);
  border-color: #4ecdc4;
  box-shadow: 0 0 10px rgba(78, 205, 196, 0.3);
}

.user-name {
  font-weight: 500;
  color: #fff;
}

.spectate-btn {
  padding: 0.4rem 0.8rem;
  background: #9b59b6;
  color: white;
  border: none;
  border-radius: 4px;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
}

.spectate-btn:hover {
  background: #8e44ad;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(155, 89, 182, 0.3);
}

.user-item.spectating .spectate-btn {
  background: #e74c3c;
}

.user-item.spectating .spectate-btn:hover {
  background: #c0392b;
  box-shadow: 0 2px 4px rgba(231, 76, 60, 0.3);
}

.scene-container {
  position: relative;
  margin: 1.5rem 0;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 4px 6px rgba(0, 0, 0, 0.3);
}

canvas {
  width: 100%;
  height: 600px;
  display: block;
  cursor: move;
}

.instructions {
  position: absolute;
  top: 1rem;
  left: 1rem;
  background: rgba(26, 26, 46, 0.9);
  color: #4ecdc4;
  padding: 1rem;
  border-radius: 4px;
  border: 1px solid #4ecdc4;
  pointer-events: none;
}

.instructions p {
  margin: 0.25rem 0;
  font-size: 0.9rem;
}

.actions {
  display: flex;
  gap: 1rem;
  margin: 1rem 0;
  flex-wrap: wrap;
}

button {
  padding: 0.75rem 1.5rem;
  background: #4ecdc4;
  color: #1a1a2e;
  border: none;
  border-radius: 4px;
  font-size: 1rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
}

button:hover {
  background: #3db5ad;
  transform: translateY(-2px);
  box-shadow: 0 4px 8px rgba(78, 205, 196, 0.3);
}

button:active {
  transform: translateY(0);
}

button.danger {
  background: #dc3545;
}

button.danger:hover {
  background: #c82333;
  box-shadow: 0 4px 8px rgba(220, 53, 69, 0.3);
}

button.xr-button {
  background: #9b59b6;
}

button.xr-button:hover {
  background: #8e44ad;
  box-shadow: 0 4px 8px rgba(155, 89, 182, 0.3);
}
</style>
