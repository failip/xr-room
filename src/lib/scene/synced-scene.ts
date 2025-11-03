import * as THREE from 'three';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as Y from 'yjs';
import type { WebRTCClient } from '../messaging/webrtc-client';
import { enableXRInteractions, InteractionManager } from './interactions';

/**
 * Represents a synced object in the scene
 */
export interface SyncedObjectData {
  id: string;
  type: string;
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number };
  scale: { x: number; y: number; z: number };
  color?: number;
  metadata?: Record<string, any>;
  gltfFileId?: string; // Reference to a shared GLTF file
  taskData?: {
    taskId: string;
    taskConfigUrl?: string;
    targetsHit: string[];
    score: number;
    completed: boolean;
    totalTargets: number;
    answerRevealed?: boolean;
  };
}

/**
 * Realtime transform update message (bypasses Yjs for immediate updates)
 */
interface RealtimeTransformMessage {
  type: 'realtime-transform';
  objectId: string;
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number };
  scale: { x: number; y: number; z: number };
  timestamp: number;
}

/**
 * Options for creating a synced object
 */
export interface SyncedObjectOptions {
  type?: 'cube' | 'sphere' | 'cylinder' | 'gltf' | 'task';
  position?: THREE.Vector3;
  rotation?: THREE.Euler;
  scale?: THREE.Vector3;
  color?: number;
  metadata?: Record<string, any>;
  gltfFileId?: string; // Reference to a shared GLTF file
  gltfBlob?: Blob; // Optional blob for immediate GLTF loading
  taskData?: {
    taskId: string;
    taskConfigUrl?: string;
    targetsHit: string[];
    score: number;
    completed: boolean;
    totalTargets: number;
    answerRevealed?: boolean;
  };
}

/**
 * SyncedScene manages a Three.js scene with automatic synchronization
 * across multiple clients using WebRTC and Yjs.
 * 
 * It provides two synchronization modes:
 * - Realtime: Immediate updates sent during interactions (e.g., dragging)
 * - Transactional: Batched updates for persistence (e.g., final position after drag)
 */
export class SyncedScene {
  private scene: THREE.Scene;
  private webrtcClient: WebRTCClient;
  private ydoc: Y.Doc;
  private ymap: Y.Map<any>;

  private objects = new Map<string, THREE.Object3D>();
  private objectData = new Map<string, SyncedObjectData>();

  private realtimeMessageHandler: ((message: any, from: string, username: string) => void) | null = null;
  private yjsObserver: (() => void) | null = null;
  private onHighlightCallback?: (object: THREE.Object3D | null) => void;
  private interactionManager?: InteractionManager;

  // Track latest timestamp per object per peer for realtime updates
  private latestTimestamps = new Map<string, Map<string, number>>();

  // GLTF loader instance
  private gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  // Cache for loaded GLTF models (fileId -> loaded scene)
  private gltfCache = new Map<string, THREE.Group>();
  // Callback for requesting GLTF file blobs
  private gltfBlobProvider?: (fileId: string) => Promise<Blob>;

  constructor(scene: THREE.Scene, webrtcClient: WebRTCClient, ydoc: Y.Doc) {
    this.scene = scene;
    this.webrtcClient = webrtcClient;
    this.ydoc = ydoc;
    this.ymap = ydoc.getMap('sceneObjects');

    this.setupListeners();
  }

  /**
   * Set a callback for object highlighting during interactions
   */
  setHighlightCallback(callback: (object: THREE.Object3D | null) => void): void {
    this.onHighlightCallback = callback;
  }

  /**
   * Set the interaction manager
   */
  setInteractionManager(manager: InteractionManager): void {
    this.interactionManager = manager;
    manager.setSyncedScene(this);
  }

  /**
   * Set a provider function for retrieving GLTF file blobs
   */
  setGltfBlobProvider(provider: (fileId: string) => Promise<Blob>): void {
    this.gltfBlobProvider = provider;
  }

  /**
   * Set up listeners for realtime and transactional updates
   */
  private setupListeners(): void {
    // Listen for realtime transform updates from peers
    this.realtimeMessageHandler = (message, from, username) => {
      if (message.type === 'realtime-transform') {
        this.handleRealtimeUpdate(message as RealtimeTransformMessage, from);
      }
    };
    this.webrtcClient.on('messageReceived', this.realtimeMessageHandler);

    // Listen for Yjs transactional updates
    this.yjsObserver = () => {
      const syncedData = this.ymap.get('objects');
      if (syncedData) {
        this.applyTransactionalUpdates(syncedData);
      }
    };
    this.ymap.observe(this.yjsObserver);

    // Initialize from existing Yjs data
    const existingData = this.ymap.get('objects');
    if (existingData) {
      this.applyTransactionalUpdates(existingData);
    }
  }

  /**
   * Create a synced Three.js object
   */
  async createObject(options: SyncedObjectOptions = {}): Promise<THREE.Object3D> {
    const id = `object_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    let object: THREE.Object3D;

    // Handle task objects (empty group that will be populated by TaskManager)
    if (options.type === 'task') {
      const group = new THREE.Group();

      // Set transform
      if (options.position) group.position.copy(options.position);
      if (options.rotation) group.rotation.copy(options.rotation);
      if (options.scale) group.scale.copy(options.scale);

      // Store metadata
      (group as any).syncId = id;
      (group as any).syncType = 'task';
      (group as any).isTask = true;
      (group as any).taskData = options.taskData;

      object = group;
    }
    // Handle GLTF objects
    else if (options.type === 'gltf' && (options.gltfFileId || options.gltfBlob)) {
      const group = new THREE.Group();

      // Set transform
      if (options.position) group.position.copy(options.position);
      if (options.rotation) group.rotation.copy(options.rotation);
      if (options.scale) group.scale.copy(options.scale);

      // Store metadata
      (group as any).syncId = id;
      (group as any).syncType = 'gltf';
      (group as any).gltfFileId = options.gltfFileId;
      (group as any).isGltf = true;

      object = group;

      // Load GLTF model asynchronously
      if (options.gltfBlob) {
        await this.loadGltfFromBlob(group, options.gltfBlob, options.gltfFileId);
      } else if (options.gltfFileId) {
        // Will be loaded later via loadGltfForObject
        (group as any).needsGltfLoad = true;
      }
    } else {
      // Handle primitive objects (cube, sphere, cylinder)
      const geometry = this.createGeometry(options.type || 'cube');
      const material = new THREE.MeshStandardMaterial({
        color: options.color ?? 0x4ecdc4,
        metalness: 0.5,
        roughness: 0.5,
      });

      const mesh = new THREE.Mesh(geometry, material);

      // Set transform
      if (options.position) mesh.position.copy(options.position);
      if (options.rotation) mesh.rotation.copy(options.rotation);
      if (options.scale) mesh.scale.copy(options.scale);

      // Store metadata
      (mesh as any).syncId = id;
      (mesh as any).syncType = options.type || 'cube';
      (mesh as any).originalColor = options.color ?? 0x4ecdc4;

      object = mesh;
    }

    // Create object data
    const objectData: SyncedObjectData = {
      id,
      type: options.type || 'cube',
      position: { x: object.position.x, y: object.position.y, z: object.position.z },
      rotation: { x: object.rotation.x, y: object.rotation.y, z: object.rotation.z },
      scale: { x: object.scale.x, y: object.scale.y, z: object.scale.z },
      color: options.color ?? 0x4ecdc4,
      metadata: options.metadata,
      gltfFileId: options.gltfFileId,
      taskData: options.taskData,
    };

    // Store locally
    this.objects.set(id, object);
    this.objectData.set(id, objectData);

    // Add to scene
    this.scene.add(object);

    // Enable XR interactions automatically
    enableXRInteractions(object, this, {
      onHighlight: this.onHighlightCallback,
      interactionManager: this.interactionManager,
    });

    // Sync to all peers (transactional)
    this.syncAll();

    return object;
  }

  /**
   * Remove a synced object from the scene
   */
  removeObject(object: THREE.Object3D): void {
    const id = (object as any).syncId;
    if (id) {
      this.scene.remove(object);
      this.objects.delete(id);
      this.objectData.delete(id);
      this.latestTimestamps.delete(id);
      this.syncAll();
    }
  }

  /**
   * Send a realtime update for an object (immediate, not persisted)
   * Use this during continuous interactions like dragging
   */
  sendRealtimeUpdate(object: THREE.Object3D): void {
    const id = (object as any).syncId;
    if (!id) return;

    const message: RealtimeTransformMessage = {
      type: 'realtime-transform',
      objectId: id,
      position: { x: object.position.x, y: object.position.y, z: object.position.z },
      rotation: { x: object.rotation.x, y: object.rotation.y, z: object.rotation.z },
      scale: { x: object.scale.x, y: object.scale.y, z: object.scale.z },
      timestamp: Date.now(),
    };

    this.webrtcClient.sendMessage(message);

    // Update local data
    const data = this.objectData.get(id);
    if (data) {
      data.position = message.position;
      data.rotation = message.rotation;
      data.scale = message.scale;
    }
  }

  /**
   * Send a transactional update for an object (persisted via Yjs)
   * Use this for final states after interactions complete
   */
  sendTransactionalUpdate(object: THREE.Object3D): void {
    const id = (object as any).syncId;
    if (!id) return;

    const data = this.objectData.get(id);
    if (data) {
      data.position = { x: object.position.x, y: object.position.y, z: object.position.z };
      data.rotation = { x: object.rotation.x, y: object.rotation.y, z: object.rotation.z };
      data.scale = { x: object.scale.x, y: object.scale.y, z: object.scale.z };

      this.syncAll();
    }
  }

  /**
   * Update object transform locally and optionally sync
   */
  updateObject(
    object: THREE.Object3D,
    transform: {
      position?: THREE.Vector3;
      rotation?: THREE.Euler;
      scale?: THREE.Vector3;
    },
    mode: 'realtime' | 'transactional' | 'local' = 'local'
  ): void {
    if (transform.position) object.position.copy(transform.position);
    if (transform.rotation) object.rotation.copy(transform.rotation);
    if (transform.scale) object.scale.copy(transform.scale);

    if (mode === 'realtime') {
      this.sendRealtimeUpdate(object);
    } else if (mode === 'transactional') {
      this.sendTransactionalUpdate(object);
    }
  }

  /**
   * Handle incoming realtime updates from peers
   */
  private handleRealtimeUpdate(message: RealtimeTransformMessage, peerId: string): void {
    const object = this.objects.get(message.objectId);
    if (!object) return;

    // Get or create timestamp map for this object
    let objectTimestamps = this.latestTimestamps.get(message.objectId);
    if (!objectTimestamps) {
      objectTimestamps = new Map<string, number>();
      this.latestTimestamps.set(message.objectId, objectTimestamps);
    }

    // Check if this update is newer than the latest from this peer
    const latestTimestamp = objectTimestamps.get(peerId) ?? 0;
    if (message.timestamp < latestTimestamp) {
      console.debug(
        `[SyncedScene] Ignoring out-of-order update for object ${message.objectId} from ${peerId}: ` +
        `${message.timestamp} < ${latestTimestamp}`
      );
      return;
    }

    // Update timestamp for this peer
    objectTimestamps.set(peerId, message.timestamp);

    // Apply the update
    object.position.set(message.position.x, message.position.y, message.position.z);
    object.rotation.set(message.rotation.x, message.rotation.y, message.rotation.z);
    object.scale.set(message.scale.x, message.scale.y, message.scale.z);

    // Update local data
    const data = this.objectData.get(message.objectId);
    if (data) {
      data.position = message.position;
      data.rotation = message.rotation;
      data.scale = message.scale;
    }
  }

  /**
   * Apply transactional updates from Yjs
   */
  private applyTransactionalUpdates(syncedData: Record<string, SyncedObjectData>): void {
    const syncedIds = new Set(Object.keys(syncedData));

    // Remove objects that no longer exist
    for (const [id, object] of this.objects) {
      if (!syncedIds.has(id)) {
        this.scene.remove(object);
        this.objects.delete(id);
        this.objectData.delete(id);
      }
    }

    // Add or update objects
    for (const [id, data] of Object.entries(syncedData)) {
      let object = this.objects.get(id);

      if (!object) {
        // Create new object from synced data
        object = this.createObjectFromData(data);
        this.objects.set(id, object);
        this.objectData.set(id, data);
        this.scene.add(object);

        // Enable XR interactions for synced objects
        enableXRInteractions(object, this, {
          onHighlight: this.onHighlightCallback,
          interactionManager: this.interactionManager,
        });
      } else {
        // Update existing object
        object.position.set(data.position.x, data.position.y, data.position.z);
        object.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
        object.scale.set(data.scale.x, data.scale.y, data.scale.z);
        this.objectData.set(id, data);
      }
    }
  }

  /**
   * Create a Three.js object from synced data
   */
  private createObjectFromData(data: SyncedObjectData): THREE.Object3D {
    if (data.type === 'task') {
      // Create a group for task object
      const group = new THREE.Group();
      group.position.set(data.position.x, data.position.y, data.position.z);
      group.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
      group.scale.set(data.scale.x, data.scale.y, data.scale.z);

      (group as any).syncId = data.id;
      (group as any).syncType = 'task';
      (group as any).isTask = true;
      (group as any).taskData = data.taskData;
      (group as any).needsTaskLoad = true;

      return group;
    }

    if (data.type === 'gltf' && data.gltfFileId) {
      // Create a group for GLTF object
      const group = new THREE.Group();
      group.position.set(data.position.x, data.position.y, data.position.z);
      group.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
      group.scale.set(data.scale.x, data.scale.y, data.scale.z);

      (group as any).syncId = data.id;
      (group as any).syncType = 'gltf';
      (group as any).gltfFileId = data.gltfFileId;
      (group as any).isGltf = true;
      (group as any).needsGltfLoad = true;

      // Load GLTF asynchronously
      this.loadGltfForObject(group, data.gltfFileId).catch(error => {
        console.error(`Failed to load GLTF for object ${data.id}:`, error);
      });

      return group;
    }

    // Handle primitive objects
    const geometry = this.createGeometry(data.type);
    const material = new THREE.MeshStandardMaterial({
      color: data.color ?? 0x4ecdc4,
      metalness: 0.5,
      roughness: 0.5,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(data.position.x, data.position.y, data.position.z);
    mesh.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
    mesh.scale.set(data.scale.x, data.scale.y, data.scale.z);

    (mesh as any).syncId = data.id;
    (mesh as any).syncType = data.type;
    (mesh as any).originalColor = data.color ?? 0x4ecdc4;

    return mesh;
  }

  /**
   * Create geometry based on type
   */
  private createGeometry(type: string): THREE.BufferGeometry {
    switch (type) {
      case 'sphere':
        return new THREE.SphereGeometry(0.5, 32, 32);
      case 'cylinder':
        return new THREE.CylinderGeometry(0.5, 0.5, 1, 32);
      case 'cube':
      default:
        return new THREE.BoxGeometry(1, 1, 1);
    }
  }

  /**
   * Sync all objects to peers via Yjs
   */
  private syncAll(): void {
    const dataToSync: Record<string, SyncedObjectData> = {};

    for (const [id, data] of this.objectData) {
      dataToSync[id] = data;
    }

    this.ydoc.transact(() => {
      this.ymap.set('objects', dataToSync);
    });
  }

  /**
   * Get all synced objects
   */
  getObjects(): THREE.Object3D[] {
    return Array.from(this.objects.values());
  }

  /**
   * Get object by ID
   */
  getObjectById(id: string): THREE.Object3D | undefined {
    return this.objects.get(id);
  }

  /**
   * Get object data
   */
  getObjectData(object: THREE.Object3D): SyncedObjectData | undefined {
    const id = (object as any).syncId;
    return id ? this.objectData.get(id) : undefined;
  }

  /**
   * Clear all objects from the scene
   */
  clear(): void {
    for (const object of this.objects.values()) {
      this.scene.remove(object);
    }
    this.objects.clear();
    this.objectData.clear();
    this.latestTimestamps.clear();
    this.syncAll();
  }

  /**
   * Load a GLTF model from a blob
   */
  private async loadGltfFromBlob(group: THREE.Group, blob: Blob, fileId?: string): Promise<void> {
    try {
      const gltf = await this.gltfLoader.parseAsync(await blob.arrayBuffer(), '');

      // Cache the loaded scene
      if (fileId) {
        this.gltfCache.set(fileId, gltf.scene.clone());
      }

      // Add the model to the group
      group.add(gltf.scene);

      // Mark as loaded
      (group as any).needsGltfLoad = false;

      console.debug(`[SyncedScene] Loaded GLTF model for object ${(group as any).syncId}`);
    } catch (error) {
      console.error('[SyncedScene] Failed to load GLTF:', error);
      throw error;
    }
  }

  /**
   * Load a GLTF model for an existing object
   */
  private async loadGltfForObject(group: THREE.Group, fileId: string): Promise<void> {
    // Check cache first
    if (this.gltfCache.has(fileId)) {
      const cached = this.gltfCache.get(fileId)!;
      group.add(cached.clone());
      (group as any).needsGltfLoad = false;
      console.debug(`[SyncedScene] Loaded GLTF from cache for object ${(group as any).syncId}`);
      return;
    }

    // Request the blob from the provider
    if (!this.gltfBlobProvider) {
      throw new Error('No GLTF blob provider set');
    }

    const blob = await this.gltfBlobProvider(fileId);
    await this.loadGltfFromBlob(group, blob, fileId);
  }

  /**
   * Check if object is a GLTF object
   */
  isGltfObject(object: THREE.Object3D): boolean {
    return (object as any).isGltf === true;
  }

  /**
   * Get GLTF file ID for an object
   */
  getGltfFileId(object: THREE.Object3D): string | undefined {
    return (object as any).gltfFileId;
  }

  /**
   * Check if object is a task object
   */
  isTaskObject(object: THREE.Object3D): boolean {
    return (object as any).isTask === true;
  }

  /**
   * Get task data for an object
   */
  getTaskData(object: THREE.Object3D): SyncedObjectData['taskData'] | undefined {
    return (object as any).taskData;
  }

  /**
   * Update task data for a task object
   */
  updateTaskData(object: THREE.Object3D, taskData: SyncedObjectData['taskData']): void {
    const id = (object as any).syncId;
    if (!id || !this.isTaskObject(object)) return;

    // Update local metadata
    (object as any).taskData = taskData;

    // Update synced data
    const data = this.objectData.get(id);
    if (data) {
      data.taskData = taskData;
      this.syncAll();
    }
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    if (this.realtimeMessageHandler) {
      this.webrtcClient.off('messageReceived', this.realtimeMessageHandler);
      this.realtimeMessageHandler = null;
    }

    if (this.yjsObserver) {
      this.ymap.unobserve(this.yjsObserver);
      this.yjsObserver = null;
    }

    this.gltfCache.clear();
    this.clear();
  }
}
