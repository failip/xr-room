import * as THREE from 'three';
import type { WebRTCClient } from '../messaging/webrtc-client';

/**
 * Position and rotation data
 */
export interface Transform {
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number; w: number }; // Quaternion
}

/**
 * Represents a user's tracking data
 */
export interface UserTrackingData {
  clientId: string;
  username: string;
  headset: Transform | null;
  leftHand: Transform | null;
  rightHand: Transform | null;
  timestamp: number;
}

/**
 * Realtime user position update message
 */
interface UserPositionMessage {
  type: 'user-position';
  headset: Transform | null;
  leftHand: Transform | null;
  rightHand: Transform | null;
  timestamp: number;
}

/**
 * Visual representation of a tracked user
 */
interface UserVisuals {
  headsetSphere?: THREE.Object3D;
  leftHandSphere?: THREE.Object3D;
  rightHandSphere?: THREE.Object3D;
}

/**
 * UserTracking manages the sharing and visualization of user positions
 * in a collaborative XR environment. It tracks headset and hand positions
 * and visualizes other users with colored spheres.
 */
export class UserTracking {
  private scene: THREE.Scene;
  private webrtcClient: WebRTCClient;
  private localClientId: string;

  // Track all users' positions
  private users = new Map<string, UserTrackingData>();

  // Visual representation for each remote user
  private userVisuals = new Map<string, UserVisuals>();

  // Local user's current positions and rotations
  private localHeadset: { position: THREE.Vector3; rotation: THREE.Quaternion } | null = null;
  private localLeftHand: { position: THREE.Vector3; rotation: THREE.Quaternion } | null = null;
  private localRightHand: { position: THREE.Vector3; rotation: THREE.Quaternion } | null = null;

  // Spectate mode
  private spectatingUserId: string | null = null;
  private onSpectateChangeCallback: ((userId: string | null) => void) | null = null;

  private messageHandler: ((message: any, from: string, username: string) => void) | null = null;
  private peerDisconnectedHandler: ((clientId: string, username: string) => void) | null = null;

  constructor(scene: THREE.Scene, webrtcClient: WebRTCClient, localClientId: string) {
    this.scene = scene;
    this.webrtcClient = webrtcClient;
    this.localClientId = localClientId;

    this.setupListeners();
  }

  /**
   * Set up listeners for user position updates
   */
  private setupListeners(): void {
    // Listen for position updates from peers
    this.messageHandler = (message, from, username) => {
      if (message.type === 'user-position') {
        this.handleUserPositionUpdate(message as UserPositionMessage, from, username);
      }
    };
    this.webrtcClient.on('messageReceived', this.messageHandler);

    // Listen for peer disconnections to clean up their visuals
    this.peerDisconnectedHandler = (clientId, username) => {
      this.removeUser(clientId);
    };
    this.webrtcClient.on('peerDisconnected', this.peerDisconnectedHandler);
  }

  /**
   * Update local user's headset position and rotation
   */
  updateHeadset(position: THREE.Vector3 | null, rotation: THREE.Quaternion | null): void {
    this.localHeadset = position && rotation ? { position, rotation } : null;
    this.sendPositionUpdate();
  }

  /**
   * Update local user's left hand position and rotation
   */
  updateLeftHand(position: THREE.Vector3 | null, rotation: THREE.Quaternion | null): void {
    this.localLeftHand = position && rotation ? { position, rotation } : null;
    this.sendPositionUpdate();
  }

  /**
   * Update local user's right hand position and rotation
   */
  updateRightHand(position: THREE.Vector3 | null, rotation: THREE.Quaternion | null): void {
    this.localRightHand = position && rotation ? { position, rotation } : null;
    this.sendPositionUpdate();
  }

  /**
   * Update all tracking positions and rotations at once (more efficient)
   */
  updateAll(
    headset: { position: THREE.Vector3; rotation: THREE.Quaternion } | null,
    leftHand: { position: THREE.Vector3; rotation: THREE.Quaternion } | null,
    rightHand: { position: THREE.Vector3; rotation: THREE.Quaternion } | null
  ): void {
    this.localHeadset = headset;
    this.localLeftHand = leftHand;
    this.localRightHand = rightHand;
    this.sendPositionUpdate();
  }

  /**
   * Send position and rotation update to all peers
   */
  private sendPositionUpdate(): void {
    const message: UserPositionMessage = {
      type: 'user-position',
      headset: this.localHeadset ? {
        position: {
          x: this.localHeadset.position.x,
          y: this.localHeadset.position.y,
          z: this.localHeadset.position.z
        },
        rotation: {
          x: this.localHeadset.rotation.x,
          y: this.localHeadset.rotation.y,
          z: this.localHeadset.rotation.z,
          w: this.localHeadset.rotation.w
        }
      } : null,
      leftHand: this.localLeftHand ? {
        position: {
          x: this.localLeftHand.position.x,
          y: this.localLeftHand.position.y,
          z: this.localLeftHand.position.z
        },
        rotation: {
          x: this.localLeftHand.rotation.x,
          y: this.localLeftHand.rotation.y,
          z: this.localLeftHand.rotation.z,
          w: this.localLeftHand.rotation.w
        }
      } : null,
      rightHand: this.localRightHand ? {
        position: {
          x: this.localRightHand.position.x,
          y: this.localRightHand.position.y,
          z: this.localRightHand.position.z
        },
        rotation: {
          x: this.localRightHand.rotation.x,
          y: this.localRightHand.rotation.y,
          z: this.localRightHand.rotation.z,
          w: this.localRightHand.rotation.w
        }
      } : null,
      timestamp: Date.now(),
    };

    this.webrtcClient.sendMessage(message);
  }

  /**
   * Handle incoming position updates from other users
   */
  private handleUserPositionUpdate(
    message: UserPositionMessage,
    clientId: string,
    username: string
  ): void {
    // Don't process our own messages
    if (clientId === this.localClientId) return;

    // Update user data
    const userData: UserTrackingData = {
      clientId,
      username,
      headset: message.headset,
      leftHand: message.leftHand,
      rightHand: message.rightHand,
      timestamp: message.timestamp,
    };
    this.users.set(clientId, userData);

    // Update or create visuals for this user
    this.updateUserVisuals(clientId, userData);
  }

  /**
   * Update or create visual representation for a user
   */
  private updateUserVisuals(clientId: string, data: UserTrackingData): void {
    let visuals = this.userVisuals.get(clientId);

    if (!visuals) {
      visuals = {};
      this.userVisuals.set(clientId, visuals);
    }

    // Generate a consistent color for this user based on their clientId
    const userColor = this.getUserColor(clientId);

    // Update/create headset sphere
    if (data.headset) {
      if (!visuals.headsetSphere) {
        visuals.headsetSphere = this.createSphere(userColor, 0.12);
        // Make headset clickable for spectating
        (visuals.headsetSphere as any).userData = {
          isUserHeadset: true,
          userId: clientId,
          username: data.username
        };
        this.scene.add(visuals.headsetSphere);
      }
      visuals.headsetSphere.position.set(
        data.headset.position.x,
        data.headset.position.y,
        data.headset.position.z
      );
      visuals.headsetSphere.quaternion.set(
        data.headset.rotation.x,
        data.headset.rotation.y,
        data.headset.rotation.z,
        data.headset.rotation.w
      );
    } else if (visuals.headsetSphere) {
      this.scene.remove(visuals.headsetSphere);
      visuals.headsetSphere = undefined;
    }

    // Update/create left hand sphere
    if (data.leftHand) {
      if (!visuals.leftHandSphere) {
        visuals.leftHandSphere = this.createSphere(userColor, 0.08);
        this.scene.add(visuals.leftHandSphere);
      }
      visuals.leftHandSphere.position.set(
        data.leftHand.position.x,
        data.leftHand.position.y,
        data.leftHand.position.z
      );
      visuals.leftHandSphere.quaternion.set(
        data.leftHand.rotation.x,
        data.leftHand.rotation.y,
        data.leftHand.rotation.z,
        data.leftHand.rotation.w
      );
    } else if (visuals.leftHandSphere) {
      this.scene.remove(visuals.leftHandSphere);
      visuals.leftHandSphere = undefined;
    }

    // Update/create right hand sphere
    if (data.rightHand) {
      if (!visuals.rightHandSphere) {
        visuals.rightHandSphere = this.createSphere(userColor, 0.08);
        this.scene.add(visuals.rightHandSphere);
      }
      visuals.rightHandSphere.position.set(
        data.rightHand.position.x,
        data.rightHand.position.y,
        data.rightHand.position.z
      );
      visuals.rightHandSphere.quaternion.set(
        data.rightHand.rotation.x,
        data.rightHand.rotation.y,
        data.rightHand.rotation.z,
        data.rightHand.rotation.w
      );
    } else if (visuals.rightHandSphere) {
      this.scene.remove(visuals.rightHandSphere);
      visuals.rightHandSphere = undefined;
    }
  }

  /**
   * Create a debug sphere for visualization
   */
  private createSphere(color: number, radius: number): THREE.Object3D {
    const geometry = new THREE.SphereGeometry(radius, 16, 16);
    const material = new THREE.MeshStandardMaterial({
      color,
      metalness: 0.3,
      roughness: 0.7,
      emissive: color,
      emissiveIntensity: 0.2,
    });
    return new THREE.Mesh(geometry, material);
  }

  /**
   * Generate a consistent color for a user based on their ID
   */
  private getUserColor(clientId: string): number {
    // Simple hash function to generate consistent colors
    let hash = 0;
    for (let i = 0; i < clientId.length; i++) {
      hash = clientId.charCodeAt(i) + ((hash << 5) - hash);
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
   * Remove a user and their visuals
   */
  private removeUser(clientId: string): void {
    const visuals = this.userVisuals.get(clientId);
    if (visuals) {
      if (visuals.headsetSphere) this.scene.remove(visuals.headsetSphere);
      if (visuals.leftHandSphere) this.scene.remove(visuals.leftHandSphere);
      if (visuals.rightHandSphere) this.scene.remove(visuals.rightHandSphere);
      this.userVisuals.delete(clientId);
    }
    this.users.delete(clientId);
  }

  /**
   * Get all tracked users
   */
  getUsers(): UserTrackingData[] {
    return Array.from(this.users.values());
  }

  /**
   * Get a specific user's data
   */
  getUser(clientId: string): UserTrackingData | undefined {
    return this.users.get(clientId);
  }

  /**
   * Get the number of tracked users (excluding self)
   */
  getUserCount(): number {
    return this.users.size;
  }

  /**
   * Start spectating a user's view
   */
  spectateUser(userId: string): void {
    if (this.users.has(userId)) {
      this.spectatingUserId = userId;
      if (this.onSpectateChangeCallback) {
        this.onSpectateChangeCallback(userId);
      }
    }
  }

  /**
   * Stop spectating
   */
  stopSpectating(): void {
    this.spectatingUserId = null;
    if (this.onSpectateChangeCallback) {
      this.onSpectateChangeCallback(null);
    }
  }

  /**
   * Check if currently spectating a user
   */
  isSpectating(): boolean {
    return this.spectatingUserId !== null;
  }

  /**
   * Get the ID of the user being spectated
   */
  getSpectatingUserId(): string | null {
    return this.spectatingUserId;
  }

  /**
   * Get the camera transform of the spectated user
   */
  getSpectatedUserTransform(): { position: THREE.Vector3; rotation: THREE.Quaternion } | null {
    if (!this.spectatingUserId) return null;

    const user = this.users.get(this.spectatingUserId);
    if (!user || !user.headset) return null;

    return {
      position: new THREE.Vector3(
        user.headset.position.x,
        user.headset.position.y,
        user.headset.position.z
      ),
      rotation: new THREE.Quaternion(
        user.headset.rotation.x,
        user.headset.rotation.y,
        user.headset.rotation.z,
        user.headset.rotation.w
      )
    };
  }

  /**
   * Set callback for spectate state changes
   */
  onSpectateChange(callback: (userId: string | null) => void): void {
    this.onSpectateChangeCallback = callback;
  }

  /**
   * Toggle spectate mode for a specific user
   */
  toggleSpectate(userId: string): void {
    if (this.spectatingUserId === userId) {
      this.stopSpectating();
    } else {
      this.spectateUser(userId);
    }
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    // Remove all user visuals
    for (const [clientId] of this.userVisuals) {
      this.removeUser(clientId);
    }

    // Remove event listeners
    if (this.messageHandler) {
      this.webrtcClient.off('messageReceived', this.messageHandler);
      this.messageHandler = null;
    }

    if (this.peerDisconnectedHandler) {
      this.webrtcClient.off('peerDisconnected', this.peerDisconnectedHandler);
      this.peerDisconnectedHandler = null;
    }
  }
}
