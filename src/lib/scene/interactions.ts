import * as THREE from "three";
import type { SyncedScene } from "./synced-scene";

/**
 * Enable XR interactions (grab, drag, click) on an object
 */
export function enableXRInteractions(
  object: THREE.Object3D,
  syncedScene: SyncedScene,
  onHighlight?: (object: THREE.Object3D | null) => void
) {
  let isDraggingInXR = false;
  let grabOffset = new THREE.Vector3();

  // Handle grab start
  object.addEventListener("pointerdown", (event: any) => {
    isDraggingInXR = true;

    // Calculate offset between grab point and object position
    if (event.point) {
      grabOffset.copy(object.position).sub(event.point);
    }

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
      // Apply the offset to maintain relative position
      object.position.copy(event.point).add(grabOffset);
      syncedScene.sendRealtimeUpdate(object);
    }
  });

  // Handle grab end
  object.addEventListener("pointerup", (event: any) => {
    if (isDraggingInXR) {
      isDraggingInXR = false;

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
