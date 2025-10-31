import * as THREE from "three";
import type { SyncedScene } from "./synced-scene";

/**
 * XR manipulation modes
 */
enum XRManipulationMode {
  ROTATE = "rotate",
  DEPTH = "depth", // push/pull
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
  onHighlight?: (object: THREE.Object3D | null) => void
) {
  let isDraggingInXR = false;
  let grabOffset = new THREE.Vector3();
  let manipulationMode: XRManipulationMode = XRManipulationMode.ROTATE;
  let initialRotation = new THREE.Quaternion();
  let initialDistance = 0;
  let grabController: XRInputSource | null = null;
  let aButtonPressed = false;

  // Handle grab start
  object.addEventListener("pointerdown", (event: any) => {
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
 * Set up XR interactions for multiple objects in the scene
 */
export function setupXRInteractions(
  objects: THREE.Object3D[],
  syncedScene: SyncedScene,
  onHighlight?: (object: THREE.Object3D | null) => void
) {
  objects.forEach((obj) => {
    enableXRInteractions(obj, syncedScene, onHighlight);
  });
}
