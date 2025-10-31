import { Container, Text } from '@pmndrs/uikit';
import { Panel } from '@pmndrs/uikit-horizon';
import * as THREE from 'three';
import * as Y from 'yjs';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { SyncedScene } from '../scene/synced-scene';
import type {
  MaterialConfig,
  PrimitiveConfig,
  Target,
  Task,
  TaskConfig
} from './task';

/**
 * Task state tracking
 */
interface TaskState {
  taskId: string;
  targetsHit: Set<string>;
  totalTargets: number;
  score: number;
  completed: boolean;
}

/**
 * Event types for task manager
 */
export type TaskEvent =
  | { type: 'task-loaded'; task: Task }
  | { type: 'target-hit'; targetId: string; target: Target; points: number }
  | { type: 'task-completed'; taskId: string; score: number }
  | { type: 'task-cleared' };

/**
 * TaskManager manages loading and tracking task configurations
 */
export class TaskManager {
  private scene: THREE.Scene;
  private syncedScene: SyncedScene;
  private gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  private ydoc: Y.Doc;
  private ytaskMap: Y.Map<any>;

  private config: TaskConfig | null = null;
  private currentTask: Task | null = null;
  private taskState: TaskState | null = null;

  // Scene objects
  private surfaces = new Map<string, THREE.Object3D>();
  private assets = new Map<string, THREE.Group>();
  private targets = new Map<string, THREE.Object3D>();
  private signs = new Map<string, THREE.Object3D>();

  // Event listeners
  private eventListeners = new Map<string, Array<(event: TaskEvent) => void>>();

  // Raycaster for hit detection
  private raycaster = new THREE.Raycaster();
  private hitRadius = 0.5; // Default hit detection radius

  // Yjs observer
  private yjsObserver: (() => void) | null = null;

  constructor(scene: THREE.Scene, syncedScene: SyncedScene, ydoc: Y.Doc) {
    this.scene = scene;
    this.syncedScene = syncedScene;
    this.ydoc = ydoc;
    this.ytaskMap = ydoc.getMap('taskState');

    this.setupYjsListener();
  }

  /**
   * Set up Yjs listener for task state changes
   */
  private setupYjsListener(): void {
    this.yjsObserver = () => {
      const syncedTaskId = this.ytaskMap.get('currentTaskId');
      const syncedTaskState = this.ytaskMap.get('taskState');

      // If task is cleared remotely, clear it locally
      if (!syncedTaskId && this.currentTask) {
        console.log('Task cleared by remote client');
        this.clearTaskInternal();
        this.emit({ type: 'task-cleared' });
        return;
      }

      // If a task is loaded remotely, sync it locally
      if (syncedTaskId && syncedTaskId !== this.currentTask?.id) {
        this.loadTaskFromSync(syncedTaskId, syncedTaskState);
        return;
      }

      // Update task state if it changed
      if (syncedTaskState && this.taskState && syncedTaskId === this.currentTask?.id) {
        this.updateTaskStateFromSync(syncedTaskState);
      }
    };

    this.ytaskMap.observe(this.yjsObserver);

    // Load existing task if any
    const existingTaskId = this.ytaskMap.get('currentTaskId');
    if (existingTaskId) {
      const existingTaskState = this.ytaskMap.get('taskState');
      this.loadTaskFromSync(existingTaskId, existingTaskState);
    }
  }

  /**
   * Load a task based on synced data
   */
  private async loadTaskFromSync(taskId: string, syncedState?: any): Promise<void> {
    try {
      await this.loadTask(taskId, true); // Don't re-sync when loading from sync

      // Apply synced state if provided
      if (syncedState && this.taskState) {
        this.taskState.targetsHit = new Set(syncedState.targetsHit || []);
        this.taskState.score = syncedState.score || 0;
        this.taskState.completed = syncedState.completed || false;

        // Update visual state of targets
        for (const targetId of this.taskState.targetsHit) {
          const targetObject = this.targets.get(targetId);
          if (targetObject) {
            this.applyTargetHitVisuals(targetObject);
          }
        }
      }
    } catch (error) {
      console.error(`Failed to load synced task ${taskId}:`, error);
    }
  }

  /**
   * Update local task state from synced data
   */
  private updateTaskStateFromSync(syncedState: any): void {
    if (!this.taskState) return;

    const newTargetsHit = new Set<string>(syncedState.targetsHit || []);
    const oldSize = this.taskState.targetsHit.size;

    this.taskState.targetsHit = newTargetsHit;
    this.taskState.score = syncedState.score || 0;
    this.taskState.completed = syncedState.completed || false;

    // Update visuals for newly hit targets
    if (newTargetsHit.size > oldSize) {
      for (const targetId of newTargetsHit) {
        const targetObject = this.targets.get(targetId);
        if (targetObject) {
          this.applyTargetHitVisuals(targetObject);
        }
      }
    }

    // Check if task was just completed
    if (this.taskState.completed && newTargetsHit.size === this.taskState.totalTargets) {
      this.emit({
        type: 'task-completed',
        taskId: this.taskState.taskId,
        score: this.taskState.score
      });
    }
  }

  /**
   * Apply visual feedback to a hit target
   */
  private applyTargetHitVisuals(targetObject: THREE.Object3D): void {
    // Make semi-transparent to show it's been hit
    targetObject.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        if (Array.isArray(mesh.material)) {
          mesh.material.forEach(mat => {
            mat.transparent = true;
            mat.opacity = 0.3;
          });
        } else {
          mesh.material.transparent = true;
          mesh.material.opacity = 0.3;
        }
      }
    });
  }

  /**
   * Sync current task state to all clients
   */
  private syncTaskState(): void {
    if (!this.currentTask || !this.taskState) {
      this.ydoc.transact(() => {
        this.ytaskMap.set('currentTaskId', null);
        this.ytaskMap.set('taskState', null);
      });
      return;
    }

    this.ydoc.transact(() => {
      this.ytaskMap.set('currentTaskId', this.currentTask!.id);
      this.ytaskMap.set('taskState', {
        targetsHit: Array.from(this.taskState!.targetsHit),
        score: this.taskState!.score,
        completed: this.taskState!.completed,
        totalTargets: this.taskState!.totalTargets,
      });
    });
  }

  /**
   * Update uikit elements (must be called in animation loop)
   */
  update(delta: number): void {
    // Update all uikit containers (signs)
    for (const sign of this.signs.values()) {
      if ('update' in sign && typeof sign.update === 'function') {
        (sign as any).update(delta);
      }
    }
  }

  /**
   * Load a task configuration from a URL
   */
  async loadConfig(url: string): Promise<TaskConfig> {
    const response = await fetch(url);

    if (!response.ok) {
      throw new Error(`Failed to load task config: ${response.statusText}`);
    }

    // Support both JSON and YAML (parsed as JSON for now)
    const contentType = response.headers.get('content-type');
    if (contentType?.includes('yaml') || url.endsWith('.yaml') || url.endsWith('.yml')) {
      // For YAML, we'd need a YAML parser. For now, assume JSON
      console.warn('YAML parsing not implemented, expecting JSON-compatible format');
    }

    this.config = await response.json();

    // Preload assets
    await this.preloadAssets();

    return this.config!;
  }

  /**
   * Preload all assets defined in the configuration
   */
  private async preloadAssets(): Promise<void> {
    if (!this.config) return;

    const assetPromises = this.config.assets.map(async (asset) => {
      try {
        const gltf = await this.gltfLoader.loadAsync(asset.uri);
        const group = new THREE.Group();
        group.add(gltf.scene);

        // Apply scale
        if (asset.scale) {
          group.scale.set(asset.scale[0], asset.scale[1], asset.scale[2]);
        }

        this.assets.set(asset.id, group);
        console.log(`Loaded asset: ${asset.id}`);
      } catch (error) {
        console.error(`Failed to load asset ${asset.id}:`, error);
      }
    });

    await Promise.all(assetPromises);
  }

  /**
   * Clear the current task from the scene (internal, doesn't sync or emit events)
   */
  private clearTaskInternal(): void {
    // Remove surfaces
    for (const surface of this.surfaces.values()) {
      this.scene.remove(surface);
    }
    this.surfaces.clear();

    // Remove targets
    for (const target of this.targets.values()) {
      this.scene.remove(target);
    }
    this.targets.clear();

    // Remove signs
    for (const sign of this.signs.values()) {
      this.scene.remove(sign);
    }
    this.signs.clear();

    this.currentTask = null;
    this.taskState = null;
  }

  /**
   * Load and set up a specific task
   */
  async loadTask(taskId: string, fromSync: boolean = false): Promise<void> {
    if (!this.config) {
      throw new Error('No configuration loaded. Call loadConfig() first.');
    }

    // Find the task
    const task = this.config.tasks.find(t => t.id === taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    // Clear previous task (don't sync here, we'll sync after loading)
    this.clearTaskInternal();

    this.currentTask = task;
    this.taskState = {
      taskId: task.id,
      targetsHit: new Set(),
      totalTargets: task.targets.length,
      score: 0,
      completed: false,
    };

    // Load surfaces (terrain, etc.)
    await this.loadSurfaces();

    // Create sign
    this.createSign(task);

    // Create targets
    this.createTargets(task);

    // Emit event
    this.emit({ type: 'task-loaded', task });

    // Sync to all clients (only if not loading from sync)
    if (!fromSync) {
      this.syncTaskState();
    }

    console.log(`Task loaded: ${task.title}`);
  }

  /**
   * Load all surfaces defined in the configuration
   */
  private async loadSurfaces(): Promise<void> {
    if (!this.config) return;

    for (const surface of this.config.surfaces) {
      try {
        const gltf = await this.gltfLoader.loadAsync(surface.file);
        const object = gltf.scene;

        this.surfaces.set(surface.id, object);
        this.scene.add(object);

        console.log(`Loaded surface: ${surface.id}`);
      } catch (error) {
        console.error(`Failed to load surface ${surface.id}:`, error);
      }
    }
  }

  /**
   * Create a sign/text display for the task
   */
  private createSign(task: Task): void {
    const sign = task.sign;

    // Create a container to hold the panel (similar to fullscreen in example)
    const container = new Container({
      alignItems: 'center',
      justifyContent: 'center',
    });

    // Create a Panel for the sign (similar to root in example)
    const panel = new Panel({
      padding: 32,
      alignItems: 'center',
      justifyContent: 'center',
      flexDirection: 'column',
    });

    // Add text to the panel
    const text = new Text({ text: sign.text, fontSize: 48 });
    panel.add(text);

    // Add panel to container
    container.add(panel);

    // Set position in 3D space
    container.position.set(sign.position[0], sign.position[1], sign.position[2]);

    // Scale appropriately for the sign width
    const scale = sign.width; // 400 is a reasonable base size for the panel
    container.scale.setScalar(scale);

    // Store reference
    this.signs.set(task.id, container);
    this.scene.add(container);
  }

  /**
   * Create all targets for the task
   */
  private createTargets(task: Task): void {
    for (const target of task.targets) {
      const targetObject = this.createTarget(target);
      if (targetObject) {
        this.targets.set(target.id, targetObject);
        this.scene.add(targetObject);
      }
    }
  }

  /**
   * Create a single target object
   */
  private createTarget(target: Target): THREE.Object3D | null {
    let targetObject: THREE.Object3D;

    // Use asset if specified
    if (target.asset) {
      const assetTemplate = this.assets.get(target.asset);
      if (assetTemplate) {
        targetObject = assetTemplate.clone();
      } else {
        console.warn(`Asset not found: ${target.asset}`);
        return null;
      }
    }
    // Use primitive if specified
    else if (target.primitive) {
      targetObject = this.createPrimitiveTarget(target.primitive, target.material);
    }
    // Use defaults
    else {
      const defaults = this.config?.defaults.target;
      const radius = target.radius ?? defaults?.radius ?? 0.08;
      targetObject = this.createDefaultTarget(radius, target.material ?? defaults?.material);
    }

    // Set position
    targetObject.position.set(target.xyz[0], target.xyz[1], target.xyz[2]);

    // Store metadata
    (targetObject as any).targetId = target.id;
    (targetObject as any).targetData = target;
    (targetObject as any).isTarget = true;

    return targetObject;
  }

  /**
   * Create a primitive target (sphere, cone, cube, etc.)
   */
  private createPrimitiveTarget(
    primitive: PrimitiveConfig,
    materialConfig?: MaterialConfig
  ): THREE.Mesh {
    let geometry: THREE.BufferGeometry;

    switch (primitive.kind) {
      case 'sphere':
        geometry = new THREE.SphereGeometry(
          primitive.radius ?? 0.08,
          32,
          32
        );
        break;
      case 'cone':
        geometry = new THREE.ConeGeometry(
          primitive.radius ?? 0.08,
          primitive.height ?? 0.16,
          primitive.radialSegments ?? 16
        );
        break;
      case 'cube':
        const size = (primitive.radius ?? 0.08) * 2;
        geometry = new THREE.BoxGeometry(size, size, size);
        break;
      case 'cylinder':
        geometry = new THREE.CylinderGeometry(
          primitive.radius ?? 0.08,
          primitive.radius ?? 0.08,
          primitive.height ?? 0.16,
          primitive.radialSegments ?? 16
        );
        break;
      default:
        geometry = new THREE.SphereGeometry(0.08, 32, 32);
    }

    const material = this.createMaterial(materialConfig);
    return new THREE.Mesh(geometry, material);
  }

  /**
   * Create a default target (sphere)
   */
  private createDefaultTarget(radius: number, materialConfig?: MaterialConfig): THREE.Mesh {
    const geometry = new THREE.SphereGeometry(radius, 32, 32);
    const material = this.createMaterial(materialConfig);
    return new THREE.Mesh(geometry, material);
  }

  /**
   * Create a material from configuration
   */
  private createMaterial(config?: MaterialConfig): THREE.Material {
    if (!config) {
      return new THREE.MeshBasicMaterial({ color: 0x00d4ff });
    }

    const color = new THREE.Color(config.color);
    const side = config.doubleSided ? THREE.DoubleSide : THREE.FrontSide;

    switch (config.mode) {
      case 'standard':
        return new THREE.MeshStandardMaterial({ color, side });
      case 'phong':
        return new THREE.MeshPhongMaterial({ color, side });
      case 'physical':
        return new THREE.MeshPhysicalMaterial({ color, side });
      case 'basic':
      default:
        return new THREE.MeshBasicMaterial({ color, side });
    }
  }

  /**
   * Check if a position hits a target
   */
  checkHit(position: THREE.Vector3): Target | null {
    if (!this.currentTask || !this.taskState) return null;

    for (const [targetId, targetObject] of this.targets) {
      // Skip already hit targets
      if (this.taskState.targetsHit.has(targetId)) continue;

      const distance = position.distanceTo(targetObject.position);
      const targetData = (targetObject as any).targetData as Target;
      const hitRadius = targetData.radius ?? this.hitRadius;

      if (distance <= hitRadius) {
        this.handleTargetHit(targetId, targetData);
        return targetData;
      }
    }

    return null;
  }

  /**
   * Handle a target being hit
   */
  private handleTargetHit(targetId: string, target: Target): void {
    if (!this.taskState) return;

    // Mark as hit
    this.taskState.targetsHit.add(targetId);
    this.taskState.score += target.points;

    // Visual feedback - change color or hide
    const targetObject = this.targets.get(targetId);
    if (targetObject) {
      // Make semi-transparent to show it's been hit
      targetObject.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          const mesh = child as THREE.Mesh;
          if (Array.isArray(mesh.material)) {
            mesh.material.forEach(mat => {
              mat.transparent = true;
              mat.opacity = 0.3;
            });
          } else {
            mesh.material.transparent = true;
            mesh.material.opacity = 0.3;
          }
        }
      });
    }

    // Emit event
    this.emit({
      type: 'target-hit',
      targetId,
      target,
      points: target.points
    });

    // Check if task is completed
    if (this.taskState.targetsHit.size === this.taskState.totalTargets) {
      this.taskState.completed = true;
      this.emit({
        type: 'task-completed',
        taskId: this.taskState.taskId,
        score: this.taskState.score
      });
    }

    // Sync to all clients
    this.syncTaskState();

    console.log(`Target hit: ${target.label} (+${target.points} points)`);
  }

  /**
   * Clear the current task from the scene
   */
  clearTask(): void {
    this.clearTaskInternal();

    // Sync cleared state to all clients
    this.syncTaskState();

    this.emit({ type: 'task-cleared' });
  }

  /**
   * Get current task state
   */
  getTaskState(): TaskState | null {
    return this.taskState;
  }

  /**
   * Get current task
   */
  getCurrentTask(): Task | null {
    return this.currentTask;
  }

  /**
   * Get all available tasks
   */
  getAvailableTasks(): Task[] {
    return this.config?.tasks ?? [];
  }

  /**
   * Add an event listener
   */
  on(eventType: TaskEvent['type'], callback: (event: TaskEvent) => void): void {
    if (!this.eventListeners.has(eventType)) {
      this.eventListeners.set(eventType, []);
    }
    this.eventListeners.get(eventType)!.push(callback);
  }

  /**
   * Remove an event listener
   */
  off(eventType: TaskEvent['type'], callback: (event: TaskEvent) => void): void {
    const listeners = this.eventListeners.get(eventType);
    if (listeners) {
      const index = listeners.indexOf(callback);
      if (index !== -1) {
        listeners.splice(index, 1);
      }
    }
  }

  /**
   * Emit an event
   */
  private emit(event: TaskEvent): void {
    const listeners = this.eventListeners.get(event.type);
    if (listeners) {
      listeners.forEach(callback => callback(event));
    }
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    // Remove Yjs observer
    if (this.yjsObserver) {
      this.ytaskMap.unobserve(this.yjsObserver);
      this.yjsObserver = null;
    }

    this.clearTask();
    this.assets.clear();
    this.eventListeners.clear();
  }
}
