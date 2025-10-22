import * as Y from 'yjs';
import { WebRTCClient } from './webrtc-client';

/**
 * Message types for Yjs synchronization
 */
enum MessageType {
  SYNC_STEP_1 = 0,  // Send state vector
  SYNC_STEP_2 = 1,  // Send missing updates
  UPDATE = 2,        // Regular update
  AWARENESS = 3      // Awareness update (optional, for cursor positions, selections, etc.)
}

interface YjsSyncMessage {
  type: MessageType;
  update?: Uint8Array;
  stateVector?: Uint8Array;
  awareness?: any;
}

/**
 * WebRTC Provider for Yjs
 * 
 * This provider synchronizes a Yjs document across multiple peers using WebRTC data channels.
 * It handles initial synchronization when peers connect and ongoing updates as the document changes.
 */
export class WebRTCYjsProvider {
  private doc: Y.Doc;
  private webrtcClient: WebRTCClient;
  private synced: Set<string> = new Set();
  private updateHandler: ((update: Uint8Array, origin: any) => void) | null = null;

  /**
   * Create a new WebRTC Yjs Provider
   * 
   * @param doc - The Yjs document to synchronize
   * @param webrtcClient - The WebRTC client to use for communication
   */
  constructor(doc: Y.Doc, webrtcClient: WebRTCClient) {
    this.doc = doc;
    this.webrtcClient = webrtcClient;

    this.setupListeners();

    // Force sync with all already connected peers
    setTimeout(() => {
      this.syncAll();
      console.debug('[YjsProvider] Initial sync triggered for existing peers');
    }, 100);
  }

  private setupListeners(): void {
    // Listen for peer connections to initiate sync
    this.webrtcClient.on('peerConnected', (clientId, username) => {
      console.debug(`[YjsProvider] Peer connected: ${username}, initiating sync`);
      // Add a small delay to ensure data channel is fully open
      setTimeout(() => {
        this.syncPeer(clientId);
        // Force a second sync attempt after a short delay to ensure reliability
        setTimeout(() => {
          if (!this.synced.has(clientId)) {
            console.debug(`[YjsProvider] Retrying sync with peer ${username}`);
            this.syncPeer(clientId);
          }
        }, 500);
      }, 100);
    });

    // Listen for peer disconnections
    this.webrtcClient.on('peerDisconnected', (clientId, username) => {
      console.debug(`[YjsProvider] Peer disconnected: ${username}`);
      this.synced.delete(clientId);
    });

    // Listen for incoming Yjs messages
    this.webrtcClient.on('messageReceived', (data, fromClientId, fromUsername) => {
      if (this.isYjsMessage(data)) {
        this.handleYjsMessage(data as YjsSyncMessage, fromClientId);
      }
    });

    // Listen for local document updates
    this.updateHandler = (update: Uint8Array, origin: any) => {
      // Don't broadcast updates that came from other peers
      if (origin !== this) {
        this.broadcastUpdate(update);
      }
    };

    this.doc.on('update', this.updateHandler);
  }

  /**
   * Check if a message is a Yjs sync message
   */
  private isYjsMessage(data: any): boolean {
    return data && typeof data.type === 'number' && data.type >= 0 && data.type <= 3;
  }

  /**
   * Initiate synchronization with a specific peer
   * Sends our state vector so the peer can send us missing updates
   */
  private syncPeer(clientId: string): void {
    const stateVector = Y.encodeStateVector(this.doc);

    const message: YjsSyncMessage = {
      type: MessageType.SYNC_STEP_1,
      stateVector: this.uint8ArrayToArray(stateVector)
    };

    this.webrtcClient.sendMessageToPeer(clientId, message);
  }

  /**
   * Handle incoming Yjs messages from peers
   */
  private handleYjsMessage(message: YjsSyncMessage, fromClientId: string): void {
    switch (message.type) {
      case MessageType.SYNC_STEP_1:
        // Peer is requesting sync, send them our updates based on their state vector
        if (message.stateVector) {
          const stateVector = this.arrayToUint8Array(message.stateVector);
          const update = Y.encodeStateAsUpdate(this.doc, stateVector);

          const response: YjsSyncMessage = {
            type: MessageType.SYNC_STEP_2,
            update: this.uint8ArrayToArray(update)
          };

          this.webrtcClient.sendMessageToPeer(fromClientId, response);

          // Also send our state vector to get their updates
          if (!this.synced.has(fromClientId)) {
            const ourStateVector = Y.encodeStateVector(this.doc);
            const syncRequest: YjsSyncMessage = {
              type: MessageType.SYNC_STEP_1,
              stateVector: this.uint8ArrayToArray(ourStateVector)
            };
            this.webrtcClient.sendMessageToPeer(fromClientId, syncRequest);
          }
        }
        break;

      case MessageType.SYNC_STEP_2:
        // Received initial sync update from peer
        if (message.update) {
          const update = this.arrayToUint8Array(message.update);
          Y.applyUpdate(this.doc, update, this);
          this.synced.add(fromClientId);
          console.debug(`[YjsProvider] Synced with peer ${fromClientId}`);
        }
        break;

      case MessageType.UPDATE:
        // Received regular update from peer
        if (message.update) {
          const update = this.arrayToUint8Array(message.update);
          Y.applyUpdate(this.doc, update, this);
        }
        break;

      case MessageType.AWARENESS:
        // Handle awareness updates (e.g., cursor positions)
        // This is optional and can be implemented based on your needs
        break;
    }
  }

  /**
   * Broadcast a document update to all connected peers
   */
  private broadcastUpdate(update: Uint8Array): void {
    const message: YjsSyncMessage = {
      type: MessageType.UPDATE,
      update: this.uint8ArrayToArray(update)
    };

    const sentCount = this.webrtcClient.sendMessage(message);
    console.debug(`[YjsProvider] Broadcast update to ${sentCount} peers`);
  }

  /**
   * Convert Uint8Array to regular array for JSON serialization
   */
  private uint8ArrayToArray(uint8Array: Uint8Array): any {
    return Array.from(uint8Array);
  }

  /**
   * Convert regular array back to Uint8Array
   */
  private arrayToUint8Array(array: any): Uint8Array {
    return new Uint8Array(array);
  }

  /**
   * Manually trigger sync with all connected peers
   * Useful when you want to ensure all peers are up to date
   */
  public syncAll(): void {
    const peers = this.webrtcClient.getConnectedPeers();
    peers.forEach(peer => {
      if (peer.connected) {
        this.syncPeer(peer.id);
      }
    });
  }

  /**
   * Get the list of synced peer IDs
   */
  public getSyncedPeers(): string[] {
    return Array.from(this.synced);
  }

  /**
   * Clean up and destroy the provider
   */
  public destroy(): void {
    if (this.updateHandler) {
      this.doc.off('update', this.updateHandler);
      this.updateHandler = null;
    }

    this.synced.clear();

    // Note: We don't disconnect the WebRTC client here as it might be used elsewhere
    console.debug('[YjsProvider] Provider destroyed');
  }
}
