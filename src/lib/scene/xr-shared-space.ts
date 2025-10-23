import * as Y from "yjs";
import type * as THREE from "three";

/**
 * Manages WebXR Shared Spaces for multi-user AR/VR experiences
 */
export class XRSharedSpace {
  private sharedSpaceUUID: string = "";
  private viewerSpace: XRReferenceSpace | null = null;
  private sharedSpace: XRReferenceSpace | null = null;
  private spaceRequestPending: boolean = false;
  private ydoc: Y.Doc;
  private sharedSpaceMap: Y.Map<any>;

  constructor(ydoc: Y.Doc) {
    this.ydoc = ydoc;
    this.sharedSpaceMap = ydoc.getMap("sharedSpace");

    // Listen for changes to shared space UUID from other clients
    this.sharedSpaceMap.observe(() => {
      const remoteUUID = this.sharedSpaceMap.get("uuid") as string | undefined;
      console.log("🌐 Shared Space UUID updated:", remoteUUID || "none");
      if (remoteUUID && remoteUUID !== this.sharedSpaceUUID) {
        console.log("📥 Received shared space UUID from peer:", remoteUUID);
        this.sharedSpaceUUID = remoteUUID;
      }
    });
  }

  /**
   * Request and set up shared reference space for multi-user AR/VR
   */
  async requestSharedSpace(
    session: XRSession,
    renderer: THREE.WebGLRenderer
  ): Promise<void> {
    if (!session || this.spaceRequestPending) return;

    this.spaceRequestPending = true;
    console.log("🔄 Requesting shared space...");

    try {
      // First, request viewer space
      this.viewerSpace = await session.requestReferenceSpace("viewer");
      console.log("✅ Viewer space acquired");

      // Then request shared space (experimental feature)
      const space = (await session.requestReferenceSpace(
        "shared" as XRReferenceSpaceType
      )) as any;

      this.sharedSpace = space;
      const uuid = space.UUId || space.uuid || "";

      console.log("✅ Shared space acquired with UUID:", uuid);

      if (uuid && uuid !== this.sharedSpaceUUID) {
        this.sharedSpaceUUID = uuid;

        // Sync the shared space UUID with other clients via Yjs
        this.sharedSpaceMap.set("uuid", uuid);

        console.log("📤 Shared space UUID synced to Yjs:", uuid);
      }

      // Set the shared space as the reference space for the renderer
      renderer.xr.setReferenceSpace(space);

      // Listen for reset events on shared space
      if (space.addEventListener) {
        space.addEventListener("reset", () => {
          console.log(
            "🔄 Shared space reset - new coordinate system established"
          );
          const newUUID = space.UUId || space.uuid || "";
          if (newUUID && newUUID !== this.sharedSpaceUUID) {
            this.sharedSpaceUUID = newUUID;
            this.sharedSpaceMap.set("uuid", newUUID);
            console.log("✅ Updated shared space UUID after reset:", newUUID);
          }
        });
      }

      this.spaceRequestPending = false;
    } catch (error) {
      console.warn("❌ Shared space not supported or unavailable:", error);
      console.log("⚠️ Falling back to local-floor reference space");

      try {
        // Fallback to local-floor if shared space is not available
        const space = await session.requestReferenceSpace("local-floor");
        renderer.xr.setReferenceSpace(space);
        this.spaceRequestPending = false;
        console.log("✅ Using local-floor reference space");
      } catch (fallbackError) {
        console.error(
          "❌ Failed to get fallback reference space:",
          fallbackError
        );
        this.spaceRequestPending = false;
      }
    }
  }

  /**
   * Get the shared space reference (preferred) or null
   */
  getSharedSpace(): XRReferenceSpace | null {
    return this.sharedSpace;
  }

  /**
   * Get the viewer space reference or null
   */
  getViewerSpace(): XRReferenceSpace | null {
    return this.viewerSpace;
  }

  /**
   * Get the current shared space UUID
   */
  getUUID(): string {
    return this.sharedSpaceUUID;
  }

  /**
   * Check if shared space is available
   */
  hasSharedSpace(): boolean {
    return this.sharedSpace !== null;
  }

  /**
   * Clean up shared space references
   */
  destroy(): void {
    console.log("Cleaning up shared space references");
    this.sharedSpace = null;
    this.viewerSpace = null;
    this.sharedSpaceUUID = "";
    this.spaceRequestPending = false;
  }
}
