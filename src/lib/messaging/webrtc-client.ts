import { env } from "$env/dynamic/public";

interface WebRTCClientEvents {
  connected: (clientId: string, room: string) => void;
  disconnected: () => void;
  clientJoined: (client: { id: string; username: string }) => void;
  clientLeft: (clientId: string, username: string) => void;
  peerConnected: (clientId: string, username: string) => void;
  peerDisconnected: (clientId: string, username: string) => void;
  messageReceived: (message: any, fromClientId: string, fromUsername: string) => void;
  error: (error: string) => void;
}

interface PeerConnection {
  id: string;
  username: string;
  connection: RTCPeerConnection;
  dataChannel?: RTCDataChannel;
  connected: boolean;
}

interface Message {
  type: 'message';
  data: any;
  sender: string;
  senderUsername: string;
  timestamp: string;
}

class WebRTCClient {
  private ws: WebSocket | null = null;
  private clientId: string | null = null;
  private username: string;
  private room: string;
  private peers: Map<string, PeerConnection> = new Map();
  private eventListeners: Map<keyof WebRTCClientEvents, Set<Function>> = new Map();
  private isConnected: boolean = false;

  private readonly iceServers: RTCIceServer[] = [
    { urls: 'stun:stun.mlpotentials.com:3478' },
    {
      urls: 'turn:turn.mlpotentials.com:3478',
      username: env.PUBLIC_COTURN_USERNAME,
      credential: env.PUBLIC_COTURN_PASSWORD
    }
  ];

  constructor(username: string, room: string) {
    this.username = username;
    this.room = room;
  }

  // Event management
  on<K extends keyof WebRTCClientEvents>(event: K, callback: WebRTCClientEvents[K]): void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set());
    }
    this.eventListeners.get(event)!.add(callback);
  }

  off<K extends keyof WebRTCClientEvents>(event: K, callback?: WebRTCClientEvents[K]): void {
    if (callback) {
      // Remove specific callback
      const listeners = this.eventListeners.get(event);
      if (listeners) {
        listeners.delete(callback);
      }
    } else {
      // Remove all callbacks for this event
      this.eventListeners.delete(event);
    }
  }

  private emit<K extends keyof WebRTCClientEvents>(
    event: K,
    ...args: Parameters<WebRTCClientEvents[K]>
  ): void {
    const listeners = this.eventListeners.get(event);
    if (listeners) {
      listeners.forEach(callback => {
        try {
          // @ts-ignore - TypeScript doesn't handle this pattern well
          callback(...args);
        } catch (error) {
          console.error(`Error in event listener for ${String(event)}:`, error);
        }
      });
    }
  }

  // Connection management
  async connect(serverUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const wsUrl = `${serverUrl}/webrtc?username=${encodeURIComponent(this.username)}&room=${encodeURIComponent(this.room)}`;
      this.ws = new WebSocket(wsUrl);

      this.ws.onopen = () => {
        this.isConnected = true;
        console.debug(`Connected to WebRTC server as ${this.username} in room ${this.room}`);
        resolve();
      };

      this.ws.onmessage = (event) => {
        this.handleServerMessage(JSON.parse(event.data));
      };

      this.ws.onclose = () => {
        this.isConnected = false;
        this.emit('disconnected');
        console.debug('Disconnected from server');
        this.cleanup();
      };

      this.ws.onerror = (error) => {
        this.emit('error', `WebSocket error: ${error}`);
        reject(error);
      };
    });
  }

  disconnect(): void {
    if (this.ws) {
      this.ws.close();
    }
    this.cleanup();
  }

  private cleanup(): void {
    // Close all peer connections
    this.peers.forEach(peer => {
      peer.connection.close();
    });
    this.peers.clear();
    this.ws = null;
    this.clientId = null;
    this.isConnected = false;
  }

  // Server message handling
  private handleServerMessage(data: any): void {
    switch (data.type) {
      case 'client-id':
        this.clientId = data.clientId;
        this.emit('connected', data.clientId, data.room);
        break;

      case 'existing-clients':
        // Connect to all existing clients
        data.clients.forEach((client: { id: string; username: string }) => {
          this.createPeerConnection(client.id, client.username, true);
        });
        break;

      case 'client-joined':
        this.emit('clientJoined', data.client);
        // Wait a moment then create connection (let the new client settle)
        setTimeout(() => {
          this.createPeerConnection(data.client.id, data.client.username, true);
        }, 100);
        break;

      case 'client-left':
        this.emit('clientLeft', data.clientId, data.username);
        this.removePeerConnection(data.clientId);
        break;

      case 'ice-candidate':
        if (data.targetClientId === this.clientId || !data.targetClientId) {
          this.handleIceCandidate(data);
        }
        break;

      case 'offer':
        if (data.targetClientId === this.clientId || !data.targetClientId) {
          this.handleOffer(data);
        }
        break;

      case 'answer':
        if (data.targetClientId === this.clientId || !data.targetClientId) {
          this.handleAnswer(data);
        }
        break;

      default:
        console.debug(`Unknown server message type: ${data.type}`);
    }
  }

  // WebRTC peer connection management
  private async createPeerConnection(clientId: string, username: string, initiator: boolean): Promise<void> {
    if (this.peers.has(clientId)) {
      return; // Already have connection
    }

    const connection = new RTCPeerConnection({
      iceServers: this.iceServers,
    });

    const peer: PeerConnection = {
      id: clientId,
      username,
      connection,
      connected: false
    };

    this.peers.set(clientId, peer);

    // Set up connection event handlers
    connection.onicecandidate = (event) => {
      if (event.candidate && this.ws) {
        this.sendToServer({
          type: 'ice-candidate',
          candidate: {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex
          },
          targetClientId: clientId
        });
        console.debug(event.candidate.candidate);
      }
    };

    connection.onconnectionstatechange = () => {
      console.debug(`Peer connection with ${username} state: ${connection.connectionState}`);
      if (connection.connectionState === 'connected') {
        peer.connected = true;
        this.emit('peerConnected', clientId, username);
      } else if (connection.connectionState === 'disconnected' || connection.connectionState === 'failed') {
        peer.connected = false;
        this.emit('peerDisconnected', clientId, username);

        // Attempt to reconnect to the peer
        console.debug(`Peer connection with ${username} disconnected. Attempting to reconnect.`);
        this.removePeerConnection(clientId);

        // To prevent both sides from trying to reconnect at the same time,
        // we'll use the client ID to determine who initiates.
        // The client with the "greater" ID will be the initiator.
        // A random delay is added to further prevent race conditions.
        if (this.clientId && this.clientId > clientId) {
          setTimeout(() => {
            console.debug(`Re-initiating connection to ${username} (${clientId})`);
            this.createPeerConnection(clientId, username, true);
          }, 100 + Math.random() * 1000);
        }
      }
    };

    connection.ondatachannel = (event) => {
      this.setupDataChannel(event.channel, peer);
    };

    // Create data channel if we're the initiator
    if (initiator) {
      const dataChannel = connection.createDataChannel('messages', { ordered: true });
      peer.dataChannel = dataChannel;
      this.setupDataChannel(dataChannel, peer);

      // Create and send offer
      try {
        const offer = await connection.createOffer();
        await connection.setLocalDescription(offer);

        this.sendToServer({
          type: 'offer',
          sdp: offer,
          targetClientId: clientId
        });
      } catch (error) {
        console.error(`Error creating offer for ${username}:`, error);
        this.emit('error', `Failed to create offer for ${username}: ${error}`);
      }
    }
  }

  private setupDataChannel(channel: RTCDataChannel, peer: PeerConnection): void {
    channel.onopen = () => {
      console.debug(`Data channel opened with ${peer.username}`);
      peer.dataChannel = channel;
    };

    channel.onclose = () => {
      console.debug(`Data channel closed with ${peer.username}`);
    };

    channel.onerror = (error) => {
      console.error(`Data channel error with ${peer.username}:`, error);
      this.emit('error', `Data channel error with ${peer.username}: ${error}`);
    };

    channel.onmessage = (event) => {
      try {
        const message: Message = JSON.parse(event.data);
        if (message.type === 'message') {
          this.emit('messageReceived', message.data, peer.id, peer.username);
        }
      } catch (error) {
        console.error('Error parsing message:', error);
      }
    };
  }

  private removePeerConnection(clientId: string): void {
    const peer = this.peers.get(clientId);
    if (peer) {
      peer.connection.close();
      this.peers.delete(clientId);
    }
  }

  // WebRTC signaling handlers
  private async handleIceCandidate(data: any): Promise<void> {
    const peer = this.peers.get(data.fromClientId);
    console.debug(data.candidate.candidate);
    if (peer) {
      try {
        await peer.connection.addIceCandidate(new RTCIceCandidate(data.candidate));
      } catch (error) {
        console.error(`Error adding ICE candidate from ${data.fromUsername}:`, error);
      }
    }
  }

  private async handleOffer(data: any): Promise<void> {
    // Create peer connection if we don't have one
    if (!this.peers.has(data.fromClientId)) {
      this.createPeerConnection(data.fromClientId, data.fromUsername, false);
    }

    const peer = this.peers.get(data.fromClientId);
    if (peer) {
      try {
        await peer.connection.setRemoteDescription(new RTCSessionDescription(data.sdp));

        const answer = await peer.connection.createAnswer();
        await peer.connection.setLocalDescription(answer);

        this.sendToServer({
          type: 'answer',
          sdp: answer,
          targetClientId: data.fromClientId
        });
      } catch (error) {
        console.error(`Error handling offer from ${data.fromUsername}:`, error);
        this.emit('error', `Failed to handle offer from ${data.fromUsername}: ${error}`);
      }
    }
  }

  private async handleAnswer(data: any): Promise<void> {
    const peer = this.peers.get(data.fromClientId);
    if (peer) {
      try {
        await peer.connection.setRemoteDescription(new RTCSessionDescription(data.sdp));
      } catch (error) {
        console.error(`Error handling answer from ${data.fromUsername}:`, error);
        this.emit('error', `Failed to handle answer from ${data.fromUsername}: ${error}`);
      }
    }
  }

  // Utility methods
  private sendToServer(data: any): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  // Public API methods

  /**
   * Send a message to all connected peers
   */
  sendMessage(data: any): number {
    const message: Message = {
      type: 'message',
      data,
      sender: this.clientId!,
      senderUsername: this.username,
      timestamp: new Date().toISOString()
    };

    const messageStr = JSON.stringify(message);
    let sentCount = 0;

    this.peers.forEach(peer => {
      if (peer.dataChannel && peer.dataChannel.readyState === 'open') {
        peer.dataChannel.send(messageStr);
        sentCount++;
      }
    });

    console.debug(`Sent message to ${sentCount} peers`);
    return sentCount;
  }

  /**
   * Send a message to a specific peer
   */
  sendMessageToPeer(clientId: string, data: any): boolean {
    const peer = this.peers.get(clientId);
    if (peer && peer.dataChannel && peer.dataChannel.readyState === 'open') {
      const message: Message = {
        type: 'message',
        data,
        sender: this.clientId!,
        senderUsername: this.username,
        timestamp: new Date().toISOString()
      };

      peer.dataChannel.send(JSON.stringify(message));
      console.debug(`Sent message to peer ${peer.username}`);
      return true;
    }
    return false;
  }

  /**
   * Get list of connected peers
   */
  getConnectedPeers(): Array<{ id: string; username: string; connected: boolean }> {
    return Array.from(this.peers.values()).map(peer => ({
      id: peer.id,
      username: peer.username,
      connected: peer.connected && peer.dataChannel?.readyState === 'open'
    }));
  }

  /**
   * Get connection status
   */
  getStatus(): {
    connected: boolean;
    clientId: string | null;
    username: string;
    room: string;
    peerCount: number;
    connectedPeerCount: number;
  } {
    const connectedPeers = this.getConnectedPeers().filter(p => p.connected).length;

    return {
      connected: this.isConnected,
      clientId: this.clientId,
      username: this.username,
      room: this.room,
      peerCount: this.peers.size,
      connectedPeerCount: connectedPeers
    };
  }
}

// Export for use
export { WebRTCClient };
export type { WebRTCClientEvents, PeerConnection, Message };

// Example usage (commented out)
/*
const client = new WebRTCClient('Alice', 'test-room');

// Set up event handlers
client.on('connected', (clientId, room) => {
  console.debug(`Connected as ${clientId} in room ${room}`);
});

client.on('peerConnected', (clientId, username) => {
  console.debug(`Peer ${username} connected`);
});

client.on('messageReceived', (data, fromClientId, fromUsername) => {
  console.debug(`Received message from ${fromUsername}:`, data);
  
  // Handle the message
  if (data.type === 'ping') {
    client.sendMessageToPeer(fromClientId, { type: 'pong', timestamp: Date.now() });
  } else if (data.type === 'broadcast') {
    console.debug(`Broadcast from ${fromUsername}: ${data.message}`);
  }
});

client.on('error', (error) => {
  console.error('WebRTC Client Error:', error);
});

// Connect to server
await client.connect('ws://localhost:3000');

// Send messages to all peers
client.sendMessage({ type: 'ping', timestamp: Date.now() });
client.sendMessage({ type: 'broadcast', message: 'Hello everyone!' });

// Send message to specific peer
client.sendMessageToPeer('peer-id', { type: 'direct', message: 'Hello!' });

// Get status
console.debug(client.getStatus());
*/
