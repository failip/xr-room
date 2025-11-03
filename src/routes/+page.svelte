<script lang="ts">
import type { Task } from "$lib";
import {
  InteractionManager,
  setupXRInteractions,
  SyncedScene,
  TaskManager,
  UserTracking,
  WebRTCClient,
  WebRTCYjsProvider,
  XRSharedSpace,
} from "$lib";
import type { FileMetadata } from "$lib/file-sharing/file-share";
import { FileShare } from "$lib/file-sharing/file-share";
import { forwardHtmlEvents } from "@pmndrs/pointer-events";
import { reversePainterSortStable } from "@pmndrs/uikit";
import { createXRStore } from "@pmndrs/xr";
import { onDestroy, onMount } from "svelte";
import * as THREE from "three";
import { DragControls } from "three/examples/jsm/controls/DragControls.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import * as Y from "yjs";

let webrtcClient: WebRTCClient;
let yjsProvider: WebRTCYjsProvider;
let ydoc: Y.Doc;
let syncedScene: SyncedScene;
let userTracking: UserTracking | null = $state(null);
let xrSharedSpace: XRSharedSpace | null = $state(null);
let xrStore: ReturnType<typeof createXRStore>;
let fileShare: FileShare | null = $state(null);
let taskManager: TaskManager | null = $state(null);
let interactionManager: InteractionManager | null = $state(null);

// Three.js variables
let canvas: HTMLCanvasElement;
let scene: THREE.Scene;
let camera: THREE.PerspectiveCamera;
let renderer: THREE.WebGLRenderer;
let orbitControls: OrbitControls;
let dragControls: DragControls;
let gridHelper: THREE.GridHelper;
let updatePointerEvents: (delta: number) => void;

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

// Task state
let availableTasks = $state<Task[]>([]);
let currentTask = $state<Task | null>(null);
let taskScore = $state(0);
let targetsHit = $state(0);
let totalTargets = $state(0);
let taskCompleted = $state(false);
let taskAdminMode = $state(false);

// Global admin mode
let globalAdminMode = $state(false);

// File sharing state
let sharedFiles = $state<FileMetadata[]>([]);
let fileInput: HTMLInputElement;
let gltfFileInput: HTMLInputElement;
let uploadingFile = $state(false);
let uploadingGltf = $state(false);
let downloadProgress = $state<Map<string, number>>(new Map());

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

    // Initialize interaction manager
    interactionManager = new InteractionManager();
    interactionManager.setUserId(client);
    syncedScene.setInteractionManager(interactionManager);

    // Set up highlight callback for XR interactions
    syncedScene.setHighlightCallback(highlightObject);

    // Set up GLTF blob provider
    syncedScene.setGltfBlobProvider(async (fileId: string) => {
      if (!fileShare) {
        throw new Error("FileShare not initialized");
      }
      return await fileShare.requestFile(fileId);
    });

    // Initialize task manager
    taskManager = new TaskManager(scene, syncedScene);
    interactionManager.setTaskManager(taskManager);

    // Set up task event listeners
    taskManager.on("task-loaded", (event) => {
      if (event.type === "task-loaded") {
        currentTask = event.task;
        const state = taskManager?.getTaskState();
        if (state) {
          taskScore = state.score;
          targetsHit = state.targetsHit.size;
          totalTargets = state.totalTargets;
          taskCompleted = state.completed;
        }
        // Update drag controls to include the new task object
        updateDragControls();
        console.log("Task loaded:", event.task.title);
      }
    });

    taskManager.on("sphere-placed", (event) => {
      if (event.type === "sphere-placed") {
        const state = taskManager?.getTaskState();
        if (state) {
          taskScore = state.score;
          targetsHit = state.targetsHit.size;
        }

        if (event.isCorrect) {
          console.log(
            `Sphere placed correctly! Distance: ${event.distance?.toFixed(2)}m to ${event.closestTarget?.label}`,
          );
        } else {
          console.log(
            `Sphere placed. Distance: ${event.distance?.toFixed(2)}m to nearest target`,
          );
        }
      }
    });

    taskManager.on("task-completed", (event) => {
      if (event.type === "task-completed") {
        taskCompleted = true;
        console.log(`Task completed! Final score: ${event.score}`);
      }
    });

    taskManager.on("task-cleared", () => {
      currentTask = null;
      taskScore = 0;
      targetsHit = 0;
      totalTargets = 0;
      taskCompleted = false;
      taskAdminMode = false;
      // Update drag controls to remove the task object
      updateDragControls();
    });

    // Load task configuration
    taskManager
      .loadConfig("/tasks/task.json")
      .then(() => {
        availableTasks = taskManager?.getAvailableTasks() ?? [];
        console.log(`Loaded ${availableTasks.length} tasks`);
      })
      .catch((error) => {
        console.error("Failed to load task config:", error);
      });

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

    // Initialize file sharing
    fileShare = new FileShare(webrtcClient, ydoc, client);

    // Set up file sharing event listeners
    fileShare.on("fileAdded", (metadata) => {
      console.log("File added:", metadata.name);
      if (fileShare) {
        sharedFiles = fileShare.getSharedFiles();
      }
    });

    fileShare.on("fileRemoved", (fileId) => {
      console.log("File removed:", fileId);
      if (fileShare) {
        sharedFiles = fileShare.getSharedFiles();
      }
    });

    fileShare.on("transferProgress", (progress) => {
      downloadProgress.set(progress.fileId, progress.percentage);
      downloadProgress = new Map(downloadProgress);
    });

    fileShare.on("transferComplete", (fileId, fileName, blob) => {
      console.log("Transfer complete:", fileName);
      downloadProgress.delete(fileId);
      downloadProgress = new Map(downloadProgress);
    });

    fileShare.on("transferError", (fileId, error) => {
      console.error("Transfer error:", error);
      downloadProgress.delete(fileId);
      downloadProgress = new Map(downloadProgress);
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

  // Remove canvas event listener
  if (canvas) {
    canvas.removeEventListener("click", handleCanvasClick);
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

  // Clean up file sharing
  if (fileShare) {
    fileShare.destroy();
  }

  // Clean up task manager
  if (taskManager) {
    taskManager.destroy();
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
  renderer.localClippingEnabled = true;
  renderer.setTransparentSort(reversePainterSortStable);

  // Initialize pointer events for uikit interaction
  const { update } = forwardHtmlEvents(canvas, camera, scene);
  updatePointerEvents = update;

  // Initialize XR Store
  xrStore = createXRStore(canvas, scene, () => camera, renderer.xr, {
    controller: {
      model: false,
    },
    hand: {
      model: false,
    },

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
  gridHelper = new THREE.GridHelper(10, 10, 0x444444, 0x222222);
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

  // Add canvas click handler for sphere placement
  canvas.addEventListener("click", handleCanvasClick);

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

  // Update pointer events for uikit interaction
  if (updatePointerEvents) {
    updatePointerEvents(delta);
  }

  // Update task manager (for uikit elements)
  if (taskManager) {
    taskManager.update(delta);
  }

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

  gridHelper.visible = !isInXR;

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
  // for (const obj of syncedScene.getObjects()) {
  //   const material = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial;
  //   material.color.setHex((obj as any).originalColor || 0x4ecdc4);
  // }
  // // Highlight selected object
  // if (object) {
  //   const material = (object as THREE.Mesh)
  //     .material as THREE.MeshStandardMaterial;
  //   material.color.setHex(0xff6b6b); // Red highlight
  // }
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

async function loadTask(taskId: string) {
  if (!taskManager) {
    console.error("Task manager not initialized");
    return;
  }

  try {
    await taskManager.loadTask(taskId);
    console.log(`Task loaded: ${taskId}`);
  } catch (error) {
    console.error("Failed to load task:", error);
  }
}

function clearCurrentTask() {
  if (!taskManager) return;
  taskManager.clearTask();
}

/**
 * Reveal the answers for the current task
 */
function revealAnswers() {
  if (!taskManager) return;
  taskManager.revealAnswers();
}

/**
 * Toggle admin mode for task objects
 */
function toggleTaskAdminMode() {
  if (!interactionManager) return;

  taskAdminMode = !taskAdminMode;
  interactionManager.setTaskAdminMode(taskAdminMode);

  // Update drag controls to include/exclude task object
  updateDragControls();
}

/**
 * Toggle global admin mode - enables all administrative features
 */
function toggleGlobalAdminMode() {
  globalAdminMode = !globalAdminMode;

  // Sync task admin mode with global admin mode
  if (interactionManager) {
    taskAdminMode = globalAdminMode;
    interactionManager.setTaskAdminMode(globalAdminMode);
    updateDragControls();
  }

  console.log(`Global admin mode: ${globalAdminMode ? "ON" : "OFF"}`);
}

/**
 * Handle canvas click for sphere placement (desktop mode only)
 */
function handleCanvasClick(event: MouseEvent) {
  if (!taskManager || !taskManager.getCurrentTask()) return;

  // Only place spheres when admin mode is ON (task or global)
  if (!taskAdminMode && !globalAdminMode) return;

  // Don't place spheres if drag controls are active (dragging objects)
  if (dragControls && dragControls.enabled) {
    // Check if we're hovering over a draggable object
    const isDragging = (dragControls as any)._selected !== null;
    if (isDragging) return;
  }

  // Calculate normalized device coordinates
  const rect = canvas.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  const y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

  // Raycast from camera
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(new THREE.Vector2(x, y), camera);

  // Try to find intersection with surfaces
  const origin = raycaster.ray.origin;
  const direction = raycaster.ray.direction;
  const intersectionPoint = taskManager.raycastToSurface(origin, direction);

  if (intersectionPoint) {
    // Place sphere at intersection point
    taskManager.placeSphere(client, intersectionPoint);
  }
}

/**
 * Handle XR controller select event for sphere placement
 */
function handleXRSelect(event: any) {
  if (!taskManager || !taskManager.getCurrentTask()) return;

  const controller = event.target;
  const session = renderer.xr.getSession();
  if (!session) return;

  // Get reference space
  const referenceSpace = renderer.xr.getReferenceSpace();
  if (!referenceSpace) return;

  // Get the XR frame
  const frame = renderer.xr.getFrame();
  if (!frame) return;

  // Get the input source
  const inputSource = event.data?.inputSource || controller.inputSource;
  if (!inputSource) return;

  try {
    // Get the grip space (controller position)
    const gripPose = frame.getPose(inputSource.gripSpace, referenceSpace);
    if (!gripPose) return;

    // Create a ray from the controller
    const controllerMatrix = new THREE.Matrix4().fromArray(
      gripPose.transform.matrix,
    );
    const origin = new THREE.Vector3();
    const direction = new THREE.Vector3(0, 0, -1); // Forward direction

    origin.setFromMatrixPosition(controllerMatrix);
    direction.transformDirection(controllerMatrix);

    // Raycast to find surface intersection
    const intersectionPoint = taskManager.raycastToSurface(origin, direction);

    if (intersectionPoint) {
      taskManager.placeSphere(client, intersectionPoint);
    }
  } catch (error) {
    console.error("Error handling XR select:", error);
  }
}

function checkTargetHit(position: THREE.Vector3) {
  // Legacy method - no longer used, kept for backwards compatibility
  // Now using placeSphere() instead which handles hit detection internally
  console.log("checkTargetHit is deprecated - use placeSphere() instead");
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

        // Set up XR controller listeners for sphere placement
        setupXRControllers();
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

        // Set up XR controller listeners for sphere placement
        setupXRControllers();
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
 * Set up XR controller event listeners
 */
function setupXRControllers() {
  // Get controllers from renderer
  const controller1 = renderer.xr.getController(0);
  const controller2 = renderer.xr.getController(1);

  // Add select event listeners
  controller1.addEventListener("select", handleXRSelect);
  controller2.addEventListener("select", handleXRSelect);

  console.log("XR controllers set up for sphere placement");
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
  // Get all draggable objects from synced scene, filtered by interaction manager
  let draggableObjects = syncedScene.getObjects();

  if (interactionManager) {
    draggableObjects = interactionManager.getDraggableObjects(draggableObjects);
  }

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
 * Handle file upload
 */
async function handleFileUpload(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];

  if (!file || !fileShare) return;

  uploadingFile = true;

  try {
    const fileId = await fileShare.shareFile(file);
    console.log("File shared:", file.name, fileId);
    sharedFiles = fileShare.getSharedFiles();
  } catch (error) {
    console.error("Failed to share file:", error);
  } finally {
    uploadingFile = false;
    input.value = ""; // Reset input
  }
}

/**
 * Trigger file input click
 */
function triggerFileUpload() {
  fileInput?.click();
}

/**
 * Trigger GLTF file input click
 */
function triggerGltfUpload() {
  gltfFileInput?.click();
}

/**
 * Handle GLTF file upload
 */
async function handleGltfUpload(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];

  if (!file || !fileShare || !syncedScene) return;

  // Validate file type
  const isGltf =
    file.name.toLowerCase().endsWith(".gltf") ||
    file.name.toLowerCase().endsWith(".glb") ||
    file.type === "model/gltf-binary" ||
    file.type === "model/gltf+json";

  if (!isGltf) {
    input.value = "";
    return;
  }

  uploadingGltf = true;

  try {
    // First, share the file so others can access it
    const fileId = await fileShare.shareFile(file);
    console.log("GLTF file shared:", file.name, fileId);
    sharedFiles = fileShare.getSharedFiles();

    // Then create a 3D object from it
    const blob = new Blob([await file.arrayBuffer()], { type: file.type });
    await syncedScene.createObject({
      type: "gltf",
      position: new THREE.Vector3(
        Math.random() * 2 - 1,
        1.0, // At a reasonable height
        Math.random() * 2 - 3, // Between -1 and -4 meters in front
      ),
      scale: new THREE.Vector3(0.5, 0.5, 0.2), // Start with smaller scale
      gltfFileId: fileId,
      gltfBlob: blob,
    });

    updateDragControls();
    updateObjectCount();
  } catch (error) {
    console.error("Failed to upload GLTF:", error);
  } finally {
    uploadingGltf = false;
    input.value = ""; // Reset input
  }
}

/**
 * Download a shared file
 */
async function downloadFile(fileId: string, fileName: string) {
  if (!fileShare) return;

  try {
    console.log("Requesting file:", fileName);
    // The file will be auto-downloaded when transfer completes
    await fileShare.requestFile(fileId);
  } catch (error) {
    console.error("Failed to download file:", error);
  }
}

/**
 * Add a GLTF object to the scene from a shared file
 */
async function addGltfToScene(fileId: string, fileName: string) {
  if (!fileShare || !syncedScene) return;

  try {
    console.log("Loading GLTF file:", fileName);
    const blob = await fileShare.requestFile(fileId);

    await syncedScene.createObject({
      type: "gltf",
      position: new THREE.Vector3(
        Math.random() * 2 - 1,
        1.0,
        Math.random() * 2 - 3,
      ),
      scale: new THREE.Vector3(0.5, 0.5, 0.5),
      gltfFileId: fileId,
      gltfBlob: blob,
    });

    updateDragControls();
    updateObjectCount();
  } catch (error) {
    console.error("Failed to add GLTF to scene:", error);
  }
}

/**
 * Check if a file is a GLTF/GLB file
 */
function isGltfFile(file: FileMetadata): boolean {
  const name = file.name.toLowerCase();
  return (
    name.endsWith(".gltf") ||
    name.endsWith(".glb") ||
    file.type === "model/gltf-binary" ||
    file.type === "model/gltf+json"
  );
}

/**
 * Remove a file (only if you own it)
 */
function removeFile(fileId: string) {
  if (!fileShare) return;

  fileShare.removeFile(fileId);
  sharedFiles = fileShare.getSharedFiles();
}

/**
 * Format file size for display
 */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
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

  <!-- Global Admin Mode Toggle -->
  <div class="global-admin-section">
    <button
      onclick={toggleGlobalAdminMode}
      class:admin-active={globalAdminMode}
      class="global-admin-btn"
    >
      {globalAdminMode
        ? "🔓 GLOBAL ADMIN MODE: ON"
        : "🔒 Global Admin Mode: OFF"}
    </button>
    {#if globalAdminMode}
      <p class="admin-warning">
        ⚠️ Admin mode enabled - full access to all features
      </p>
    {/if}
  </div>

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

  <div class="files-list">
    <h3>Shared Files ({sharedFiles.length})</h3>
    <div class="file-items">
      {#each sharedFiles as file (file.id)}
        <div class="file-item" class:gltf-file={isGltfFile(file)}>
          <div class="file-info">
            <span class="file-name">
              {isGltfFile(file) ? "🎨" : "📄"}
              {file.name}
            </span>
            <span class="file-meta">
              {formatFileSize(file.size)} · by {file.ownerUsername}
              {#if isGltfFile(file)}
                <span class="gltf-badge">3D Model</span>
              {/if}
            </span>
          </div>
          <div class="file-actions">
            {#if downloadProgress.has(file.id)}
              <div class="progress-bar">
                <div
                  class="progress-fill"
                  style="width: {downloadProgress.get(file.id)}%"
                ></div>
                <span class="progress-text">
                  {downloadProgress.get(file.id)?.toFixed(0)}%
                </span>
              </div>
            {:else if file.ownerId === client}
              <button
                class="file-btn remove-btn"
                onclick={() => removeFile(file.id)}
              >
                Remove
              </button>
            {:else}
              {#if isGltfFile(file)}
                <button
                  class="file-btn add-to-scene-btn"
                  onclick={() => addGltfToScene(file.id, file.name)}
                >
                  Add to Scene
                </button>
              {/if}
              <button
                class="file-btn download-btn"
                onclick={() => downloadFile(file.id, file.name)}
              >
                Download
              </button>
            {/if}
          </div>
        </div>
      {/each}
    </div>
  </div>

  <div class="scene-container">
    <canvas bind:this={canvas}></canvas>
    <div class="instructions">
      <p>🖱️ Drag objects to move them in real-time</p>
      <p>🔄 Right-click + drag to rotate camera</p>
      <p>🔍 Scroll to zoom in/out</p>
      <p>Objects sync instantly with all connected peers!</p>
    </div>
  </div>

  <!-- Task Management Section -->
  {#if availableTasks.length > 0}
    <div class="task-section">
      <h3>Tasks</h3>

      {#if currentTask}
        <div class="current-task">
          <h4>{currentTask.title}</h4>
          <div class="task-progress">
            <p>Score: <strong>{taskScore}</strong> points</p>
            <p>Targets: <strong>{targetsHit}/{totalTargets}</strong></p>
            {#if taskCompleted}
              <p class="task-complete">✅ Task Completed!</p>
            {/if}
          </div>
          <div class="task-actions">
            <button
              onclick={toggleTaskAdminMode}
              class:xr-button={taskAdminMode}
              disabled={globalAdminMode}
            >
              {taskAdminMode || globalAdminMode
                ? "🔓 Admin Mode ON"
                : "🔒 Admin Mode OFF"}
            </button>
            <button
              onclick={revealAnswers}
              class="xr-button"
              disabled={!globalAdminMode && !taskAdminMode}
              >Reveal Answers</button
            >
            <button
              onclick={clearCurrentTask}
              class="danger"
              disabled={!globalAdminMode}>Clear Task</button
            >
          </div>
        </div>
      {:else}
        <div class="task-list">
          <p>Select a task to begin:</p>
          {#each availableTasks as task}
            <button onclick={() => loadTask(task.id)} class="task-btn">
              {task.title}
            </button>
          {/each}
        </div>
      {/if}
    </div>
  {/if}

  <div class="actions">
    <button onclick={addCube} disabled={!globalAdminMode}>Add Cube</button>
    <button onclick={addSphere} disabled={!globalAdminMode}>Add Sphere</button>
    <button onclick={clearScene} class="danger" disabled={!globalAdminMode}
      >Clear Scene</button
    >
    <button onclick={syncAll}>Force Sync All</button>
    {#if isXRSupported && !isInXR}
      <button onclick={enterAR} class="xr-button">Enter AR</button>
      <button onclick={enterVR} class="xr-button">Enter VR</button>
    {/if}
  </div>

  <div class="file-actions">
    <input
      type="file"
      bind:this={fileInput}
      onchange={handleFileUpload}
      style="display: none;"
    />
    <input
      type="file"
      bind:this={gltfFileInput}
      accept=".gltf,.glb,model/gltf-binary,model/gltf+json"
      onchange={handleGltfUpload}
      style="display: none;"
    />
    <button
      onclick={triggerFileUpload}
      class="file-upload-btn"
      disabled={uploadingFile || !globalAdminMode}
    >
      {uploadingFile ? "📤 Uploading..." : "📤 Share File"}
    </button>
    <button
      onclick={triggerGltfUpload}
      class="gltf-upload-btn"
      disabled={uploadingGltf || !globalAdminMode}
    >
      {uploadingGltf ? "🎨 Uploading Model..." : "🎨 Upload 3D Model"}
    </button>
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

button:disabled {
  background: #95a5a6;
  cursor: not-allowed;
  transform: none;
  opacity: 0.6;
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

/* Global Admin Mode Styles */
.global-admin-section {
  background: linear-gradient(135deg, #c0392b 0%, #8e44ad 100%);
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
  border: 2px solid #e74c3c;
  box-shadow: 0 4px 12px rgba(231, 76, 60, 0.4);
}

.global-admin-btn {
  width: 100%;
  padding: 1rem 1.5rem;
  background: rgba(255, 255, 255, 0.15);
  color: white;
  border: 2px solid rgba(255, 255, 255, 0.3);
  border-radius: 6px;
  font-size: 1.1rem;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.3s;
  text-transform: uppercase;
  letter-spacing: 0.5px;
}

.global-admin-btn:hover {
  background: rgba(255, 255, 255, 0.25);
  border-color: rgba(255, 255, 255, 0.5);
  transform: translateY(-2px);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.3);
}

.global-admin-btn.admin-active {
  background: rgba(46, 204, 113, 0.3);
  border-color: #2ecc71;
  animation: pulse 2s infinite;
}

@keyframes pulse {
  0%,
  100% {
    box-shadow: 0 0 20px rgba(46, 204, 113, 0.4);
  }
  50% {
    box-shadow: 0 0 30px rgba(46, 204, 113, 0.7);
  }
}

.admin-warning {
  margin: 0.75rem 0 0 0;
  color: #f1c40f;
  font-weight: 600;
  font-size: 0.95rem;
  text-align: center;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
}

.file-actions {
  margin: 1rem 0;
}

.file-upload-btn {
  background: #27ae60;
}

.file-upload-btn:hover:not(:disabled) {
  background: #229954;
  box-shadow: 0 4px 8px rgba(39, 174, 96, 0.3);
}

.file-upload-btn:disabled {
  background: #95a5a6;
  cursor: not-allowed;
  transform: none;
}

.gltf-upload-btn {
  background: #9b59b6;
}

.gltf-upload-btn:hover:not(:disabled) {
  background: #8e44ad;
  box-shadow: 0 4px 8px rgba(155, 89, 182, 0.3);
}

.gltf-upload-btn:disabled {
  background: #95a5a6;
  cursor: not-allowed;
  transform: none;
}

.files-list {
  background: #1a1a2e;
  color: #fff;
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
  border: 1px solid #27ae60;
}

.files-list h3 {
  margin: 0 0 1rem 0;
  font-size: 1.1rem;
  color: #27ae60;
}

.file-items {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.file-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.75rem;
  background: rgba(39, 174, 96, 0.1);
  border-radius: 4px;
  border: 1px solid rgba(39, 174, 96, 0.3);
  transition: all 0.2s;
}

.file-item.gltf-file {
  background: rgba(155, 89, 182, 0.1);
  border-color: rgba(155, 89, 182, 0.3);
}

.file-item:hover {
  background: rgba(39, 174, 96, 0.15);
  border-color: rgba(39, 174, 96, 0.5);
}

.file-item.gltf-file:hover {
  background: rgba(155, 89, 182, 0.15);
  border-color: rgba(155, 89, 182, 0.5);
}

.file-info {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  flex: 1;
}

.file-name {
  font-weight: 500;
  color: #fff;
  font-size: 0.95rem;
}

.file-meta {
  font-size: 0.8rem;
  color: #95a5a6;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.gltf-badge {
  background: rgba(155, 89, 182, 0.8);
  color: white;
  padding: 0.15rem 0.4rem;
  border-radius: 3px;
  font-size: 0.7rem;
  font-weight: 600;
  text-transform: uppercase;
}

.file-actions {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.file-btn {
  padding: 0.4rem 0.8rem;
  border: none;
  border-radius: 4px;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
}

.download-btn {
  background: #3498db;
  color: white;
}

.download-btn:hover {
  background: #2980b9;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(52, 152, 219, 0.3);
}

.remove-btn {
  background: #e74c3c;
  color: white;
}

.remove-btn:hover {
  background: #c0392b;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(231, 76, 60, 0.3);
}

.add-to-scene-btn {
  background: #9b59b6;
  color: white;
}

.add-to-scene-btn:hover {
  background: #8e44ad;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(155, 89, 182, 0.3);
}

.progress-bar {
  position: relative;
  width: 120px;
  height: 24px;
  background: rgba(255, 255, 255, 0.1);
  border-radius: 4px;
  overflow: hidden;
}

.progress-fill {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  background: linear-gradient(90deg, #3498db, #2ecc71);
  transition: width 0.3s ease;
}

.progress-text {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  font-size: 0.75rem;
  font-weight: 600;
  color: white;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.5);
}

.task-section {
  background: #1a1a2e;
  color: #fff;
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
  border: 1px solid #4ecdc4;
}

.task-section h3 {
  margin: 0 0 1rem 0;
  font-size: 1.1rem;
  color: #4ecdc4;
}

.current-task {
  background: rgba(78, 205, 196, 0.1);
  padding: 1rem;
  border-radius: 4px;
  border: 1px solid rgba(78, 205, 196, 0.3);
}

.task-progress {
  margin: 0.5rem 0;
}

.task-complete {
  color: #2ecc71;
  font-weight: 500;
}

.task-list {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.task-btn {
  padding: 0.75rem;
  background: #3498db;
  color: white;
  border: none;
  border-radius: 4px;
  font-size: 0.9rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
}

.task-btn:hover {
  background: #2980b9;
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(52, 152, 219, 0.3);
}

/* Task Management Styles */
.task-section {
  background: #1a1a2e;
  color: #fff;
  padding: 1rem;
  border-radius: 8px;
  margin: 1rem 0;
  border: 1px solid #f39c12;
}

.task-section h3 {
  margin: 0 0 1rem 0;
  font-size: 1.2rem;
  color: #f39c12;
}

.task-list {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.task-list p {
  margin: 0 0 0.5rem 0;
  font-size: 0.95rem;
  color: #ecf0f1;
}

.task-btn {
  padding: 0.75rem 1.5rem;
  background: #3498db;
  color: white;
  border: none;
  border-radius: 4px;
  font-size: 0.95rem;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
  text-align: left;
}

.task-btn:hover {
  background: #2980b9;
  transform: translateY(-1px);
  box-shadow: 0 4px 8px rgba(52, 152, 219, 0.3);
}

.current-task {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.current-task h4 {
  margin: 0;
  font-size: 1.1rem;
  color: #f39c12;
}

.task-progress {
  background: rgba(243, 156, 18, 0.1);
  padding: 1rem;
  border-radius: 4px;
  border: 1px solid rgba(243, 156, 18, 0.3);
}

.task-progress p {
  margin: 0.5rem 0;
  font-size: 0.95rem;
}

.task-progress strong {
  color: #f39c12;
}

.task-complete {
  color: #2ecc71;
  font-weight: 600;
  font-size: 1.1rem;
  margin-top: 0.5rem;
}

.task-actions {
  display: flex;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.task-actions button {
  flex: 1;
  min-width: 150px;
}
</style>
