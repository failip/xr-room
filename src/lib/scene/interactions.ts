import * as THREE from "three";
import type { SyncedScene } from "./synced-scene";
import type { TaskManager } from "../tasks/task-manager";

/**
 * XR manipulation modes
 */
enum XRManipulationMode {
  ROTATE = "rotate",
  DEPTH = "depth", // push/pull
}

/**
 * Centralized interaction manager for handling all object interactions
 * and task-related state (like admin mode)
 */
export class InteractionManager {
  private taskManager?: TaskManager;
  private userId?: string;
  private taskAdminMode: boolean = false;
  private syncedScene?: SyncedScene;
  private targetVisibilityMap = new Map<THREE.Object3D, boolean>();

  constructor() { }

  /**
   * Set the task manager reference
   */
  setTaskManager(taskManager: TaskManager): void {
    this.taskManager = taskManager;
  }

  /**
   * Set the user ID
   */
  setUserId(userId: string): void {
    this.userId = userId;
  }

  /**
   * Set the synced scene reference
   */
  setSyncedScene(syncedScene: SyncedScene): void {
    this.syncedScene = syncedScene;
  }

  /**
   * Get the current task admin mode state
   * Admin mode ON: Task objects are locked (not draggable), sphere placement enabled, targets visible
   * Admin mode OFF: Task objects are draggable, sphere placement disabled, targets hidden
   */
  isTaskAdminMode(): boolean {
    return this.taskAdminMode;
  }

  /**
   * Toggle task admin mode
   */
  toggleTaskAdminMode(): void {
    this.setTaskAdminMode(!this.taskAdminMode);
  }

  /**
   * Set task admin mode
   */
  setTaskAdminMode(enabled: boolean): void {
    this.taskAdminMode = enabled;

    // Update target visibility
    if (this.taskManager) {
      const taskObject = this.taskManager.getCurrentTaskObject();
      if (taskObject) {
        // Update visibility of all targets
        this.updateTargetVisibility(taskObject, enabled);
      }
    }

    console.log(`Task admin mode ${enabled ? 'ON' : 'OFF'}: ${enabled ? 'Sphere placement enabled, task locked' : 'Task movable, sphere placement disabled'}`);
  }

  /**
   * Update visibility of all target objects
   */
  private updateTargetVisibility(taskObject: THREE.Object3D, visible: boolean): void {
    taskObject.traverse((child) => {
      if ((child as any).isTarget === true) {
        child.visible = visible;
      }
    });
  }

  /**
   * Check if an object is a task object
   */
  isTaskObject(object: THREE.Object3D): boolean {
    return (object as any).isTask === true;
  }

  /**
   * Check if an object should be draggable
   * Task objects are only draggable when admin mode is OFF
   * Other objects are always draggable
   */
  isObjectDraggable(object: THREE.Object3D): boolean {
    if (this.isTaskObject(object)) {
      return !this.taskAdminMode;
    }
    return true;
  }

  /**
   * Handle interaction start for an object
   * Returns true if the interaction should proceed, false if it should be blocked
   */
  handleInteractionStart(object: THREE.Object3D, event: any): boolean {
    console.log("Interaction started on object:", object);

    // Find if this object or any of its parents is a task object
    let taskObject: THREE.Object3D | null = null;
    let current: THREE.Object3D | null = object;

    while (current) {
      if (this.isTaskObject(current)) {
        taskObject = current;
        break;
      }
      current = current.parent;
    }

    // If this object is part of a task (either the task object itself or a child)
    if (taskObject) {
      // If admin mode is ON, try to place a sphere instead of dragging
      if (this.taskAdminMode && this.taskManager && this.userId) {
        const currentTask = this.taskManager.getCurrentTask();
        if (currentTask && event.point) {
          // Try to place sphere at the intersection point
          const intersectionPoint = this.taskManager.raycastToSurface(
            event.ray?.origin || event.point,
            event.ray?.direction || new THREE.Vector3(0, -1, 0)
          );

          if (intersectionPoint) {
            this.taskManager.placeSphere(this.userId, intersectionPoint);
            return false; // Block dragging
          }
        }
      }

      // If admin mode is ON, block dragging of task objects
      if (this.taskAdminMode) {
        return false;
      }

      // If this is a child of a task object (not the task object itself),
      // block its interaction - only the root task object should be draggable
      if (object !== taskObject) {
        return false;
      }
    }

    // Allow interaction
    return true;
  }

  /**
   * Helper to check if an object is a descendant of a parent
   */
  private isDescendantOf(object: THREE.Object3D, parent: THREE.Object3D): boolean {
    let current = object.parent;
    while (current) {
      if (current === parent) return true;
      current = current.parent;
    }
    return false;
  }

  /**
   * Get objects that should be draggable (for DragControls)
   */
  getDraggableObjects(allObjects: THREE.Object3D[]): THREE.Object3D[] {
    return allObjects.filter(obj => this.isObjectDraggable(obj));
  }

  /**
   * Get the task manager reference
   */
  getTaskManager(): TaskManager | undefined {
    return this.taskManager;
  }

  /**
   * Get the user ID
   */
  getUserId(): string | undefined {
    return this.userId;
  }
}

/**
 * Options for XR interactions
 */
interface XRInteractionOptions {
  onHighlight?: (object: THREE.Object3D | null) => void;
  interactionManager?: InteractionManager;
}

/**
 * Enable XR interactions (grab, drag, click) on an object
 * 
 * Features:
 * - Grab and drag objects in 3D space
 * - Right controller thumbstick controls:
 *   - ROTATE mode (default): Thumbstick rotates the object
 *     - Horizontal: Rotate around Y axis
 *     - Vertical: Rotate around X axis
 *   - DEPTH mode: Vertical thumbstick pushes/pulls the object closer/farther
 * - A button toggles between ROTATE and DEPTH modes
 * - Mode resets to ROTATE on each new grab
 * - Includes dead zone for thumbstick to prevent drift
 */
export function enableXRInteractions(
  object: THREE.Object3D,
  syncedScene: SyncedScene,
  options?: XRInteractionOptions | ((object: THREE.Object3D | null) => void)
) {
  // Check if interactions are already enabled on this object
  if ((object as any).__xrInteractionsEnabled) {
    console.warn("XR interactions already enabled on object:", object);
    return;
  }
  // Mark as enabled
  (object as any).__xrInteractionsEnabled = true;

  // Handle backward compatibility - if options is a function, treat it as onHighlight
  let onHighlight: ((object: THREE.Object3D | null) => void) | undefined;
  let interactionManager: InteractionManager | undefined;

  if (typeof options === 'function') {
    onHighlight = options;
  } else if (options) {
    onHighlight = options.onHighlight;
    interactionManager = options.interactionManager;
  }

  let isDraggingInXR = false;
  let grabOffset = new THREE.Vector3();
  let manipulationMode: XRManipulationMode = XRManipulationMode.ROTATE;
  let initialRotation = new THREE.Quaternion();
  let initialDistance = 0;
  let grabController: XRInputSource | null = null;
  let aButtonPressed = false;

  // Handle grab start
  object.addEventListener("pointerdown", (event: any) => {
    // Prevent event from bubbling to parent objects
    console.log("Pointer down event:", event);
    // Check if interaction should proceed via interaction manager
    if (interactionManager && !interactionManager.handleInteractionStart(object, event)) {
      return; // Interaction blocked (e.g., sphere placement instead)
    }

    isDraggingInXR = true;

    // Reset manipulation mode on each grab
    manipulationMode = XRManipulationMode.ROTATE;

    // Store initial rotation for relative rotations
    initialRotation.copy(object.quaternion);

    // Calculate offset between grab point and object position
    if (event.point) {
      grabOffset.copy(object.position).sub(event.point);
      // Calculate initial distance for depth manipulation
      initialDistance = grabOffset.length();
    }

    // Store the controller that grabbed the object
    grabController = event.inputSource;

    // Set pointer capture to ensure we receive all subsequent events
    if (event.pointerId !== undefined) {
      (event.target as any).setPointerCapture(event.pointerId);
    }

    if (onHighlight) {
      onHighlight(object);
    }
  });

  // Handle drag
  object.addEventListener("pointermove", (event: any) => {
    console.log("Pointer move event:", event);
    if (isDraggingInXR && event.point) {
      // Check for right controller input
      if (grabController && grabController.handedness === "right") {
        const gamepad = grabController.gamepad;
        if (gamepad) {
          // Check A button (button index 4 on Quest controllers) to toggle mode
          // Button is pressed if value > 0.5
          const aButtonCurrentlyPressed = gamepad.buttons[4]?.value > 0.5;
          if (aButtonCurrentlyPressed && !aButtonPressed) {
            // Button just pressed, toggle mode
            manipulationMode =
              manipulationMode === XRManipulationMode.ROTATE
                ? XRManipulationMode.DEPTH
                : XRManipulationMode.ROTATE;

            // Store current rotation when switching to depth mode
            if (manipulationMode === XRManipulationMode.DEPTH) {
              initialRotation.copy(object.quaternion);
            }
          }
          aButtonPressed = aButtonCurrentlyPressed;

          // Get thumbstick axes (axes[2] = X, axes[3] = Y on right controller)
          const thumbstickX = gamepad.axes[2] || 0;
          const thumbstickY = gamepad.axes[3] || 0;

          // Apply dead zone to avoid drift
          const deadZone = 0.15;
          const adjustedX = Math.abs(thumbstickX) > deadZone ? thumbstickX : 0;
          const adjustedY = Math.abs(thumbstickY) > deadZone ? thumbstickY : 0;

          if (manipulationMode === XRManipulationMode.ROTATE) {
            // Rotation mode: thumbstick controls rotation
            if (adjustedX !== 0 || adjustedY !== 0) {
              // Rotate around Y axis (horizontal thumbstick)
              const yRotation = -adjustedX * 0.03; // Negative for natural rotation
              // Rotate around X axis (vertical thumbstick)
              const xRotation = -adjustedY * 0.03;

              // Apply rotations relative to current orientation
              const euler = new THREE.Euler(xRotation, yRotation, 0, "YXZ");
              const deltaQuaternion = new THREE.Quaternion().setFromEuler(euler);
              object.quaternion.multiplyQuaternions(deltaQuaternion, object.quaternion);
            }
          } else {
            // Depth mode: vertical thumbstick controls push/pull
            if (adjustedY !== 0) {
              // Calculate direction from grab point to object
              const direction = grabOffset.clone().normalize();

              // Adjust distance based on thumbstick
              const depthSpeed = 0.02;
              const distanceAdjustment = adjustedY * depthSpeed;

              // Update grabOffset length to maintain the new distance
              const newDistance = Math.max(0.1, initialDistance + distanceAdjustment);
              grabOffset.copy(direction).multiplyScalar(newDistance);
              initialDistance = newDistance;
            }
          }
        }
      }

      // Apply the offset to maintain relative position
      object.position.copy(event.point).add(grabOffset);
      console.log("Updated object position:", object.scale);
      syncedScene.sendRealtimeUpdate(object);
    }
  });

  // Handle grab end
  object.addEventListener("pointerup", (event: any) => {
    if (isDraggingInXR) {
      isDraggingInXR = false;

      // Reset state
      grabController = null;
      aButtonPressed = false;
      manipulationMode = XRManipulationMode.ROTATE;

      // Release pointer capture
      if (event.pointerId !== undefined) {
        (event.target as any).releasePointerCapture(event.pointerId);
      }

      // Send final transactional update
      syncedScene.sendTransactionalUpdate(object);

      if (onHighlight) {
        onHighlight(null);
      }
    }
  });
}

/**
 * Helper to check if an object is a descendant of a parent
 */
function isDescendantOf(object: THREE.Object3D, parent: THREE.Object3D): boolean {
  let current = object.parent;
  while (current) {
    if (current === parent) return true;
    current = current.parent;
  }
  return false;
}

/**
 * Set up XR interactions for multiple objects in the scene
 */
export function setupXRInteractions(
  objects: THREE.Object3D[],
  syncedScene: SyncedScene,
  options?: XRInteractionOptions | ((object: THREE.Object3D | null) => void)
) {
  objects.forEach((obj) => {
    enableXRInteractions(obj, syncedScene, options);
  });
}

/**
 * Enable sphere placement on click/select for task surfaces
 * This sets up a global click handler for desktop mode
 */
export function setupTaskInteractions(
  scene: THREE.Scene,
  camera: THREE.Camera,
  canvas: HTMLCanvasElement,
  interactionManager: InteractionManager
): () => void {
  const raycaster = new THREE.Raycaster();

  // Desktop click handler
  const handleCanvasClick = (event: MouseEvent) => {
    const taskManager = interactionManager.getTaskManager();
    const userId = interactionManager.getUserId();

    if (!taskManager || !userId || !taskManager.getCurrentTask() || !interactionManager.isTaskAdminMode()) {
      return;
    }

    // Calculate normalized device coordinates
    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    // Raycast from camera
    raycaster.setFromCamera(new THREE.Vector2(x, y), camera);

    // Try to find intersection with task surfaces
    const origin = raycaster.ray.origin;
    const direction = raycaster.ray.direction;
    const intersectionPoint = taskManager.raycastToSurface(origin, direction);

    if (intersectionPoint) {
      taskManager.placeSphere(userId, intersectionPoint);
    }
  };

  canvas.addEventListener('click', handleCanvasClick);

  // Return cleanup function
  return () => {
    canvas.removeEventListener('click', handleCanvasClick);
  };
}
