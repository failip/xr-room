<script lang="ts">
import { WebRTCClient, WebRTCYjsProvider, SyncedScene } from "$lib";
import { onMount, onDestroy } from "svelte";
import * as Y from "yjs";
import * as THREE from "three";

let webrtcClient: WebRTCClient;
let yjsProvider: WebRTCYjsProvider;
let ydoc: Y.Doc;
let syncedScene: SyncedScene;

// Three.js variables
let canvas: HTMLCanvasElement;
let scene: THREE.Scene;
let camera: THREE.PerspectiveCamera;
let renderer: THREE.WebGLRenderer;
let animationId: number;

// Interaction state
let isDragging = false;
let previousMousePosition = { x: 0, y: 0 };
let selectedObject: THREE.Object3D | null = $state<THREE.Object3D | null>(null);
let raycaster: THREE.Raycaster;
let mouse: THREE.Vector2;

let client = crypto.randomUUID();
let syncedPeers = $state<string[]>([]);
let connectedPeers = $state<
  Array<{ id: string; username: string; connected: boolean }>
>([]);
let objectCount = $state(0);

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

  // Initialize raycaster for mouse picking
  raycaster = new THREE.Raycaster();
  mouse = new THREE.Vector2();

  // Connect to server
  webrtcClient.connect("wss://socket.mlpotentials.com").then(() => {
    // Initialize Yjs provider after WebRTC is connected
    yjsProvider = new WebRTCYjsProvider(ydoc, webrtcClient);

    // Initialize synced scene
    syncedScene = new SyncedScene(scene, webrtcClient, ydoc);
    // Create initial cube
    syncedScene.createObject({
      type: "cube",
      position: new THREE.Vector3(0, 0, 0),
      color: 0x4ecdc4,
    });

    updateObjectCount();
  });

  animate();
});

onDestroy(() => {
  if (animationId) {
    cancelAnimationFrame(animationId);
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
    0.1,
    1000,
  );
  camera.position.z = 5;

  // Create renderer
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(canvas.clientWidth, canvas.clientHeight);
  renderer.setPixelRatio(window.devicePixelRatio);

  // Add lights
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
  scene.add(ambientLight);

  const directionalLight = new THREE.DirectionalLight(0xffffff, 0.8);
  directionalLight.position.set(5, 5, 5);
  scene.add(directionalLight);

  // Add grid helper
  const gridHelper = new THREE.GridHelper(10, 10, 0x444444, 0x222222);
  scene.add(gridHelper);

  // Handle window resize
  window.addEventListener("resize", onWindowResize);
}

function onWindowResize() {
  camera.aspect = canvas.clientWidth / canvas.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(canvas.clientWidth, canvas.clientHeight);
}

function animate() {
  animationId = requestAnimationFrame(animate);

  renderer.render(scene, camera);
}

function updatePeersList() {
  connectedPeers = webrtcClient.getConnectedPeers();
}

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

function onMouseDown(event: MouseEvent) {
  // Calculate mouse position in normalized device coordinates (-1 to +1)
  const rect = canvas.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

  // Update the picking ray with the camera and mouse position
  raycaster.setFromCamera(mouse, camera);

  // Calculate objects intersecting the picking ray
  const objects = syncedScene.getObjects();
  const intersects = raycaster.intersectObjects(objects);

  if (intersects.length > 0) {
    // Select the first intersected object
    selectedObject = intersects[0].object;
    highlightObject(selectedObject);

    isDragging = true;
    previousMousePosition = {
      x: event.clientX,
      y: event.clientY,
    };
  }
}

function onMouseMove(event: MouseEvent) {
  if (!isDragging || !selectedObject) return;

  const deltaX = event.clientX - previousMousePosition.x;
  const deltaY = event.clientY - previousMousePosition.y;

  const newX = selectedObject.position.x + deltaX * 0.01;
  const newY = selectedObject.position.y - deltaY * 0.01;

  // Update position and send realtime update
  selectedObject.position.set(newX, newY, selectedObject.position.z);
  syncedScene.sendRealtimeUpdate(selectedObject);

  previousMousePosition = {
    x: event.clientX,
    y: event.clientY,
  };
}

function onMouseUp() {
  if (isDragging && selectedObject) {
    // Send final transactional update for persistence
    syncedScene.sendTransactionalUpdate(selectedObject);
  }
  isDragging = false;
  highlightObject(null);
  selectedObject = null;
}

function addCube() {
  syncedScene.createObject({
    type: "cube",
    position: new THREE.Vector3(
      Math.random() * 4 - 2,
      Math.random() * 4 - 2,
      0,
    ),
    color: Math.floor(Math.random() * 0xffffff),
  });
  updateObjectCount();
}

function addSphere() {
  syncedScene.createObject({
    type: "sphere",
    position: new THREE.Vector3(
      Math.random() * 4 - 2,
      Math.random() * 4 - 2,
      0,
    ),
    color: Math.floor(Math.random() * 0xffffff),
  });
  updateObjectCount();
}

function clearScene() {
  syncedScene.clear();
  updateObjectCount();
}

function syncAll() {
  if (yjsProvider) {
    yjsProvider.syncAll();
  }
}
</script>

<svelte:window onmousemove={onMouseMove} onmouseup={onMouseUp} />

<main>
  <h1>WebRTC + Yjs + Three.js Collaborative Scene</h1>

  <div class="scene-info">
    <p>
      Objects in scene: {objectCount}
      {#if selectedObject}
        Selected: {(selectedObject as any).syncType || "unknown"}
      {/if}
    </p>
  </div>

  <div class="scene-container">
    <canvas bind:this={canvas} onmousedown={onMouseDown}></canvas>
    <div class="instructions">
      <p>🖱️ Click and drag to move objects in real-time</p>
      <p>Objects sync instantly with all connected peers!</p>
      <p>🔴 Red objects are currently selected</p>
    </div>
  </div>

  <div class="actions">
    <button onclick={addCube}>Add Cube</button>
    <button onclick={addSphere}>Add Sphere</button>
    <button onclick={clearScene} class="danger">Clear Scene</button>
    <button onclick={syncAll}>Force Sync All</button>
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

h2 {
  color: #555;
  font-size: 1.2rem;
  margin-top: 1rem;
  margin-bottom: 0.5rem;
}

.info {
  background: #1a1a2e;
  color: #fff;
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
  border: 1px solid #4ecdc4;
}

.info p {
  margin: 0.5rem 0;
}

.info code {
  background: #0f0f1e;
  padding: 0.2rem 0.4rem;
  border-radius: 3px;
  font-size: 0.9rem;
  color: #4ecdc4;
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

.object-list {
  background: #f8f9fa;
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
}

.object-list ul {
  list-style: none;
  padding: 0;
  margin: 0.5rem 0 0 0;
}

.object-list li {
  padding: 0.75rem;
  margin: 0.25rem 0;
  background: white;
  border-radius: 4px;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  border: 2px solid transparent;
}

.object-list li.selected {
  border-color: #4ecdc4;
  background: #f0f9ff;
}

.object-type {
  font-weight: 600;
  color: #4ecdc4;
  text-transform: capitalize;
  min-width: 60px;
}

.object-id {
  font-family: monospace;
  font-size: 0.85rem;
  color: #666;
  flex: 1;
}

.object-pos {
  font-family: monospace;
  font-size: 0.8rem;
  color: #999;
  flex: 1;
}

.reset-btn {
  padding: 0.25rem 0.5rem;
  background: #6c757d;
  color: white;
  border: none;
  border-radius: 3px;
  font-size: 0.8rem;
  cursor: pointer;
  transition: background 0.2s;
}

.reset-btn:hover {
  background: #5a6268;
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
</style>
