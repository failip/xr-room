import * as THREE from 'three';
import * as Y from 'yjs';
import type { WebRTCClient } from '../messaging/webrtc-client';
import { enableXRInteractions } from './interactions';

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
  type?: 'cube' | 'sphere' | 'cylinder';
  position?: THREE.Vector3;
  rotation?: THREE.Euler;
  scale?: THREE.Vector3;
  color?: number;
  metadata?: Record<string, any>;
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
   * Set up listeners for realtime and transactional updates
   */
  private setupListeners(): void {
    // Listen for realtime transform updates from peers
    this.realtimeMessageHandler = (message, from, username) => {
      if (message.type === 'realtime-transform') {
        this.handleRealtimeUpdate(message as RealtimeTransformMessage);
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
  createObject(options: SyncedObjectOptions = {}): THREE.Object3D {
    const id = `object_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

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

    // Create object data
    const objectData: SyncedObjectData = {
      id,
      type: options.type || 'cube',
      position: { x: mesh.position.x, y: mesh.position.y, z: mesh.position.z },
      rotation: { x: mesh.rotation.x, y: mesh.rotation.y, z: mesh.rotation.z },
      scale: { x: mesh.scale.x, y: mesh.scale.y, z: mesh.scale.z },
      color: options.color ?? 0x4ecdc4,
      metadata: options.metadata,
    };

    // Store locally
    this.objects.set(id, mesh);
    this.objectData.set(id, objectData);

    // Add to scene
    this.scene.add(mesh);

    // Enable XR interactions automatically
    enableXRInteractions(mesh, this, this.onHighlightCallback);

    // Sync to all peers (transactional)
    this.syncAll();

    return mesh;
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
  private handleRealtimeUpdate(message: RealtimeTransformMessage): void {
    const object = this.objects.get(message.objectId);
    if (object) {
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
        enableXRInteractions(object, this, this.onHighlightCallback);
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
    this.syncAll();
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

    this.clear();
  }
}
