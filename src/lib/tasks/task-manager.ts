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
 * User sphere placement tracking
 */
interface UserSphere {
  userId: string;
  sphere: THREE.Mesh;
  position: THREE.Vector3;
  isCorrect: boolean;
}

/**
 * Event types for task manager
 */
export type TaskEvent =
  | { type: 'task-loaded'; task: Task }
  | { type: 'sphere-placed'; userId: string; position: THREE.Vector3; isCorrect: boolean; closestTarget?: Target; distance?: number }
  | { type: 'task-completed'; taskId: string; score: number }
  | { type: 'task-cleared' };

/**
 * TaskManager manages loading and tracking task configurations
 */
export class TaskManager {
  private scene: THREE.Scene;
  private syncedScene: SyncedScene;
  private gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

  private config: TaskConfig | null = null;
  private currentTaskObject: THREE.Group | null = null;
  private currentTask: Task | null = null;
  private taskState: TaskState | null = null;

  // Scene objects (stored as children of the task root object)
  private surfaces = new Map<string, THREE.Object3D>();
  private assets = new Map<string, THREE.Group>();
  private targets = new Map<string, THREE.Object3D>();
  private signs = new Map<string, THREE.Object3D>();

  // User sphere placements
  private userSpheres = new Map<string, UserSphere>();

  // Event listeners
  private eventListeners = new Map<string, Array<(event: TaskEvent) => void>>();

  // Raycaster for surface detection
  private raycaster = new THREE.Raycaster();
  private hitRadius = 1.0; // Default hit detection radius for targets

  constructor(scene: THREE.Scene, syncedScene: SyncedScene) {
    this.scene = scene;
    this.syncedScene = syncedScene;

    this.setupSyncedSceneListener();
  }

  /**
   * Set up listener for synced scene changes to detect task objects
   */
  private setupSyncedSceneListener(): void {
    // Poll for task objects periodically
    const checkInterval = setInterval(() => {
      const objects = this.syncedScene.getObjects();

      for (const obj of objects) {
        if (this.syncedScene.isTaskObject(obj)) {
          const taskData = this.syncedScene.getTaskData(obj);
          const taskGroup = obj as THREE.Group;

          // Check if this is a new task or updated task
          if (!this.currentTaskObject || (this.currentTaskObject as any).syncId !== (taskGroup as any).syncId) {
            // New task detected
            if ((taskGroup as any).needsTaskLoad && taskData) {
              this.loadTaskFromSyncedObject(taskGroup, taskData);
            }
          } else if (taskData && this.taskState) {
            // Existing task - check for state updates
            const newTargetsHit = new Set(taskData.targetsHit);
            if (newTargetsHit.size !== this.taskState.targetsHit.size ||
              taskData.score !== this.taskState.score) {
              this.updateTaskStateFromSync(taskData);
            }
          }
        }
      }

      // Check if task was removed
      if (this.currentTaskObject) {
        const stillExists = objects.some(obj =>
          (obj as any).syncId === (this.currentTaskObject as any).syncId
        );
        if (!stillExists) {
          console.log('Task removed by remote client');
          this.clearTaskInternal();
          this.emit({ type: 'task-cleared' });
        }
      }
    }, 500); // Check every 500ms

    // Clean up on destroy
    (this as any)._syncCheckInterval = checkInterval;
  }

  /**
   * Load a task from a synced task object
   */
  private async loadTaskFromSyncedObject(taskGroup: THREE.Group, taskData: any): Promise<void> {
    try {
      await this.loadTask(taskData.taskId, true, taskGroup);

      // Apply synced state
      if (this.taskState) {
        this.taskState.targetsHit = new Set(taskData.targetsHit || []);
        this.taskState.score = taskData.score || 0;
        this.taskState.completed = taskData.completed || false;

        // Update visual state of targets
        for (const targetId of this.taskState.targetsHit) {
          const targetObject = this.targets.get(targetId);
          if (targetObject) {
            this.applyTargetHitVisuals(targetObject);
          }
        }
      }
    } catch (error) {
      console.error(`Failed to load synced task ${taskData.taskId}:`, error);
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
   * Sync current task state to all clients via synced scene
   */
  private syncTaskState(): void {
    if (!this.currentTaskObject || !this.currentTask || !this.taskState) {
      return;
    }

    // Update the task data on the synced object
    const taskData = {
      taskId: this.currentTask.id,
      targetsHit: Array.from(this.taskState.targetsHit),
      score: this.taskState.score,
      completed: this.taskState.completed,
      totalTargets: this.taskState.totalTargets,
    };

    this.syncedScene.updateTaskData(this.currentTaskObject, taskData);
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
    // Remove all children from task object
    if (this.currentTaskObject) {
      // Remove surfaces
      for (const surface of this.surfaces.values()) {
        this.currentTaskObject.remove(surface);
      }
      this.surfaces.clear();

      // Remove targets
      for (const target of this.targets.values()) {
        this.currentTaskObject.remove(target);
      }
      this.targets.clear();

      // Remove signs
      for (const sign of this.signs.values()) {
        this.currentTaskObject.remove(sign);
      }
      this.signs.clear();

      // Remove user spheres (these are in the main scene, not task object)
      for (const userSphere of this.userSpheres.values()) {
        this.scene.remove(userSphere.sphere);
      }
      this.userSpheres.clear();
    }

    this.currentTaskObject = null;
    this.currentTask = null;
    this.taskState = null;
  }

  /**
   * Load and set up a specific task
   */
  async loadTask(taskId: string, fromSync: boolean = false, existingTaskObject?: THREE.Group): Promise<void> {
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

    // Create or use existing synced task object
    if (existingTaskObject) {
      this.currentTaskObject = existingTaskObject;
      (existingTaskObject as any).needsTaskLoad = false;
    } else {
      // Create a new synced task object
      const taskObject = await this.syncedScene.createObject({
        type: 'task',
        position: new THREE.Vector3(0, 0, 0),
        taskData: {
          taskId: task.id,
          targetsHit: [],
          score: 0,
          completed: false,
          totalTargets: task.targets.length,
        },
      });

      this.currentTaskObject = taskObject as THREE.Group;
    }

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
    if (!this.config || !this.currentTaskObject) return;

    for (const surface of this.config.surfaces) {
      try {
        const gltf = await this.gltfLoader.loadAsync(surface.file);
        const object = gltf.scene;

        this.surfaces.set(surface.id, object);
        this.currentTaskObject.add(object);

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
    if (!this.currentTaskObject) return;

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

    // Calculate position above the center of all surfaces
    let centerPosition = new THREE.Vector3();
    let maxY = -Infinity;

    if (this.surfaces.size > 0) {
      const box = new THREE.Box3();

      // Compute bounding box for all surfaces
      for (const surface of this.surfaces.values()) {
        const surfaceBox = new THREE.Box3().setFromObject(surface);
        box.union(surfaceBox);
      }

      // Get center of the bounding box
      box.getCenter(centerPosition);

      // Get the top of the bounding box
      maxY = box.max.y;

      // Position sign above the center, at the top of the GLTF object
      const heightOffset = 2.0; // Offset above the model
      container.position.set(centerPosition.x, maxY + heightOffset, centerPosition.z);
    } else {
      // Fallback to original positioning if no surfaces loaded yet
      container.position.set(sign.position[0] + 0.5, sign.position[1], sign.position[2]);
    }

    // Scale appropriately for the sign width
    const scale = sign.width; // 400 is a reasonable base size for the panel
    container.scale.setScalar(scale);

    // Store reference
    this.signs.set(task.id, container);
    this.currentTaskObject.add(container);
  }

  /**
   * Create all targets for the task
   */
  private createTargets(task: Task): void {
    if (!this.currentTaskObject) return;

    for (const target of task.targets) {
      const targetObject = this.createTarget(target);
      if (targetObject) {
        this.targets.set(target.id, targetObject);
        this.currentTaskObject.add(targetObject);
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
   * Place a sphere at a position (typically from a click/raycast on the surface)
   * Each user can only place one sphere at a time
   */
  placeSphere(userId: string, position: THREE.Vector3, camera?: THREE.Camera): void {
    if (!this.currentTask || !this.taskState) return;

    // Remove existing sphere for this user
    const existingSphere = this.userSpheres.get(userId);
    if (existingSphere) {
      this.scene.remove(existingSphere.sphere);
      this.userSpheres.delete(userId);
    }

    // Find closest target and calculate distance
    let closestTarget: Target | null = null;
    let closestDistance = Infinity;

    for (const [targetId, targetObject] of this.targets) {
      const distance = position.distanceTo(targetObject.position);
      if (distance < closestDistance) {
        closestDistance = distance;
        closestTarget = (targetObject as any).targetData as Target;
      }
    }

    // Determine if placement is correct (within hit radius)
    const hitRadius = closestTarget?.radius ?? this.hitRadius;
    const isCorrect = closestDistance <= hitRadius;

    // Create the sphere
    const geometry = new THREE.SphereGeometry(0.1, 32, 32);
    const material = new THREE.MeshStandardMaterial({
      color: isCorrect ? 0x00ff00 : 0xff0000, // Green if correct, red if not
      metalness: 0.3,
      roughness: 0.7,
      emissive: isCorrect ? 0x00ff00 : 0xff0000,
      emissiveIntensity: 0.5,
    });
    const sphere = new THREE.Mesh(geometry, material);
    sphere.position.copy(position);

    // Store user sphere data
    const userSphere: UserSphere = {
      userId,
      sphere,
      position: position.clone(),
      isCorrect,
    };

    this.userSpheres.set(userId, userSphere);
    this.scene.add(sphere);

    // If correct, mark target as hit
    if (isCorrect && closestTarget) {
      const targetId = this.findTargetIdByData(closestTarget);
      if (targetId && !this.taskState.targetsHit.has(targetId)) {
        this.taskState.targetsHit.add(targetId);
        this.taskState.score += closestTarget.points;

        // Apply visual feedback to target
        const targetObject = this.targets.get(targetId);
        if (targetObject) {
          this.applyTargetHitVisuals(targetObject);
        }

        // Check if task is completed
        if (this.taskState.targetsHit.size === this.taskState.totalTargets) {
          this.taskState.completed = true;
          this.emit({
            type: 'task-completed',
            taskId: this.taskState.taskId,
            score: this.taskState.score
          });
        }

        // Sync task state
        this.syncTaskState();
      }
    }

    // Emit sphere placement event
    this.emit({
      type: 'sphere-placed',
      userId,
      position: position.clone(),
      isCorrect,
      closestTarget: closestTarget || undefined,
      distance: closestDistance,
    });

    console.log(
      `Sphere placed by ${userId}: ${isCorrect ? 'CORRECT' : 'INCORRECT'} ` +
      `(distance: ${closestDistance.toFixed(2)}m from target)`
    );
  }

  /**
   * Raycast from camera/controller to find a surface intersection
   * Returns the intersection point, or null if no intersection
   */
  raycastToSurface(origin: THREE.Vector3, direction: THREE.Vector3): THREE.Vector3 | null {
    this.raycaster.set(origin, direction);

    // Get all surface objects
    const surfaceObjects: THREE.Object3D[] = [];
    for (const surface of this.surfaces.values()) {
      surfaceObjects.push(surface);
    }

    // Raycast against surfaces
    const intersects = this.raycaster.intersectObjects(surfaceObjects, true);

    if (intersects.length > 0) {
      return intersects[0].point.clone();
    }

    return null;
  }

  /**
   * Helper to find target ID by target data
   */
  private findTargetIdByData(targetData: Target): string | null {
    for (const [targetId, targetObject] of this.targets) {
      if ((targetObject as any).targetData === targetData) {
        return targetId;
      }
    }
    return null;
  }

  /**
   * Check if a position hits a target (legacy method, kept for compatibility)
   * @deprecated Use placeSphere() instead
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
   * Handle a target being hit (legacy method)
   * @deprecated Handled internally by placeSphere()
   */
  private handleTargetHit(targetId: string, target: Target): void {
    if (!this.taskState) return;

    // Mark as hit
    this.taskState.targetsHit.add(targetId);
    this.taskState.score += target.points;

    // Visual feedback - change color or hide
    const targetObject = this.targets.get(targetId);
    if (targetObject) {
      this.applyTargetHitVisuals(targetObject);
    }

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

    // Remove the synced task object from the scene
    if (this.currentTaskObject) {
      this.syncedScene.removeObject(this.currentTaskObject);
    }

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
    // Clear the interval timer
    if ((this as any)._syncCheckInterval) {
      clearInterval((this as any)._syncCheckInterval);
      (this as any)._syncCheckInterval = null;
    }

    this.clearTask();
    this.assets.clear();
    this.eventListeners.clear();
  }
}
