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
 * Shared task state (synced via Yjs)
 */
interface SharedTaskState {
  taskId: string;
  answerRevealed: boolean;
}

/**
 * Local task state (client-side only, not synced)
 */
interface LocalTaskState {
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
  | { type: 'task-cleared' }
  | { type: 'answers-revealed'; taskId: string };

/**
 * Combined task state for API compatibility
 */
export interface TaskState extends LocalTaskState {
  taskId: string;
  answerRevealed: boolean;
}

/**
 * TaskManager manages loading and tracking task configurations
 */
export class TaskManager {
  private scene: THREE.Scene;
  private syncedScene: SyncedScene;
  private ydoc: Y.Doc;
  private ytaskMap: Y.Map<any>;
  private gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

  private config: TaskConfig | null = null;
  private currentTaskObject: THREE.Group | null = null;
  private currentTask: Task | null = null;
  private localTaskState: LocalTaskState | null = null;

  // Scene objects (stored as children of the task root object)
  private surfaces = new Map<string, THREE.Object3D>();
  private assets = new Map<string, THREE.Group>();
  private targets = new Map<string, THREE.Object3D>();
  private signs = new Map<string, THREE.Object3D>();

  // User sphere placement (local only, not synced) - only track current user's sphere
  private currentUserSphere: UserSphere | null = null;

  // Event listeners
  private eventListeners = new Map<string, Array<(event: TaskEvent) => void>>();

  // Raycaster for surface detection
  private raycaster = new THREE.Raycaster();
  private hitRadius = 1.0; // Default hit detection radius for targets

  // Yjs observer
  private yjsObserver: ((event: Y.YMapEvent<any>) => void) | null = null;

  constructor(scene: THREE.Scene, syncedScene: SyncedScene) {
    this.scene = scene;
    this.syncedScene = syncedScene;

    // Access ydoc from syncedScene
    this.ydoc = (syncedScene as any).ydoc;
    this.ytaskMap = this.ydoc.getMap('taskState');

    this.setupYjsListener();
    this.setupAnswerSpheresListener();
  }

  /**
   * Get user color (consistent hash-based color generation)
   */
  private getUserColor(userId: string): number {
    // Simple hash function to generate consistent colors
    let hash = 0;
    for (let i = 0; i < userId.length; i++) {
      hash = userId.charCodeAt(i) + ((hash << 5) - hash);
    }

    // Generate a vibrant color (avoiding too dark or too light)
    const hue = Math.abs(hash % 360);
    const saturation = 70 + (Math.abs(hash >> 8) % 30); // 70-100%
    const lightness = 50 + (Math.abs(hash >> 16) % 20); // 50-70%

    return this.hslToHex(hue, saturation, lightness);
  }

  /**
   * Convert HSL to hex color
   */
  private hslToHex(h: number, s: number, l: number): number {
    s /= 100;
    l /= 100;

    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = l - c / 2;
    let r = 0, g = 0, b = 0;

    if (0 <= h && h < 60) {
      r = c; g = x; b = 0;
    } else if (60 <= h && h < 120) {
      r = x; g = c; b = 0;
    } else if (120 <= h && h < 180) {
      r = 0; g = c; b = x;
    } else if (180 <= h && h < 240) {
      r = 0; g = x; b = c;
    } else if (240 <= h && h < 300) {
      r = x; g = 0; b = c;
    } else if (300 <= h && h < 360) {
      r = c; g = 0; b = x;
    }

    const rHex = Math.round((r + m) * 255);
    const gHex = Math.round((g + m) * 255);
    const bHex = Math.round((b + m) * 255);

    return (rHex << 16) | (gHex << 8) | bHex;
  }

  /**
   * Set up Yjs listener for shared task state changes
   */
  private setupYjsListener(): void {
    this.yjsObserver = (event: Y.YMapEvent<any>) => {
      const sharedState = this.ytaskMap.get('current');

      if (sharedState) {
        this.handleSharedStateUpdate(sharedState);
      } else if (this.currentTask) {
        // Task was cleared
        console.log('Task cleared by remote client');
        this.clearTaskInternal();
        this.emit({ type: 'task-cleared' });
      }
    };

    this.ytaskMap.observe(this.yjsObserver);

    // Initialize from existing data
    const existingState = this.ytaskMap.get('current');
    if (existingState) {
      this.handleSharedStateUpdate(existingState);
    }
  }

  /**
   * Set up listener for answer spheres
   */
  private setupAnswerSpheresListener(): void {
    const answerSpheresMap = this.ydoc.getMap('answerSpheres');

    answerSpheresMap.observe(() => {
      // Render all answer spheres for the current task
      if (!this.currentTask || !this.currentTaskObject) return;

      // Clear existing answer sphere visuals
      const spheresToRemove: THREE.Object3D[] = [];
      this.currentTaskObject.children.forEach(child => {
        if ((child as any).isAnswerSphere) {
          spheresToRemove.push(child);
        }
      });
      spheresToRemove.forEach(sphere => {
        this.currentTaskObject!.remove(sphere);
      });

      // Add all answer spheres from the map
      answerSpheresMap.forEach((sphereData: any, sphereId: string) => {
        if (sphereData.taskId === this.currentTask!.id) {
          const geometry = new THREE.SphereGeometry(0.1, 32, 32);
          const material = new THREE.MeshStandardMaterial({
            color: sphereData.color,
            metalness: 0.3,
            roughness: 0.7,
            emissive: sphereData.color,
            emissiveIntensity: 0.5,
          });
          const sphere = new THREE.Mesh(geometry, material);

          // Convert world position to local position within task object
          const worldPos = new THREE.Vector3(
            sphereData.position.x,
            sphereData.position.y,
            sphereData.position.z
          );
          const localPos = this.currentTaskObject!.worldToLocal(worldPos);
          sphere.position.copy(localPos);

          (sphere as any).isAnswerSphere = true;
          (sphere as any).sphereId = sphereId;
          (sphere as any).userId = sphereData.userId;

          this.currentTaskObject!.add(sphere);
        }
      });
    });
  }

  /**
   * Handle updates to shared task state from Yjs
   */
  private async handleSharedStateUpdate(sharedState: SharedTaskState): Promise<void> {
    // If this is a new task, load it
    if (!this.currentTask || this.currentTask.id !== sharedState.taskId) {
      console.log('Loading task from shared state:', sharedState.taskId);
      await this.loadTaskInternal(sharedState.taskId);
    }

    // Check if answer revealed state changed
    if (sharedState.answerRevealed) {
      // Add current user's sphere to answer spheres map
      if (this.currentUserSphere) {
        const sphereId = `answer_sphere_${this.currentUserSphere.userId}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        const color = this.currentUserSphere.isCorrect ? 0x00ff00 : 0xff0000;

        // Store sphere data in the answer spheres map
        this.ydoc.transact(() => {
          const answerSpheresMap = this.ydoc.getMap('answerSpheres');
          answerSpheresMap.set(sphereId, {
            userId: this.currentUserSphere!.userId,
            position: {
              x: this.currentUserSphere!.position.x,
              y: this.currentUserSphere!.position.y,
              z: this.currentUserSphere!.position.z
            },
            isCorrect: this.currentUserSphere!.isCorrect,
            color: color,
            taskId: this.currentTask!.id
          });
        });

        // Remove local sphere
        this.scene.remove(this.currentUserSphere.sphere);
        this.currentUserSphere = null;
      }

      // Show visual feedback on all hit targets
      if (this.localTaskState) {
        for (const targetId of this.localTaskState.targetsHit) {
          const targetObject = this.targets.get(targetId);
          if (targetObject) {
            this.applyTargetHitVisuals(targetObject);
          }
        }
      }

      // Emit event
      this.emit({
        type: 'answers-revealed',
        taskId: sharedState.taskId,
      });
    }
  }

  /**
   * Get the current shared state from Yjs
   */
  private getSharedState(): SharedTaskState | null {
    return this.ytaskMap.get('current') || null;
  }

  /**
   * Update shared state in Yjs
   */
  private updateSharedState(updates: Partial<SharedTaskState>): void {
    this.ydoc.transact(() => {
      const current = this.getSharedState();
      if (current) {
        this.ytaskMap.set('current', { ...current, ...updates });
      }
    });
  }

  /**
   * Load a task internally (called from Yjs sync or local load)
   */
  private async loadTaskInternal(taskId: string): Promise<void> {
    if (!this.config) {
      throw new Error('No configuration loaded. Call loadConfig() first.');
    }

    // Find the task
    const task = this.config.tasks.find(t => t.id === taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    // Clear previous task
    this.clearTaskInternal();

    this.currentTask = task;
    this.localTaskState = {
      targetsHit: new Set(),
      totalTargets: task.targets.length,
      score: 0,
      completed: false,
    };

    // Create a new task root object as a synced object
    // Check if it already exists in the synced scene first
    const existingTaskObject = this.syncedScene.getObjects().find(obj =>
      this.syncedScene.isTaskObject(obj) &&
      this.syncedScene.getTaskData(obj)?.taskId === taskId
    );

    if (existingTaskObject) {
      // Use existing synced task object
      this.currentTaskObject = existingTaskObject as THREE.Group;
      console.log('Using existing synced task object');
    } else {
      // Create new synced task object
      const taskObject = await this.syncedScene.createObject({
        type: 'task',
        position: new THREE.Vector3(0, 0, 0),
        taskData: {
          taskId: task.id,
          taskConfigUrl: '', // Could be set if needed
          targetsHit: [],
          score: 0,
          completed: false,
          totalTargets: task.targets.length,
          answerRevealed: false,
        }
      });
      this.currentTaskObject = taskObject as THREE.Group;
      console.log('Created new synced task object');
    }

    // Load surfaces (terrain, etc.)
    await this.loadSurfaces();

    // Create sign
    this.createSign(task);

    // Create targets
    this.createTargets(task);

    // Emit event
    this.emit({ type: 'task-loaded', task });

    console.log(`Task loaded: ${task.title}`);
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

      // Remove task object from synced scene (this will also remove from scene)
      if (this.syncedScene.isTaskObject(this.currentTaskObject)) {
        this.syncedScene.removeObject(this.currentTaskObject);
      }
    }

    // Remove user sphere (local only, not synced)
    if (this.currentUserSphere) {
      if (this.currentTaskObject) {
        this.currentTaskObject.remove(this.currentUserSphere.sphere);
      }
      this.currentUserSphere = null;
    }

    // Clear answer spheres for this task from Yjs
    if (this.currentTask) {
      this.ydoc.transact(() => {
        const answerSpheresMap = this.ydoc.getMap('answerSpheres');
        const spheresToDelete: string[] = [];
        answerSpheresMap.forEach((sphereData: any, sphereId: string) => {
          if (sphereData.taskId === this.currentTask!.id) {
            spheresToDelete.push(sphereId);
          }
        });
        spheresToDelete.forEach(sphereId => {
          answerSpheresMap.delete(sphereId);
        });
      });
    }

    this.currentTaskObject = null;
    this.currentTask = null;
    this.localTaskState = null;
  }

  /**
   * Load and set up a specific task
   */
  async loadTask(taskId: string): Promise<void> {
    if (!this.config) {
      throw new Error('No configuration loaded. Call loadConfig() first.');
    }

    // Find the task
    const task = this.config.tasks.find(t => t.id === taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    // Load the task internally
    await this.loadTaskInternal(taskId);

    // Update shared state in Yjs (this will sync to all clients)
    this.ydoc.transact(() => {
      this.ytaskMap.set('current', {
        taskId: task.id,
        answerRevealed: false,
      });
    });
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

        // object.traverse((child) => {
        //   if ((child as THREE.Mesh).isMesh) {
        //     const mesh = child as THREE.Mesh;
        //     if (Array.isArray(mesh.material)) {
        //       mesh.material.forEach(mat => {
        //         if ('wireframe' in mat) {
        //           (mat as any).wireframe = true;
        //         }
        //       });
        //     } else if ('wireframe' in mesh.material) {
        //       (mesh.material as any).wireframe = true;
        //     }
        //   }
        // });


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

    // Create a container to hold the panel
    const container = new Container({
      alignItems: 'center',
      justifyContent: 'center',
    });

    // Create a Panel for the sign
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

    // Calculate position above the center of all surfaces (in local space)
    let centerPosition = new THREE.Vector3();
    let maxY = -Infinity;

    if (this.surfaces.size > 0) {
      const box = new THREE.Box3();

      // Compute bounding box for all surfaces in local space
      // Since surfaces are already children of currentTaskObject, their positions are in local space
      for (const surface of this.surfaces.values()) {
        const surfaceBox = new THREE.Box3().setFromObject(surface);
        box.expandByPoint(surfaceBox.min);
        box.expandByPoint(surfaceBox.max);
      }

      // Get center of the bounding box (now in local space)
      box.getCenter(centerPosition);

      // Get the top of the bounding box (now in local space)
      maxY = box.max.y;

      // Position sign above the center, at the top of the surfaces
      const heightOffset = 2.0; // Offset above the model
      container.position.set(centerPosition.x, maxY + heightOffset, centerPosition.z);
    } else {
      // Fallback to original positioning if no surfaces loaded yet (these are already local coords)
      container.position.set(sign.position[0] + 0.5, sign.position[1], sign.position[2]);
    }

    // Scale appropriately for the sign width
    const scale = sign.width;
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

    // Targets start hidden - visibility is controlled by InteractionManager
    targetObject.visible = false;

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
   * Each user tracks only their own sphere locally
   */
  placeSphere(userId: string, position: THREE.Vector3): void {
    if (!this.currentTask || !this.localTaskState) return;

    // Prevent sphere placement if answers are already revealed
    if (this.isAnswerRevealed()) {
      console.log('Cannot place sphere: answers have been revealed');
      return;
    }

    // Remove existing sphere for this user
    if (this.currentUserSphere) {
      this.currentTaskObject!.remove(this.currentUserSphere.sphere);
      this.currentUserSphere = null;
    }

    // Find closest target and calculate distance
    let closestTarget: Target | null = null;
    let closestDistance = Infinity;

    for (const [targetId, targetObject] of this.targets) {
      // Get world position of target (in case task object has been moved)
      const worldPosition = new THREE.Vector3();
      targetObject.getWorldPosition(worldPosition);
      const distance = position.distanceTo(worldPosition);
      if (distance < closestDistance) {
        closestDistance = distance;
        closestTarget = (targetObject as any).targetData as Target;
      }
    }

    // Determine if placement is correct (within hit radius)
    const hitRadius = closestTarget?.radius ?? this.hitRadius;
    const isCorrect = closestDistance <= hitRadius;

    // Get user's color
    const userColor = this.getUserColor(userId);

    // Get shared state to check if answers are revealed
    const sharedState = this.getSharedState();
    const answerRevealed = sharedState?.answerRevealed ?? false;

    // Create the sphere with user's color if answer not revealed, otherwise show correct/incorrect
    const sphereColor = answerRevealed
      ? (isCorrect ? 0x00ff00 : 0xff0000)
      : userColor;

    const emissiveColor = answerRevealed
      ? (isCorrect ? 0x00ff00 : 0xff0000)
      : userColor;

    const geometry = new THREE.SphereGeometry(0.1, 32, 32);
    const material = new THREE.MeshStandardMaterial({
      color: sphereColor,
      metalness: 0.3,
      roughness: 0.7,
      emissive: emissiveColor,
      emissiveIntensity: answerRevealed ? 0.5 : 0.2,
    });
    const sphere = new THREE.Mesh(geometry, material);

    // Convert world position to local position within task object
    const localPosition = this.currentTaskObject!.worldToLocal(position.clone());
    sphere.position.copy(localPosition);

    // Store user sphere data
    const userSphere: UserSphere = {
      userId,
      sphere,
      position: position.clone(), // Store world position for reference
      isCorrect,
    };

    this.currentUserSphere = userSphere;
    this.currentTaskObject!.add(sphere);

    // If correct, mark target as hit locally (don't sync)
    if (isCorrect && closestTarget) {
      const targetId = this.findTargetIdByData(closestTarget);
      if (targetId && !this.localTaskState.targetsHit.has(targetId)) {
        this.localTaskState.targetsHit.add(targetId);
        this.localTaskState.score += closestTarget.points;

        // Apply visual feedback to target only if answer is revealed
        if (answerRevealed) {
          const targetObject = this.targets.get(targetId);
          if (targetObject) {
            this.applyTargetHitVisuals(targetObject);
          }
        }

        // Check if task is completed
        if (this.localTaskState.targetsHit.size === this.localTaskState.totalTargets) {
          this.localTaskState.completed = true;
          this.emit({
            type: 'task-completed',
            taskId: this.currentTask.id,
            score: this.localTaskState.score
          });
        }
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
   * Reveal the answers by changing all sphere colors to show correct/incorrect
   * Only the task admin should call this
   */
  revealAnswers(): void {
    if (!this.currentTask) return;

    // Update shared state in Yjs (this will sync to all clients)
    this.updateSharedState({ answerRevealed: true });

    // Add current user's sphere to answer spheres map
    if (this.currentUserSphere) {
      const sphereId = `answer_sphere_${this.currentUserSphere.userId}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      const color = this.currentUserSphere.isCorrect ? 0x00ff00 : 0xff0000;

      // Store sphere data in the answer spheres map
      this.ydoc.transact(() => {
        const answerSpheresMap = this.ydoc.getMap('answerSpheres');
        answerSpheresMap.set(sphereId, {
          userId: this.currentUserSphere!.userId,
          position: {
            x: this.currentUserSphere!.position.x,
            y: this.currentUserSphere!.position.y,
            z: this.currentUserSphere!.position.z
          },
          isCorrect: this.currentUserSphere!.isCorrect,
          color: color,
          taskId: this.currentTask!.id
        });
      });

      // Remove local sphere
      if (this.currentTaskObject) {
        this.currentTaskObject.remove(this.currentUserSphere.sphere);
      }
      this.currentUserSphere = null;
    }

    // Show visual feedback on all hit targets
    if (this.localTaskState) {
      for (const targetId of this.localTaskState.targetsHit) {
        const targetObject = this.targets.get(targetId);
        if (targetObject) {
          this.applyTargetHitVisuals(targetObject);
        }
      }
    }

    // Emit event
    this.emit({
      type: 'answers-revealed',
      taskId: this.currentTask.id,
    });

    console.log('Answers revealed for task:', this.currentTask.id);
  }

  /**
   * Check if answers are currently revealed
   */
  isAnswerRevealed(): boolean {
    const sharedState = this.getSharedState();
    return sharedState?.answerRevealed ?? false;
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
   * Get the current task
   */
  getCurrentTask(): Task | null {
    return this.currentTask;
  }

  /**
   * Get the current task root object
   */
  getCurrentTaskObject(): THREE.Group | null {
    return this.currentTaskObject;
  }

  /**
   * Get the current task state (combines local and shared state)
   */
  getTaskState(): TaskState | null {
    if (!this.localTaskState || !this.currentTask) return null;

    const sharedState = this.getSharedState();

    return {
      taskId: this.currentTask.id,
      targetsHit: this.localTaskState.targetsHit,
      totalTargets: this.localTaskState.totalTargets,
      score: this.localTaskState.score,
      completed: this.localTaskState.completed,
      answerRevealed: sharedState?.answerRevealed ?? false,
    };
  }

  /**
   * Clear the current task from the scene
   */
  clearTask(): void {
    this.clearTaskInternal();

    // Clear shared state in Yjs (this will sync to all clients)
    this.ydoc.transact(() => {
      this.ytaskMap.delete('current');
    });

    this.emit({ type: 'task-cleared' });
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
