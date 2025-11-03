/**
 * Type definitions for task configuration files
 */

export interface Vector3 {
  0: number;
  1: number;
  2: number;
  length: 3;
}

export type Vector3Tuple = [number, number, number];

export interface MaterialConfig {
  mode: 'basic' | 'standard' | 'phong' | 'physical';
  color: string;
  doubleSided: boolean;
}

export interface MaterialOverride {
  enabled: boolean;
}

export interface Asset {
  id: string;
  type: 'glb' | 'gltf' | 'fbx' | 'obj';
  uri: string;
  scale: Vector3Tuple;
  materialOverride: MaterialOverride;
}

export interface Surface {
  id: string;
  file: string;
}

export interface OnHitConfig {
  text: string;
  sound: string;
}

export interface PrimitiveConfig {
  kind: 'sphere' | 'cone' | 'cube' | 'cylinder';
  radius?: number;
  height?: number;
  radialSegments?: number;
}

export interface TargetDefaults {
  surface: string;
  radius: number;
  material: MaterialConfig;
  onHit: OnHitConfig;
}

export interface Defaults {
  target: TargetDefaults;
}

export interface Target {
  id: string;
  label: string;
  xyz: Vector3Tuple;
  asset?: string;
  primitive?: PrimitiveConfig;
  material?: MaterialConfig;
  points: number;
  onHit: OnHitConfig;
  surface?: string;
  radius?: number;
}

export interface SignConfig {
  text: string;
  position: Vector3Tuple;
  billboard: boolean;
  width: number;
}

export interface Task {
  id: string;
  title: string;
  sign: SignConfig;
  targets: Target[];
}

export interface TaskConfig {
  surfaces: Surface[];
  assets: Asset[];
  defaults: Defaults;
  tasks: Task[];
}

/**
 * Task state that can be synced across clients
 */
export interface SyncedTaskState {
  taskId: string;
  targetsHit: string[];
  score: number;
  completed: boolean;
  totalTargets: number;
  answerRevealed: boolean;
}
