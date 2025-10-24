import * as Y from 'yjs';
import type { WebRTCClient } from '../messaging/webrtc-client';

/**
 * File metadata stored in Yjs document
 */
export interface FileMetadata {
  id: string;
  name: string;
  size: number;
  type: string;
  ownerId: string;
  ownerUsername: string;
  uploadedAt: string;
  checksum?: string;
}

/**
 * File sharing message types
 */
interface FileRequestMessage {
  type: 'file-request';
  fileId: string;
  requestId: string;
}

interface FileResponseMessage {
  type: 'file-response';
  requestId: string;
  fileId: string;
  found: boolean;
  error?: string;
}

interface FileChunkMessage {
  type: 'file-chunk';
  requestId: string;
  fileId: string;
  chunkIndex: number;
  totalChunks: number;
  data: number[]; // Uint8Array as array for JSON serialization
  isLastChunk: boolean;
}

/**
 * File transfer progress callback
 */
export type FileTransferProgressCallback = (progress: {
  fileId: string;
  fileName: string;
  loaded: number;
  total: number;
  percentage: number;
}) => void;

/**
 * File sharing events
 */
export interface FileShareEvents {
  fileAdded: (metadata: FileMetadata) => void;
  fileRemoved: (fileId: string) => void;
  transferProgress: (progress: {
    fileId: string;
    fileName: string;
    loaded: number;
    total: number;
    percentage: number;
  }) => void;
  transferComplete: (fileId: string, fileName: string, blob: Blob) => void;
  transferError: (fileId: string, error: string) => void;
}

/**
 * Active file transfer state
 */
interface ActiveTransfer {
  fileId: string;
  fileName: string;
  totalSize: number;
  chunks: Uint8Array[];
  receivedChunks: number;
  totalChunks: number;
  startTime: number;
}

/**
 * FileShare class for sharing files over WebRTC with Yjs metadata sync
 */
export class FileShare {
  private webrtcClient: WebRTCClient;
  private ydoc: Y.Doc;
  private ymap: Y.Map<any>;
  private clientId: string | null = null;
  private username: string;

  // Local file storage (files we own)
  private localFiles = new Map<string, File>();

  // Active transfers (receiving files)
  private activeTransfers = new Map<string, ActiveTransfer>();

  // Event listeners
  private eventListeners: Map<keyof FileShareEvents, Set<Function>> = new Map();

  // Message handler
  private messageHandler: ((message: any, from: string, username: string) => void) | null = null;
  private yjsObserver: (() => void) | null = null;

  // Track previous file state for change detection
  private previousFileIds = new Set<string>();

  // Chunk size for file transfers (64KB)
  private readonly CHUNK_SIZE = 64 * 1024;

  constructor(webrtcClient: WebRTCClient, ydoc: Y.Doc, username: string) {
    this.webrtcClient = webrtcClient;
    this.ydoc = ydoc;
    this.ymap = ydoc.getMap('sharedFiles');
    this.username = username;

    this.setupListeners();
  }

  /**
   * Event management
   */
  on<K extends keyof FileShareEvents>(event: K, callback: FileShareEvents[K]): void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set());
    }
    this.eventListeners.get(event)!.add(callback);
  }

  off<K extends keyof FileShareEvents>(event: K, callback?: FileShareEvents[K]): void {
    if (callback) {
      const listeners = this.eventListeners.get(event);
      if (listeners) {
        listeners.delete(callback);
      }
    } else {
      this.eventListeners.delete(event);
    }
  }

  private emit<K extends keyof FileShareEvents>(
    event: K,
    ...args: Parameters<FileShareEvents[K]>
  ): void {
    const listeners = this.eventListeners.get(event);
    if (listeners) {
      listeners.forEach(callback => {
        try {
          // @ts-ignore
          callback(...args);
        } catch (error) {
          console.error(`Error in event listener for ${String(event)}:`, error);
        }
      });
    }
  }

  /**
   * Setup listeners for WebRTC messages and Yjs updates
   */
  private setupListeners(): void {
    // Get client ID from WebRTC client (may be null initially)
    const status = this.webrtcClient.getStatus();
    this.clientId = status.clientId;

    // Listen for connection to get client ID
    this.webrtcClient.on('connected', (clientId, room) => {
      this.clientId = clientId;
      console.debug(`[FileShare] Client ID set: ${clientId}`);
    });

    // Listen for WebRTC messages
    this.messageHandler = (message, from, username) => {
      if (message.type === 'file-request') {
        this.handleFileRequest(message as FileRequestMessage, from);
      } else if (message.type === 'file-response') {
        this.handleFileResponse(message as FileResponseMessage, from);
      } else if (message.type === 'file-chunk') {
        this.handleFileChunk(message as FileChunkMessage);
      }
    };
    this.webrtcClient.on('messageReceived', this.messageHandler);

    // Listen for Yjs updates
    this.yjsObserver = () => {
      const filesData = this.ymap.get('files');
      if (filesData) {
        this.handleYjsUpdate(filesData);
      }
    };
    this.ymap.observe(this.yjsObserver);

    // Initialize from existing Yjs data
    const existingData = this.ymap.get('files');
    if (existingData) {
      this.handleYjsUpdate(existingData);
    }
  }

  /**
   * Register a file for sharing
   */
  async shareFile(file: File): Promise<string> {
    const fileId = `file_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Calculate checksum (optional, simple hash)
    const checksum = await this.calculateChecksum(file);

    // Create metadata
    const metadata: FileMetadata = {
      id: fileId,
      name: file.name,
      size: file.size,
      type: file.type,
      ownerId: this.clientId || 'unknown',
      ownerUsername: this.username,
      uploadedAt: new Date().toISOString(),
      checksum,
    };

    // Store file locally
    this.localFiles.set(fileId, file);

    // Add metadata to Yjs
    this.addFileMetadata(metadata);

    console.debug(`[FileShare] Shared file: ${file.name} (${fileId})`);

    return fileId;
  }

  /**
   * Remove a file from sharing (only owner can remove)
   */
  removeFile(fileId: string): void {
    const metadata = this.getFileMetadata(fileId);
    if (metadata && metadata.ownerId === this.clientId) {
      this.localFiles.delete(fileId);
      this.removeFileMetadata(fileId);
      console.debug(`[FileShare] Removed file: ${fileId}`);
    }
  }

  /**
   * Request a file from its owner
   */
  async requestFile(fileId: string): Promise<Blob> {
    return new Promise((resolve, reject) => {
      const metadata = this.getFileMetadata(fileId);
      if (!metadata) {
        reject(new Error('File not found'));
        return;
      }

      // Check if we own the file
      if (metadata.ownerId === this.clientId && this.localFiles.has(fileId)) {
        resolve(this.localFiles.get(fileId)!);
        return;
      }

      const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

      // Set up transfer tracking
      this.activeTransfers.set(requestId, {
        fileId,
        fileName: metadata.name,
        totalSize: metadata.size,
        chunks: [],
        receivedChunks: 0,
        totalChunks: 0,
        startTime: Date.now(),
      });

      // Set up timeout (30 seconds)
      const timeout = setTimeout(() => {
        this.activeTransfers.delete(requestId);
        this.off('transferComplete', completeHandler);
        this.off('transferError', errorHandler);
        reject(new Error(`File transfer timeout - no response from "${metadata.ownerUsername}"`));
      }, 30000);

      // Listen for transfer completion
      const completeHandler = (completedFileId: string, fileName: string, blob: Blob) => {
        if (completedFileId === fileId) {
          clearTimeout(timeout);
          this.off('transferComplete', completeHandler);
          this.off('transferError', errorHandler);
          resolve(blob);
        }
      };

      const errorHandler = (errorFileId: string, error: string) => {
        if (errorFileId === fileId) {
          clearTimeout(timeout);
          this.off('transferComplete', completeHandler);
          this.off('transferError', errorHandler);
          reject(new Error(error));
        }
      };

      this.on('transferComplete', completeHandler);
      this.on('transferError', errorHandler);

      // Send request to owner
      const request: FileRequestMessage = {
        type: 'file-request',
        fileId,
        requestId,
      };

      console.debug(`[FileShare] Sending request for file: ${metadata.name} to owner ${metadata.ownerId}`);

      // Check if owner is connected
      const peers = this.webrtcClient.getConnectedPeers();
      const ownerPeer = peers.find(p => p.id === metadata.ownerId);

      if (!ownerPeer) {
        this.activeTransfers.delete(requestId);
        this.off('transferComplete', completeHandler);
        this.off('transferError', errorHandler);
        reject(new Error(`File owner "${metadata.ownerUsername}" is not connected`));
        return;
      }

      if (!ownerPeer.connected) {
        this.activeTransfers.delete(requestId);
        this.off('transferComplete', completeHandler);
        this.off('transferError', errorHandler);
        reject(new Error(`File owner "${metadata.ownerUsername}" is not fully connected yet`));
        return;
      }

      const sent = this.webrtcClient.sendMessageToPeer(metadata.ownerId, request);
      if (!sent) {
        this.activeTransfers.delete(requestId);
        this.off('transferComplete', completeHandler);
        this.off('transferError', errorHandler);
        reject(new Error(`Failed to send file request to "${metadata.ownerUsername}"`));
        return;
      }

      console.debug(`[FileShare] Requested file: ${metadata.name} from ${metadata.ownerUsername}`);
    });
  }

  /**
   * Get list of all shared files
   */
  getSharedFiles(): FileMetadata[] {
    const filesData = this.ymap.get('files') || {};
    return Object.values(filesData);
  }

  /**
   * Get file metadata by ID
   */
  getFileMetadata(fileId: string): FileMetadata | null {
    const filesData = this.ymap.get('files') || {};
    return filesData[fileId] || null;
  }

  /**
   * Handle file request from peer
   */
  private async handleFileRequest(request: FileRequestMessage, fromClientId: string): Promise<void> {
    const file = this.localFiles.get(request.fileId);

    if (!file) {
      // Send error response
      const response: FileResponseMessage = {
        type: 'file-response',
        requestId: request.requestId,
        fileId: request.fileId,
        found: false,
        error: 'File not found',
      };
      this.webrtcClient.sendMessageToPeer(fromClientId, response);
      return;
    }

    // Send positive response
    const response: FileResponseMessage = {
      type: 'file-response',
      requestId: request.requestId,
      fileId: request.fileId,
      found: true,
    };
    this.webrtcClient.sendMessageToPeer(fromClientId, response);

    // Start sending file chunks
    await this.sendFile(file, request.fileId, request.requestId, fromClientId);
  }

  /**
   * Handle file response from owner
   */
  private handleFileResponse(response: FileResponseMessage, fromClientId: string): void {
    if (!response.found) {
      this.emit('transferError', response.fileId, response.error || 'File not available');
      // Clean up transfer
      for (const [requestId, transfer] of this.activeTransfers.entries()) {
        if (transfer.fileId === response.fileId) {
          this.activeTransfers.delete(requestId);
        }
      }
    }
  }

  /**
   * Send file in chunks to a peer
   */
  private async sendFile(file: File, fileId: string, requestId: string, toClientId: string): Promise<void> {
    const arrayBuffer = await file.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);
    const totalChunks = Math.ceil(uint8Array.length / this.CHUNK_SIZE);

    console.debug(`[FileShare] Sending file ${file.name} in ${totalChunks} chunks`);

    for (let i = 0; i < totalChunks; i++) {
      const start = i * this.CHUNK_SIZE;
      const end = Math.min(start + this.CHUNK_SIZE, uint8Array.length);
      const chunkData = uint8Array.slice(start, end);

      const chunk: FileChunkMessage = {
        type: 'file-chunk',
        requestId,
        fileId,
        chunkIndex: i,
        totalChunks,
        data: Array.from(chunkData),
        isLastChunk: i === totalChunks - 1,
      };

      this.webrtcClient.sendMessageToPeer(toClientId, chunk);

      // Small delay between chunks to avoid overwhelming the data channel
      if (i < totalChunks - 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }

    console.debug(`[FileShare] Finished sending file ${file.name}`);
  }

  /**
   * Handle incoming file chunk
   */
  private handleFileChunk(chunk: FileChunkMessage): void {
    const transfer = this.activeTransfers.get(chunk.requestId);
    if (!transfer) {
      console.warn(`[FileShare] Received chunk for unknown transfer: ${chunk.requestId}`);
      return;
    }

    // Store chunk
    transfer.chunks[chunk.chunkIndex] = new Uint8Array(chunk.data);
    transfer.receivedChunks++;

    if (transfer.totalChunks === 0) {
      transfer.totalChunks = chunk.totalChunks;
    }

    // Emit progress
    const progress = {
      fileId: transfer.fileId,
      fileName: transfer.fileName,
      loaded: transfer.receivedChunks * this.CHUNK_SIZE,
      total: transfer.totalSize,
      percentage: (transfer.receivedChunks / transfer.totalChunks) * 100,
    };
    this.emit('transferProgress', progress);

    // Check if transfer is complete
    if (chunk.isLastChunk && transfer.receivedChunks === transfer.totalChunks) {
      this.completeTransfer(chunk.requestId, transfer);
    }
  }

  /**
   * Complete a file transfer
   */
  private completeTransfer(requestId: string, transfer: ActiveTransfer): void {
    // Combine all chunks
    const totalLength = transfer.chunks.reduce((acc, chunk) => acc + chunk.length, 0);
    const combined = new Uint8Array(totalLength);

    let offset = 0;
    for (const chunk of transfer.chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }

    // Create blob
    const metadata = this.getFileMetadata(transfer.fileId);
    const blob = new Blob([combined], { type: metadata?.type || 'application/octet-stream' });

    const duration = Date.now() - transfer.startTime;
    console.debug(`[FileShare] Transfer complete: ${transfer.fileName} (${duration}ms)`);

    this.emit('transferComplete', transfer.fileId, transfer.fileName, blob);
    this.activeTransfers.delete(requestId);
  }

  /**
   * Add file metadata to Yjs
   */
  private addFileMetadata(metadata: FileMetadata): void {
    this.ydoc.transact(() => {
      const files = this.ymap.get('files') || {};
      files[metadata.id] = metadata;
      this.ymap.set('files', files);
    });
  }

  /**
   * Remove file metadata from Yjs
   */
  private removeFileMetadata(fileId: string): void {
    this.ydoc.transact(() => {
      const files = this.ymap.get('files') || {};
      delete files[fileId];
      this.ymap.set('files', files);
    });
  }

  /**
   * Handle Yjs updates
   */
  private handleYjsUpdate(filesData: Record<string, FileMetadata>): void {
    const currentFiles = new Set(Object.keys(filesData));

    // Detect new files
    for (const fileId of currentFiles) {
      if (!this.previousFileIds.has(fileId)) {
        this.emit('fileAdded', filesData[fileId]);
      }
    }

    // Detect removed files
    for (const fileId of this.previousFileIds) {
      if (!currentFiles.has(fileId)) {
        this.emit('fileRemoved', fileId);
      }
    }

    // Update tracked state
    this.previousFileIds = currentFiles;
  }

  /**
   * Calculate simple checksum for a file
   */
  private async calculateChecksum(file: File): Promise<string> {
    try {
      const buffer = await file.arrayBuffer();
      const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
    } catch (error) {
      console.warn('[FileShare] Failed to calculate checksum:', error);
      return '';
    }
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    if (this.messageHandler) {
      this.webrtcClient.off('messageReceived', this.messageHandler);
      this.messageHandler = null;
    }

    if (this.yjsObserver) {
      this.ymap.unobserve(this.yjsObserver);
      this.yjsObserver = null;
    }

    this.localFiles.clear();
    this.activeTransfers.clear();
    this.eventListeners.clear();

    console.debug('[FileShare] Destroyed');
  }
}
