// place files you want to import through the `$lib` alias in this folder.

export { WebRTCClient } from './messaging/webrtc-client';
export { WebRTCYjsProvider } from './messaging/webrtc-yjs-provider';
export { SyncedScene } from './scene/synced-scene';
export { UserTracking } from './scene/user-tracking';
export { enableXRInteractions, setupXRInteractions } from './scene/interactions';
export { XRSharedSpace } from './scene/xr-shared-space';
export type { WebRTCClientEvents, PeerConnection, Message } from './messaging/webrtc-client';
export type { SyncedObjectData, SyncedObjectOptions } from './scene/synced-scene';
export type { UserTrackingData } from './scene/user-tracking';
