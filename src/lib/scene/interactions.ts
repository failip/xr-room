import * as THREE from "three";
import type { SyncedScene } from "./synced-scene";
import type { TaskManager } from "../tasks/task-manager";


/**
 * XR controller button mappings
 * Based on Oculus Quest controller layout (xr-standard mapping)
 */
enum XROculusButtons {
  TRIGGER = 0,
  GRIP = 1,
  A = 4,
  B = 5,
}

enum XROculusAxes {
  THUMBSTICK_X = 2,
  THUMBSTICK_Y = 3,
}

/**
 * XR button event types
 */
type XRButtonEvent = {
  button: XROculusButtons;
  controller: XRInputSource;
  gamepad: Gamepad;
};

type XRThumbstickEvent = {
  x: number;
  y: number;
  controller: XRInputSource;
  gamepad: Gamepad;
};

type XRButtonEventHandler = (event: XRButtonEvent) => void;
type XRThumbstickEventHandler = (event: XRThumbstickEvent) => void;

/**
 * Centralized XR Input Manager
 * Polls controller state and emits events for button presses and thumbstick movement
 */
class XRInputManager {
  private buttonStates = new Map<string, boolean>(); // Key: "controllerId-buttonIndex"
  private eventHandlers = new Map<string, Set<XRButtonEventHandler>>();
  private thumbstickHandlers = new Set<XRThumbstickEventHandler>();
  private session: XRSession | null = null;
  private readonly THUMBSTICK_DEAD_ZONE = 0.15;

  /**
   * Set the XR session to poll input from
   */
  setSession(session: XRSession | null): void {
    this.session = session;
    if (!session) {
      this.buttonStates.clear();
    }
  }

  /**
   * Register a button press event handler
   */
  on(eventType: 'buttonpress', button: XROculusButtons, handler: XRButtonEventHandler): void {
    const key = `buttonpress-${button}`;
    if (!this.eventHandlers.has(key)) {
      this.eventHandlers.set(key, new Set());
    }
    this.eventHandlers.get(key)!.add(handler);
  }

  /**
   * Register a thumbstick movement handler
   */
  onThumbstick(handler: XRThumbstickEventHandler): void {
    this.thumbstickHandlers.add(handler);
  }

  /**
   * Remove an event handler
   */
  off(eventType: 'buttonpress', button: XROculusButtons, handler: XRButtonEventHandler): void {
    const key = `buttonpress-${button}`;
    this.eventHandlers.get(key)?.delete(handler);
  }

  /**
   * Remove a thumbstick handler
   */
  offThumbstick(handler: XRThumbstickEventHandler): void {
    this.thumbstickHandlers.delete(handler);
  }

  /**
   * Update and poll controller state - call this every frame
   */
  update(): void {
    if (!this.session || !this.session.inputSources) return;

    for (const inputSource of this.session.inputSources) {
      if (!inputSource.gamepad) continue;

      const gamepad = inputSource.gamepad;
      const controllerId = this.getControllerId(inputSource);

      // Check all buttons
      gamepad.buttons.forEach((button, index) => {
        const stateKey = `${controllerId}-${index}`;
        const wasPressed = this.buttonStates.get(stateKey) || false;
        const isPressed = button.pressed;

        // Detect button down (transition from not pressed to pressed)
        if (isPressed && !wasPressed) {
          this.emitButtonPress(index as XROculusButtons, inputSource, gamepad);
        }

        // Update state
        this.buttonStates.set(stateKey, isPressed);
      });

      // Check thumbstick (only for right controller)
      if (inputSource.handedness === 'right') {
        const thumbstickX = gamepad.axes[XROculusAxes.THUMBSTICK_X] || 0;
        const thumbstickY = gamepad.axes[XROculusAxes.THUMBSTICK_Y] || 0;

        // Apply dead zone
        const adjustedX = Math.abs(thumbstickX) > this.THUMBSTICK_DEAD_ZONE ? thumbstickX : 0;
        const adjustedY = Math.abs(thumbstickY) > this.THUMBSTICK_DEAD_ZONE ? thumbstickY : 0;

        // Emit thumbstick event if there's movement
        if (adjustedX !== 0 || adjustedY !== 0) {
          this.emitThumbstick(adjustedX, adjustedY, inputSource, gamepad);
        }
      }
    }
  }

  /**
   * Emit a button press event
   */
  private emitButtonPress(button: XROculusButtons, controller: XRInputSource, gamepad: Gamepad): void {
    const key = `buttonpress-${button}`;
    const handlers = this.eventHandlers.get(key);
    if (handlers) {
      const event: XRButtonEvent = { button, controller, gamepad };
      handlers.forEach(handler => handler(event));
    }
  }

  /**
   * Emit a thumbstick event
   */
  private emitThumbstick(x: number, y: number, controller: XRInputSource, gamepad: Gamepad): void {
    const event: XRThumbstickEvent = { x, y, controller, gamepad };
    this.thumbstickHandlers.forEach(handler => handler(event));
  }

  /**
   * Get a unique identifier for a controller
   */
  private getControllerId(inputSource: XRInputSource): string {
    return `${inputSource.handedness}-${inputSource.targetRayMode}`;
  }

  /**
   * Clean up
   */
  destroy(): void {
    this.buttonStates.clear();
    this.eventHandlers.clear();
    this.thumbstickHandlers.clear();
    this.session = null;
  }
}

// Global XR input manager instance
export const xrInputManager = new XRInputManager();


/**
 * Centralized interaction manager for handling all object interactions
 * and task-related state (like admin mode)
 */
export class InteractionManager {
  private taskManager?: TaskManager;
  private userId?: string;
  private adminMode: boolean = false;
  private syncedScene?: SyncedScene;
  private targetVisibilityMap = new Map<THREE.Object3D, boolean>();
  public orbitControls?: any; // OrbitControls instance - public so interaction handlers can access

  // Admin mode secret sequence state
  private adminSequenceState: 'initial' | 'b3' | 'a4' = 'initial';
  private adminSequenceCount = 0;
  private lastButtonPressTime = 0;
  private readonly SEQUENCE_TIMEOUT = 2000; // 2 seconds timeout between presses
  private onAdminModeChange?: (enabled: boolean) => void;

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
   * Set the orbit controls reference
   */
  setOrbitControls(orbitControls: any): void {
    this.orbitControls = orbitControls;
  }

  /**
   * Get the current admin mode state
   * Admin mode ON: Task objects are draggable (unlocked), sphere placement disabled, targets hidden
   * Admin mode OFF: Task objects are locked (not draggable), sphere placement enabled, targets visible
   */
  isAdminMode(): boolean {
    return this.adminMode;
  }

  /**
   * Toggle admin mode
   */
  toggleAdminMode(): void {
    this.setAdminMode(!this.adminMode);
  }

  /**
   * Set admin mode
   */
  setAdminMode(enabled: boolean): void {
    this.adminMode = enabled;

    // Update target visibility
    if (this.taskManager) {
      const taskObject = this.taskManager.getCurrentTaskObject();
      if (taskObject) {
        this.updateTargetVisibility(taskObject, enabled);
      }
    }

    // Notify callback if set
    if (this.onAdminModeChange) {
      this.onAdminModeChange(enabled);
    }

    console.log(`Admin mode ${enabled ? 'ON' : 'OFF'}: ${enabled ? 'Task movable, sphere placement disabled' : 'Task locked, sphere placement enabled'}`);
  }

  /**
   * Set callback for admin mode changes
   */
  setAdminModeChangeCallback(callback: (enabled: boolean) => void): void {
    this.onAdminModeChange = callback;
  }

  /**
   * Handle XR button press for admin mode sequence
   * Secret sequence: B (3x) -> A (4x) -> B (1x)
   */
  handleXRButtonPress(button: XROculusButtons): void {
    const now = Date.now();

    // Check if too much time has passed since last press
    if (now - this.lastButtonPressTime > this.SEQUENCE_TIMEOUT) {
      // Reset sequence
      this.adminSequenceState = 'initial';
      this.adminSequenceCount = 0;
    }

    this.lastButtonPressTime = now;

    switch (this.adminSequenceState) {
      case 'initial':
        // Looking for B button presses
        if (button === XROculusButtons.B) {
          this.adminSequenceCount++;
          console.log(`Admin sequence: B press ${this.adminSequenceCount}/3`);

          if (this.adminSequenceCount >= 3) {
            this.adminSequenceState = 'b3';
            this.adminSequenceCount = 0;
            console.log('Admin sequence: First stage complete (B x3)');
          }
        } else {
          // Wrong button, reset
          this.adminSequenceCount = 0;
        }
        break;

      case 'b3':
        // Looking for A button presses
        if (button === XROculusButtons.A) {
          this.adminSequenceCount++;
          console.log(`Admin sequence: A press ${this.adminSequenceCount}/4`);

          if (this.adminSequenceCount >= 4) {
            this.adminSequenceState = 'a4';
            this.adminSequenceCount = 0;
            console.log('Admin sequence: Second stage complete (A x4)');
          }
        } else if (button === XROculusButtons.B) {
          // Reset if B pressed before completing A sequence
          console.log('Admin sequence: Reset (B pressed too early)');
          this.adminSequenceState = 'initial';
          this.adminSequenceCount = 1; // Count this B press as first
        } else {
          // Wrong button, reset
          console.log('Admin sequence: Reset (wrong button)');
          this.adminSequenceState = 'initial';
          this.adminSequenceCount = 0;
        }
        break;

      case 'a4':
        // Looking for final B button press
        if (button === XROculusButtons.B) {
          console.log('🔓 Admin sequence complete! Activating admin mode...');
          this.setAdminMode(true);

          // Reset sequence
          this.adminSequenceState = 'initial';
          this.adminSequenceCount = 0;
        } else {
          // Wrong button, reset
          console.log('Admin sequence: Reset (expected B button)');
          this.adminSequenceState = 'initial';
          this.adminSequenceCount = 0;
        }
        break;
    }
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
   * Task objects are only draggable when admin mode is ON
   * Other objects are always draggable
   */
  isObjectDraggable(object: THREE.Object3D): boolean {
    // Check if this object or any of its parents is a task object
    let current: THREE.Object3D | null = object;
    while (current) {
      if (this.isTaskObject(current)) {
        return this.adminMode;
      }
      current = current.parent;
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
      // If admin mode is OFF, try to place a sphere instead of dragging
      if (!this.adminMode && this.taskManager && this.userId) {
        const currentTask = this.taskManager.getCurrentTask();
        if (currentTask && event.point) {
          // Try to place sphere at the intersection point
          const intersectionPoint = this.taskManager.raycastToSurface(
            event.ray?.origin || event.point,
            event.ray?.direction || new THREE.Vector3(0, -1, 0)
          );

          if (intersectionPoint) {
            this.taskManager.placeSphere(this.userId, intersectionPoint);
            console.log("Sphere placed, blocking interaction");
            return false; // Block dragging
          }
        }
      }

      // If admin mode is OFF, block dragging of task objects
      if (!this.adminMode) {
        console.log("Admin mode OFF, blocking task object drag");
        return false;
      }

      // If this is a child of a task object (not the task object itself),
      // block its interaction - only the root task object should be draggable
      if (object !== taskObject) {
        console.log("Child of task object, blocking interaction");
        return false;
      }

      console.log("Admin mode ON, allowing task object drag");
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
 * - While holding an object with right controller:
 *   - Thumbstick left/right: Rotate around Y axis (up axis)
 *   - A button: Scale up by 10%
 *   - B button: Scale down by 10%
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
  let grabController: XRInputSource | null = null;
  let initialGrabPoint = new THREE.Vector3();
  let initialObjectPosition = new THREE.Vector3();
  let currentControllerPosition = new THREE.Vector3();

  // Event handlers for button presses
  const handleAButtonPress = (event: XRButtonEvent) => {
    if (isDraggingInXR) {
      // Scale up
      const scaleFactor = object.scale.x + 0.1;
      object.scale.set(scaleFactor, scaleFactor, scaleFactor);
      console.log(`Scale: ${object.scale.x.toFixed(2)}x`);
      syncedScene.sendRealtimeUpdate(object);
    }
  };

  const handleBButtonPress = (event: XRButtonEvent) => {
    if (isDraggingInXR) {
      // Scale down
      const scaleFactor = Math.max(0.1, object.scale.x - 0.1);
      object.scale.set(scaleFactor, scaleFactor, scaleFactor);
      console.log(`Scale: ${object.scale.x.toFixed(2)}x`);
      syncedScene.sendRealtimeUpdate(object);
    }
  };

  const handleThumbstick = (event: XRThumbstickEvent) => {
    if (isDraggingInXR) {
      // Rotate around Y axis with horizontal thumbstick
      if (Math.abs(event.x) > 0) {
        const rotationSpeed = 0.03;
        const yRotation = -event.x * rotationSpeed;

        // Create rotation around Y axis
        const euler = new THREE.Euler(0, yRotation, 0, "XYZ");
        const deltaQuaternion = new THREE.Quaternion().setFromEuler(euler);
        object.quaternion.multiplyQuaternions(object.quaternion, deltaQuaternion);
        syncedScene.sendRealtimeUpdate(object);
      }

      // Move object closer/further with vertical thumbstick
      if (Math.abs(event.y) > 0) {
        const moveSpeed = 0.02;
        // Get direction from current controller position to object
        const direction = new THREE.Vector3()
          .copy(object.position)
          .sub(currentControllerPosition)
          .normalize();

        // Move along that direction (positive y = push away, negative y = pull closer)
        const movement = direction.multiplyScalar(-event.y * moveSpeed);
        object.position.add(movement);

        syncedScene.sendRealtimeUpdate(object);
      }
    }
  };

  // Register event handlers
  xrInputManager.on('buttonpress', XROculusButtons.A, handleAButtonPress);
  xrInputManager.on('buttonpress', XROculusButtons.B, handleBButtonPress);
  xrInputManager.onThumbstick(handleThumbstick);

  // Store cleanup function on the object
  (object as any).__xrCleanup = () => {
    xrInputManager.off('buttonpress', XROculusButtons.A, handleAButtonPress);
    xrInputManager.off('buttonpress', XROculusButtons.B, handleBButtonPress);
    xrInputManager.offThumbstick(handleThumbstick);
  };

  // Handle grab start
  object.addEventListener("pointerdown", (event: any) => {
    console.log("Pointer down event:", object);

    // Check if interaction should proceed via interaction manager
    if (interactionManager && !interactionManager.handleInteractionStart(object, event)) {
      // Stop event propagation to prevent orbit controls from activating
      event.stopPropagation();
      return;
    }

    // Stop event propagation to prevent orbit controls from activating
    event.stopPropagation();

    isDraggingInXR = true;

    // Disable orbit controls when dragging
    const controls = interactionManager?.orbitControls;
    if (controls) {
      controls.enabled = false;
    }

    // Store initial grab point and object position
    if (event.point) {
      initialGrabPoint.copy(event.point);
      initialObjectPosition.copy(object.position);
      grabOffset.copy(object.position).sub(event.point);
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
    if (isDraggingInXR && event.point) {
      // Update current controller position
      currentControllerPosition.copy(event.point);

      // Calculate how much the controller has moved from the initial grab point
      const controllerDelta = new THREE.Vector3().copy(event.point).sub(initialGrabPoint);

      // Apply the delta to the initial object position to get the new position
      object.position.copy(initialObjectPosition).add(controllerDelta);
      syncedScene.sendRealtimeUpdate(object);
    }
  });

  // Handle grab end
  object.addEventListener("pointerup", (event: any) => {
    if (isDraggingInXR) {
      isDraggingInXR = false;

      // Re-enable orbit controls when dragging stops
      const controls = interactionManager?.orbitControls;
      if (controls) {
        controls.enabled = true;
      }

      // Reset state
      grabController = null;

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

    if (!taskManager || !userId || !taskManager.getCurrentTask() || interactionManager.isAdminMode()) {
      return;
    }

    // Disable orbit controls temporarily during sphere placement
    const controls = interactionManager.orbitControls;
    const wasEnabled = controls?.enabled;
    if (controls) {
      controls.enabled = false;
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

    // Re-enable orbit controls after a short delay
    setTimeout(() => {
      if (controls && wasEnabled) {
        controls.enabled = true;
      }
    }, 50);
  };

  canvas.addEventListener('click', handleCanvasClick);

  // Return cleanup function
  return () => {
    canvas.removeEventListener('click', handleCanvasClick);
  };
}
